import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { createPhoneCameraServer, listLanAddresses } = require("./phone-camera.js");

const LOOPBACK_AS_LAN = { lo0: [{ family: "IPv4", address: "127.0.0.1", internal: false }] };
const openServers = [];
const tempDirs = [];

function makeServer(options = {}) {
  const certDir = options.certDir || fs.mkdtempSync(path.join(os.tmpdir(), "phone-camera-test-"));
  tempDirs.push(certDir);
  const server = createPhoneCameraServer({
    certDir,
    port: 0,
    getInterfaces: () => LOOPBACK_AS_LAN,
    canSendToAddress: async () => true,
    onOffer: async (sdp) => `answer-for:${sdp}`,
    ...options
  });
  openServers.push(server);
  return { server, certDir };
}

function storedCert(certDir) {
  return JSON.parse(fs.readFileSync(path.join(certDir, "phone-camera-cert.json"), "utf8"));
}

// Pedido HTTPS que confia solo en el certificado guardado y valida la IP contra el SAN.
function request(url, { method = "GET", body, ca, contentType = "application/json" } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, ca, agent: false, headers: { "Content-Type": contentType } }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("listLanAddresses", () => {
  it("deja solo IPv4 alcanzables y pone primero las de red privada", () => {
    const addresses = listLanAddresses({
      lo0: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
      utun4: [{ family: "IPv4", address: "100.80.1.2", internal: false }],
      en0: [
        { family: "IPv6", address: "fe80::1", internal: false },
        { family: "IPv4", address: "192.168.1.20", internal: false }
      ],
      en5: [{ family: "IPv4", address: "169.254.10.10", internal: false }],
      bridge100: [{ family: 4, address: "172.20.10.2", internal: false }]
    });
    expect(addresses).toEqual([
      { name: "bridge100", address: "172.20.10.2" },
      { name: "en0", address: "192.168.1.20" },
      { name: "utun4", address: "100.80.1.2" }
    ]);
  });
});

