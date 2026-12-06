"use strict";

// Servidor local para usar un celular como camara de escaneo.
//
// El operador ve un QR con la direccion de este servidor; el celular lo abre en
// su navegador (sin instalar nada), entrega la camara y negocia una conexion
// WebRTC directa con la ventana del operador. Este proceso solo sirve la pagina
// y pasa la oferta/respuesta de WebRTC: normalmente el video no pasa por aca.
//
// Respaldo: si el video directo no conecta (el celular que da el hotspot solo
// ofrece su IP de datos moviles y la computadora no le llega), la pagina manda
// cuadros JPEG por esta misma conexion HTTPS, que ya demostro funcionar porque
// la pagina cargo. Cada respuesta lleva el estado del operador para el celular.
//
// HTTPS es obligatorio (los navegadores moviles no dan la camara por HTTP), asi
// que se usa un certificado autofirmado que se guarda en disco para que el
// celular no tenga que volver a aceptarlo en cada arranque.

const crypto = require("crypto");
const dgram = require("dgram");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const { generateSelfSignedCertificate } = require("./self-signed-cert");

const DEFAULT_PORT = 8443;
const INTERFACE_POLL_MS = 3000;
const MAX_OFFER_BYTES = 256 * 1024;
// Un cuadro de 1280 px en JPEG pesa 100-300 KB; el tope deja margen sin dejar
// que un pedido llene la memoria.
const MAX_FRAME_BYTES = 3 * 1024 * 1024;
const MAX_COMMAND_BYTES = 1024;
const MAX_RELAY_STATE_CHARS = 8 * 1024;
const RELAY_COMMANDS = new Set(["scan", "cancel"]);
const CERT_FILE_NAME = "phone-camera-cert.json";
const CERT_RENEW_MARGIN_MS = 30 * 24 * 60 * 60 * 1000;
// IP recordadas en el certificado: volver a una red ya usada no lo regenera.
const CERT_MAX_ADDRESSES = 24;
const PAGE_PATH = path.join(__dirname, "phone-camera-page.html");

function isPrivateIpv4(address) {
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * IPv4 de esta maquina a las que puede llegar un celular, las de red privada
 * primero (Wi-Fi, hotspot). Quedan afuera loopback y link-local (169.254.x.x).
 */
function listLanAddresses(interfaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    for (const entry of entries || []) {
      const isIpv4 = entry.family === "IPv4" || entry.family === 4;
      if (!isIpv4 || entry.internal || entry.address.startsWith("169.254.")) {
        continue;
      }
      found.push({ name, address: entry.address });
    }
  }
  return found.sort(
    (left, right) =>
      Number(isPrivateIpv4(right.address)) - Number(isPrivateIpv4(left.address)) ||
      left.name.localeCompare(right.name) ||
      left.address.localeCompare(right.address)
  );
}

const PROBE_TIMEOUT_MS = 1500;
// Errores con los que el sistema rechaza un envio antes de que salga a la red.
const BLOCKED_SEND_CODES = new Set(["EHOSTUNREACH", "ENETUNREACH", "EPERM", "EACCES"]);

/**
 * Dice si esta maquina puede mandarle paquetes a `address`. Recibir la pagina
 * del celular no alcanza: el video necesita que la computadora tambien le
 * pueda escribir, y macOS lo impide (con "No route to host") cuando la app no
 * tiene el permiso de "Red local" de Privacidad y seguridad. Mandar este
 * paquete es ademas lo que hace que macOS muestre el pedido de permiso.
 */
function canSendTo(address) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const finish = (reachable) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      try {
        socket.close();
      } catch {
        // Ya estaba cerrado.
      }
      resolve(reachable);
    };
    // Sin respuesta en un rato: no hay evidencia de bloqueo, se sigue adelante.
    const timeoutId = setTimeout(() => finish(true), PROBE_TIMEOUT_MS);
    socket.on("error", (error) => finish(!BLOCKED_SEND_CODES.has(error.code)));
    // Puerto 9 (discard): nadie lo escucha, solo importa si el envio sale.
    socket.send(Buffer.from([0]), 9, address, (error) => finish(!(error && BLOCKED_SEND_CODES.has(error.code))));
  });
}

function tokensMatch(given, expected) {
  const left = Buffer.from(String(given || ""));
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Body too large."), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

async function readJsonBody(request, maxBytes) {
  const body = await readBody(request, maxBytes);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON."), { statusCode: 400 });
  }
}