describe("createPhoneCameraServer", () => {
  it("sirve la pagina por HTTPS con un certificado valido para la IP", async () => {
    const { server, certDir } = makeServer();
    const info = await server.start();

    expect(info.running).toBe(true);
    expect(info.accepting).toBe(true);
    expect(info.urls).toHaveLength(1);
    expect(info.urls[0].url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{32}$/);

    const page = await request(info.urls[0].url, { ca: storedCert(certDir).cert });
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.text).toContain("RTCPeerConnection");
  });

  it("pasa la oferta al operador y devuelve su respuesta", async () => {
    const { server, certDir } = makeServer();
    const info = await server.start();
    const offerUrl = info.urls[0].url.replace("/?t=", "/offer?t=");

    const response = await request(offerUrl, {
      method: "POST",
      body: JSON.stringify({ sdp: "v=0" }),
      ca: storedCert(certDir).cert
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ sdp: "answer-for:v=0" });
  });

  it("rechaza tokens equivocados, pedidos mal formados y rutas desconocidas", async () => {
    const { server, certDir } = makeServer();
    const info = await server.start();
    const ca = storedCert(certDir).cert;
    const base = `https://127.0.0.1:${info.port}`;
    const goodOffer = info.urls[0].url.replace("/?t=", "/offer?t=");

    const badToken = await request(`${base}/offer?t=${"0".repeat(32)}`, { method: "POST", body: '{"sdp":"v=0"}', ca });
    expect(badToken.status).toBe(403);
    const noToken = await request(`${base}/offer`, { method: "POST", body: '{"sdp":"v=0"}', ca });
    expect(noToken.status).toBe(403);
    const notJson = await request(goodOffer, { method: "POST", body: "hola", ca });
    expect(notJson.status).toBe(400);
    const noSdp = await request(goodOffer, { method: "POST", body: "{}", ca });
    expect(noSdp.status).toBe(400);
    const unknown = await request(`${base}/otra`, { ca });
    expect(unknown.status).toBe(404);
  });

  it("responde 503 cuando el operador no esta esperando al celular y 502 si no contesta", async () => {
    let fail = false;
    const { server, certDir } = makeServer({
      onOffer: async () => {
        if (fail) {
          throw new Error("sin ventana");
        }
        return "answer";
      }
    });
    const info = await server.start();
    const ca = storedCert(certDir).cert;
    const offerUrl = info.urls[0].url.replace("/?t=", "/offer?t=");
    const post = () => request(offerUrl, { method: "POST", body: '{"sdp":"v=0"}', ca });

    server.stop();
    expect(server.getInfo().accepting).toBe(false);
    expect((await post()).status).toBe(503);

    await server.start();
    expect((await post()).status).toBe(200);

    fail = true;
    expect((await post()).status).toBe(502);
  });

  it("avisa cuando el sistema no deja escribirle al celular y se recupera solo", async () => {
    let reachable = false;
    const probed = [];
    const changes = [];
    let offers = 0;
    const { server, certDir } = makeServer({
      canSendToAddress: async (address) => {
        probed.push(address);
        return reachable;
      },
      onChange: (info) => changes.push(info.problem),
      onOffer: async () => {
        offers += 1;
        return "answer";
      }
    });
    const info = await server.start();
    const ca = storedCert(certDir).cert;
    const post = () =>
      request(info.urls[0].url.replace("/?t=", "/offer?t="), { method: "POST", body: '{"sdp":"v=0"}', ca });

    const blocked = await post();
    expect(blocked.status).toBe(503);
    expect(JSON.parse(blocked.text)).toEqual({ error: "local-network-blocked" });
    expect(probed).toEqual(["127.0.0.1"]);
    // La oferta no llega al operador: no tiene sentido negociar un video que no va a salir.
    expect(offers).toBe(0);
    expect(server.getInfo().problem).toBe("local-network-blocked");

    await post();
    expect(changes).toEqual(["local-network-blocked"]);

    reachable = true;
    expect((await post()).status).toBe(200);
    expect(server.getInfo().problem).toBeNull();
    expect(changes).toEqual(["local-network-blocked", null]);
  });

  it("un stop durante el arranque gana", async () => {
    const { server } = makeServer();
    const starting = server.start();
    server.stop();
    const info = await starting;
    expect(info.accepting).toBe(false);
  });

  it("reusa el certificado guardado y el token cambia en cada arranque", async () => {
    const first = makeServer();
    const firstInfo = await first.server.start();
    const firstCert = storedCert(first.certDir).cert;
    await first.server.close();

    const second = makeServer({ certDir: first.certDir });
    const secondInfo = await second.server.start();
    expect(storedCert(first.certDir).cert).toBe(firstCert);
    expect(new URL(secondInfo.urls[0].url).searchParams.get("t")).not.toBe(
      new URL(firstInfo.urls[0].url).searchParams.get("t")
    );
  });

  it("al cambiar de red avisa y renueva el certificado sin reiniciar el servidor", async () => {
    let interfaces = LOOPBACK_AS_LAN;
    const changes = [];
    const { server, certDir } = makeServer({
      getInterfaces: () => interfaces,
      onChange: (info) => changes.push(info),
      pollMs: 20
    });
    const info = await server.start();
    const firstCert = storedCert(certDir);

    interfaces = {
      ...LOOPBACK_AS_LAN,
      en0: [{ family: "IPv4", address: "192.168.50.7", internal: false }]
    };
    await expect.poll(() => changes.length, { timeout: 2000 }).toBeGreaterThan(0);

    expect(changes.at(-1).urls.map((entry) => entry.address)).toEqual(["192.168.50.7", "127.0.0.1"]);
    const renewed = storedCert(certDir);
    expect(renewed.cert).not.toBe(firstCert.cert);
    expect(renewed.addresses).toEqual(["192.168.50.7", "127.0.0.1"]);
    // El servidor ya atiende con el certificado nuevo, en el mismo puerto.
    const page = await request(info.urls[0].url, { ca: renewed.cert });
    expect(page.status).toBe(200);
  });

  describe("respaldo por HTTPS", () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

    it("pasa los cuadros al operador y devuelve su ultimo estado", async () => {
      const frames = [];
      const { server, certDir } = makeServer({ onFrame: (jpeg) => frames.push(jpeg) });
      const info = await server.start();
      const ca = storedCert(certDir).cert;
      const frameUrl = info.urls[0].url.replace("/?t=", "/frame?t=");

      const first = await request(frameUrl, { method: "POST", body: JPEG, ca, contentType: "image/jpeg" });
      expect(first.status).toBe(200);
      expect(JSON.parse(first.text)).toEqual({ state: null });

      server.setRelayState({ type: "state", canScan: true, scanning: false, prompt: null });
      const second = await request(frameUrl, { method: "POST", body: JPEG, ca, contentType: "image/jpeg" });
      expect(JSON.parse(second.text)).toEqual({ state: { type: "state", canScan: true, scanning: false, prompt: null } });

      expect(frames).toHaveLength(2);
      expect(frames[0].equals(JPEG)).toBe(true);
    });

    it("pasa los pedidos de escanear y cancelar", async () => {
      const commands = [];
      const { server, certDir } = makeServer({ onCommand: (type) => commands.push(type) });
      const info = await server.start();
      const ca = storedCert(certDir).cert;
      const commandUrl = info.urls[0].url.replace("/?t=", "/command?t=");

      expect((await request(commandUrl, { method: "POST", body: '{"type":"scan"}', ca })).status).toBe(200);
      expect((await request(commandUrl, { method: "POST", body: '{"type":"cancel"}', ca })).status).toBe(200);
      expect((await request(commandUrl, { method: "POST", body: '{"type":"borrar"}', ca })).status).toBe(400);
      expect(commands).toEqual(["scan", "cancel"]);
    });

    it("rechaza token equivocado, operador no listo, archivos que no son JPEG y cuadros enormes", async () => {
      const frames = [];
      const { server, certDir } = makeServer({ onFrame: (jpeg) => frames.push(jpeg) });
      const info = await server.start();
      const ca = storedCert(certDir).cert;
      const base = `https://127.0.0.1:${info.port}`;
      const frameUrl = info.urls[0].url.replace("/?t=", "/frame?t=");
      const post = (url, body) => request(url, { method: "POST", body, ca, contentType: "image/jpeg" });

      expect((await post(`${base}/frame?t=${"0".repeat(32)}`, JPEG)).status).toBe(403);
      expect((await post(frameUrl, Buffer.from("no soy una foto"))).status).toBe(400);
      const huge = Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024)]);
      const tooBig = await post(frameUrl, huge).catch((error) => ({ status: error.code }));
      expect([413, "ECONNRESET", "EPIPE"]).toContain(tooBig.status);

      server.setRelayState({ type: "state", canScan: true });
      server.stop();
      expect((await post(frameUrl, JPEG)).status).toBe(503);
      expect(frames).toHaveLength(0);

      // Al volver a esperar un celular no queda el estado de la sesion anterior.
      await server.start();
      expect(JSON.parse((await post(frameUrl, JPEG)).text)).toEqual({ state: null });
    });
  });
});