function isJpeg(buffer) {
  return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

/**
 * @param {object} options
 * @param {string} options.certDir Carpeta donde se guarda el certificado.
 * @param {(sdp: string) => Promise<string>} options.onOffer Recibe la oferta
 *   WebRTC del celular y devuelve la respuesta de la ventana del operador.
 * @param {(info: object) => void} [options.onChange] Cambio la red (otra IP).
 * @param {(jpeg: Buffer) => void} [options.onFrame] Llego un cuadro por el respaldo HTTPS.
 * @param {(type: "scan" | "cancel") => void} [options.onCommand] El celular pidio
 *   escanear o cancelar por el respaldo HTTPS.
 */
function createPhoneCameraServer({
  certDir,
  onOffer,
  onChange = () => {},
  onFrame = () => {},
  onCommand = () => {},
  port: preferredPort = DEFAULT_PORT,
  getInterfaces = () => os.networkInterfaces(),
  canSendToAddress = canSendTo,
  pollMs = INTERFACE_POLL_MS
}) {
  // Un token por arranque de la app: solo quien escaneo el QR puede conectar.
  const token = crypto.randomBytes(16).toString("hex");
  let server = null;
  let listenPromise = null;
  let port = 0;
  let accepting = false;
  let pollTimer = null;
  let addresses = [];
  let credentials = null;
  // "local-network-blocked" mientras el sistema no deje escribirle al celular.
  let problem = null;
  // Ultimo estado del operador para el celular que usa el respaldo HTTPS.
  let relayState = null;

  function loadStoredCredentials() {
    try {
      const stored = JSON.parse(fs.readFileSync(path.join(certDir, CERT_FILE_NAME), "utf8"));
      if (
        typeof stored.key === "string" &&
        typeof stored.cert === "string" &&
        Array.isArray(stored.addresses) &&
        stored.addresses.every((address) => typeof address === "string")
      ) {
        return stored;
      }
    } catch {
      // Sin archivo o ilegible: se genera uno nuevo.
    }
    return null;
  }

  // Devuelve true si hubo que generar un certificado nuevo.
  function ensureCredentials() {
    const current = credentials || loadStoredCredentials();
    const wanted = addresses.map((entry) => entry.address);
    const stillValid =
      current &&
      Date.parse(current.notAfter) - Date.now() > CERT_RENEW_MARGIN_MS &&
      wanted.every((address) => current.addresses.includes(address));
    if (stillValid) {
      credentials = current;
      return false;
    }

    const remembered = (current?.addresses || []).filter((address) => !wanted.includes(address));
    const certAddresses = [...wanted, ...remembered].slice(0, CERT_MAX_ADDRESSES);
    credentials = { ...generateSelfSignedCertificate({ ipAddresses: certAddresses }), addresses: certAddresses };
    try {
      fs.mkdirSync(certDir, { recursive: true });
      fs.writeFileSync(path.join(certDir, CERT_FILE_NAME), JSON.stringify(credentials), { mode: 0o600 });
    } catch {
      // Sin persistir sigue funcionando; el celular vuelve a aceptar el aviso la proxima vez.
    }
    return true;
  }

  function getInfo() {
    return {
      running: Boolean(server?.listening),
      accepting,
      port,
      problem,
      urls: addresses.map((entry) => ({
        name: entry.name,
        address: entry.address,
        url: `https://${entry.address}:${port}/?t=${token}`
      }))
    };
  }

  function refreshAddresses() {
    const next = listLanAddresses(getInterfaces());
    const changed = JSON.stringify(next) !== JSON.stringify(addresses);
    addresses = next;
    if (ensureCredentials() && server) {
      server.setSecureContext({ key: credentials.key, cert: credentials.cert });
    }
    return changed;
  }

  function sendJson(response, statusCode, payload) {
    response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify(payload));
  }

  async function handleOffer(request, response, url) {
    if (!tokensMatch(url.searchParams.get("t"), token)) {
      sendJson(response, 403, { error: "bad-token" });
      return;
    }
    if (!accepting) {
      sendJson(response, 503, { error: "not-ready" });
      return;
    }
    let body;
    try {
      body = await readJsonBody(request, MAX_OFFER_BYTES);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: "bad-request" });
      return;
    }
    if (typeof body?.sdp !== "string" || !body.sdp) {
      sendJson(response, 400, { error: "bad-request" });
      return;
    }
    const phoneAddress = String(request.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const reachable = await canSendToAddress(phoneAddress);
    const nextProblem = reachable ? null : "local-network-blocked";
    if (nextProblem !== problem) {
      problem = nextProblem;
      onChange(getInfo());
    }
    if (!reachable) {
      sendJson(response, 503, { error: "local-network-blocked" });
      return;
    }
    try {
      const sdp = await onOffer(body.sdp);
      sendJson(response, 200, { sdp });
    } catch {
      sendJson(response, 502, { error: "no-answer" });
    }
  }

  // Comun a los pedidos del respaldo: token del QR y operador esperando.
  function rejectRelayRequest(response, url) {
    if (!tokensMatch(url.searchParams.get("t"), token)) {
      sendJson(response, 403, { error: "bad-token" });
      return true;
    }
    if (!accepting) {
      sendJson(response, 503, { error: "not-ready" });
      return true;
    }
    return false;
  }

  async function handleFrame(request, response, url) {
    if (rejectRelayRequest(response, url)) {
      request.resume();
      return;
    }
    let jpeg;
    try {
      jpeg = await readBody(request, MAX_FRAME_BYTES);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: "bad-request" });
      return;
    }
    if (!isJpeg(jpeg)) {
      sendJson(response, 400, { error: "bad-request" });
      return;
    }
    onFrame(jpeg);
    sendJson(response, 200, { state: relayState });
  }

  async function handleCommand(request, response, url) {
    if (rejectRelayRequest(response, url)) {
      request.resume();
      return;
    }
    let body;
    try {
      body = await readJsonBody(request, MAX_COMMAND_BYTES);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: "bad-request" });
      return;
    }
    if (!RELAY_COMMANDS.has(body?.type)) {
      sendJson(response, 400, { error: "bad-request" });
      return;
    }
    onCommand(body.type);
    sendJson(response, 200, { ok: true });
  }

  function handleRequest(request, response) {
    const url = new URL(request.url || "/", "https://localhost");
    if (request.method === "GET" && url.pathname === "/") {
      // La pagina no lleva secretos: el token viaja en la URL y se valida al conectar.
      fs.readFile(PAGE_PATH, (error, html) => {
        if (error) {
          response.writeHead(500).end();
          return;
        }
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(html);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/offer") {
      handleOffer(request, response, url).catch(() => {
        if (!response.headersSent) {
          sendJson(response, 500, { error: "internal" });
        }
      });
      return;
    }
    if (request.method === "POST" && (url.pathname === "/frame" || url.pathname === "/command")) {
      const handler = url.pathname === "/frame" ? handleFrame : handleCommand;
      handler(request, response, url).catch(() => {
        if (!response.headersSent) {
          sendJson(response, 500, { error: "internal" });
        }
      });
      return;
    }
    response.writeHead(404, { "Cache-Control": "no-store" }).end();
  }

  function listen(candidatePort) {
    return new Promise((resolve, reject) => {
      const candidate = https.createServer({ key: credentials.key, cert: credentials.cert }, handleRequest);
      candidate.once("error", reject);
      candidate.listen(candidatePort, "0.0.0.0", () => {
        candidate.removeListener("error", reject);
        candidate.on("error", () => {});
        resolve(candidate);
      });
    });
  }

  async function ensureListening() {
    if (server) {
      return;
    }
    refreshAddresses();
    let started;
    try {
      started = await listen(preferredPort);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || preferredPort === 0) {
        throw error;
      }
      // Puerto fijo ocupado por otro programa: cualquiera libre sirve igual.
      started = await listen(0);
    }
    server = started;
    port = server.address().port;
  }

  /** Levanta el servidor (si hace falta) y empieza a aceptar celulares. */
  async function start() {
    if (!listenPromise) {
      listenPromise = ensureListening().catch((error) => {
        listenPromise = null;
        throw error;
      });
    }
    // Antes de esperar: un stop() que llegue durante el arranque tiene que ganar.
    accepting = true;
    await listenPromise;
    if (!accepting) {
      return getInfo();
    }
    refreshAddresses();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (refreshAddresses()) {
          onChange(getInfo());
        }
      }, pollMs);
      pollTimer.unref?.();
    }
    return getInfo();
  }

  /** Deja de aceptar celulares. El servidor sigue arriba para avisarle a la pagina. */
  function stop() {
    accepting = false;
    relayState = null;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function close() {
    stop();
    const closing = server;
    server = null;
    listenPromise = null;
    port = 0;
    if (!closing) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      closing.close(() => resolve());
      closing.closeAllConnections?.();
    });
  }

  /** Estado del operador que se le devuelve al celular en cada cuadro del respaldo. */
  function setRelayState(state) {
    if (state === null || state === undefined) {
      relayState = null;
      return;
    }
    const serialized = JSON.stringify(state);
    if (typeof state !== "object" || serialized.length > MAX_RELAY_STATE_CHARS) {
      throw new Error("Invalid phone camera relay state.");
    }
    relayState = JSON.parse(serialized);
  }

  return { start, stop, close, getInfo, setRelayState };
}

module.exports = { createPhoneCameraServer, listLanAddresses, canSendTo, DEFAULT_PORT };
