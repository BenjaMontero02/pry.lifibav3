"use strict";

// Acceso a CUPS (el sistema de impresion de macOS) por sus comandos: lpstat,
// lpoptions, lp y cancel. Se usan los binarios en vez de la impresion de
// Chromium porque dan lo que la cola necesita: el id de cada trabajo, saber si
// una impresora todavia tiene trabajos pendientes y las opciones reales del
// driver (papel, calidad, bandeja) para configurarlas una sola vez en Ajustes.
//
// En macOS estos comandos responden en el idioma del sistema y no hacen caso
// de LC_ALL/LANG ("lpstat -p" dice "la impresora X esta inactiva"). Por eso no
// se lee ningun texto pensado para personas: solo salidas con estructura fija.
//   lpstat -e            un nombre de cola por linea
//   lpoptions -p X       pares clave=valor (printer-state, printer-state-reasons...)
//   lpstat -W ... -o     "COLA-ID usuario tamano fecha"
//   lp                   se busca "COLA-ID" en la salida, sea cual sea el idioma

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { execFile } = require("child_process");
const photoLayout = require("./photo-layout");

const CUPS_COMMAND_TIMEOUT_MS = 15_000;
const CUPS_BIN = {
  lp: "/usr/bin/lp",
  lpstat: "/usr/bin/lpstat",
  lpoptions: "/usr/bin/lpoptions",
  cancel: "/usr/bin/cancel",
  sips: "/usr/bin/sips",
  ipptool: "/usr/bin/ipptool"
};

// Formatos que los filtros de CUPS en macOS imprimen directo. El resto (WebP,
// BMP, HEIC de la galeria del iPhone) se pasa antes a JPEG con sips, que viene
// con el sistema.
const DIRECT_PRINT_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".tif", ".tiff", ".gif", ".pdf"]);

// Nombres de opciones y valores que se aceptan para pasar a "lp -o clave=valor".
// No hay shell de por medio (execFile), pero un valor que empiece con "-" o que
// traiga "=" o espacios podria cambiar el sentido del argumento.
const SAFE_OPTION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:+\-]*$/;
// Los nombres de cola de CUPS no admiten espacios, "/" ni "#".
const SAFE_PRINTER_NAME = /^[A-Za-z0-9_][^\s/#\\'"]*$/;

// printer-state de IPP.
const PRINTER_STATES = { 3: "idle", 4: "printing", 5: "stopped" };

// printer-state-reasons que puede ver el operador, en castellano. Llegan con
// sufijo -error / -warning / -report, que se saca antes de buscar.
const REASON_LABELS = {
  "media-empty": "Sin papel",
  "media-needed": "Falta papel",
  "media-jam": "Papel atascado",
  "media-low": "Queda poco papel",
  "marker-supply-empty": "Sin tinta o tóner",
  "marker-supply-low": "Tinta o tóner bajo",
  "toner-empty": "Sin tóner",
  "toner-low": "Tóner bajo",
  "marker-waste-full": "Depósito de tinta lleno",
  "marker-waste-almost-full": "Depósito de tinta casi lleno",
  "door-open": "Tapa abierta",
  "cover-open": "Tapa abierta",
  "input-tray-missing": "Falta la bandeja",
  "output-tray-missing": "Falta la bandeja de salida",
  "output-area-full": "Bandeja de salida llena",
  offline: "Desconectada",
  "connecting-to-device": "Conectando con la impresora",
  "cups-waiting-for-job-completed": "Terminando el trabajo",
  paused: "Pausada",
  "cups-missing-filter": "Falta el driver",
  "cups-insecure-filter": "Driver con permisos inseguros",
  "spool-area-full": "Disco de impresión lleno",
  "shutdown": "Apagándose",
  "timed-out": "No responde",
  "stopped-partly": "Detenida en parte",
  "com.hp.e.2": "El driver de HP no recibió respuesta de la impresora (puede haber impreso igual)"
};

// Errores del driver que no frenan la impresora. El de HP informa com.hp.e.2
// ("no me pude comunicar") cuando no le llega la confirmación final de la
// impresora, y en macOS esa confirmación falta aunque la hoja haya salido
// bien. Si la impresora está desconectada de verdad, el trabajo queda sin
// terminar en CUPS y la cola lo marca trabado por tiempo.
const NON_BLOCKING_ERRORS = new Set(["com.hp.e.2-error"]);

// Razones separadas, sin "none". El driver de HP acompaña cada código propio
// con un "other-<gravedad>" genérico: si el único error es uno que no frena,
// ese "other-error" es su pareja y se descarta con él.
function splitReasons(reasonsValue) {
  const reasons = String(reasonsValue || "")
    .split(",")
    .map((reason) => reason.trim())
    .filter((reason) => reason && reason !== "none");
  if (!reasons.some((reason) => NON_BLOCKING_ERRORS.has(reason))) return reasons;
  const otherErrors = reasons.filter(
    (reason) => reason.endsWith("-error") && reason !== "other-error" && !NON_BLOCKING_ERRORS.has(reason)
  );
  return otherErrors.length > 0 ? reasons : reasons.filter((reason) => reason !== "other-error");
}

function runCups(command, args, { timeoutMs = CUPS_COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      CUPS_BIN[command],
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const out = String(stdout || "");
        const err = String(stderr || "").trim();
        if (error) {
          // stderr ya viene en el idioma del sistema: se muestra tal cual.
          const wrapped = new Error(err || error.message);
          wrapped.code = error.code;
          wrapped.stdout = out;
          wrapped.stderr = err;
          reject(wrapped);
          return;
        }
        resolve({ stdout: out, stderr: err });
      }
    );
  });
}

function isSafePrinterName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 127 && SAFE_PRINTER_NAME.test(name);
}

function isSafeOptionToken(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && SAFE_OPTION_TOKEN.test(value);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// "lpstat -e": un nombre de cola por linea. Sin impresoras sale vacio.
function parseDestinationNames(stdout) {
  return String(stdout || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => isSafePrinterName(line));
}

// "lpoptions -p X": clave=valor separados por espacios; un valor con espacios
// viene entre comillas simples o dobles, o con "\ ".
function parseOptionPairs(stdout) {
  const pairs = {};
  const text = String(stdout || "").trim();
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    let key = "";
    while (index < text.length && text[index] !== "=" && !/\s/.test(text[index])) {
      key += text[index];
      index += 1;
    }
    if (!key) break;
    let value = "";
    if (text[index] === "=") {
      index += 1;
      while (index < text.length && !/\s/.test(text[index])) {
        const char = text[index];
        if (char === "'" || char === '"') {
          const end = text.indexOf(char, index + 1);
          const stop = end === -1 ? text.length : end;
          value += text.slice(index + 1, stop);
          index = stop + 1;
        } else if (char === "\\" && index + 1 < text.length) {
          value += text[index + 1];
          index += 2;
        } else {
          value += char;
          index += 1;
        }
      }
    }
    pairs[key] = value;
  }
  return pairs;
}

// Las razones "-report" son informativas segun IPP (los drivers de HP mandan
// codigos propios como "com.hp.s.0-report" mientras imprimen normalmente), asi
// que no se muestran. La excepcion es "offline-report": ayuda a entender por
// que un trabajo no sale.
function describeReasons(reasonsValue) {
  const labels = [];
  for (const reason of splitReasons(reasonsValue)) {
    const severity = (reason.match(/-(error|warning|report)$/) || [])[1] || "";
    const base = severity ? reason.slice(0, -(severity.length + 1)) : reason;
    if (severity === "report" && base !== "offline") continue;
    let label = REASON_LABELS[base];
    if (base === "offline" && severity === "report") label = "Puede estar apagada o dormida";
    if (!label) {
      // Codigos propios del fabricante u otros sin traduccion.
      const generic = severity === "error" ? "Error de la impresora" : "Aviso de la impresora";
      label = base === "other" ? generic : `${generic} (${base})`;
    }
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(" · ");
}

// Estado de una cola a partir de sus pares de lpoptions. "-error" en las
// razones (sin papel, atascada, desconectada) cuenta como impresora frenada
// aunque CUPS todavia no la haya pausado.
function printerFromOptionPairs(name, pairs) {
  const stateCode = Number(pairs["printer-state"]);
  const reasons = String(pairs["printer-state-reasons"] || "none");
  // "offline-report" no frena: varias impresoras lo informan mientras duermen
  // y se despiertan al recibir un trabajo.
  const hasBlockingReason = splitReasons(reasons).some(
    (reason) => (reason.endsWith("-error") && !NON_BLOCKING_ERRORS.has(reason)) || reason === "paused"
  );
  const model = pairs["printer-make-and-model"] || "";
  return {
    name,
    displayName: pairs["printer-info"] || name.replace(/_/g, " "),
    model,
    // macOS a veces instala una impresora con un driver "Generic ..." (PCL,
    // PostScript). Si la impresora no entiende ese lenguaje descarta los datos
    // en silencio: CUPS da el trabajo por terminado y no sale nada.
    genericDriver: /^generic\b/i.test(model),
    state: PRINTER_STATES[stateCode] || "unknown",
    accepting: pairs["printer-is-accepting-jobs"] !== "false",
    reasons,
    blocked: hasBlockingReason,
    message: describeReasons(reasons)
  };
}

// Estado final de los trabajos. lpstat no lo dice (y responde en el idioma
// del sistema), asi que se le pregunta a CUPS por IPP con ipptool, que
// devuelve las palabras clave del estandar en CSV.
const GET_JOBS_TEST = `{
  NAME "lifiba-get-jobs"
  OPERATION Get-Jobs
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR naturalLanguage attributes-natural-language en
  ATTR uri printer-uri $uri
  ATTR name requesting-user-name $user
  ATTR keyword which-jobs $which
  ATTR boolean my-jobs false
  ATTR keyword requested-attributes job-id,job-state,job-state-reasons,job-printer-state-message
  STATUS successful-ok
  DISPLAY job-id
  DISPLAY job-state
  DISPLAY job-state-reasons
  DISPLAY job-printer-state-message
}
`;
// Cancel-Job con "purge-job": CUPS corta en el momento (SIGKILL) el driver y
// la conexión de ese trabajo y deja la impresora libre. Un Cancel-Job común
// (el comando "cancel") solo les avisa (SIGTERM) y espera JobKillDelay a que
// terminen solos: por defecto 300 segundos, aunque el manual diga 30
// (scheduler/conf.c: JobKillDelay = DEFAULT_TIMEOUT). "cancel -x" no sirve
// para esto: manda "purge-jobs", que CUPS ignora al cancelar un trabajo suelto.
const PURGE_JOB_TEST = `{
  NAME "lifiba-purge-job"
  OPERATION Cancel-Job
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR naturalLanguage attributes-natural-language en
  ATTR uri job-uri $uri
  ATTR name requesting-user-name $user
  ATTR boolean purge-job true
  STATUS successful-ok
}
`;

let ipptoolTestDir = null;

function ensureIpptoolTestFile(fileName, content) {
  if (!ipptoolTestDir || !fs.existsSync(ipptoolTestDir)) {
    ipptoolTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "lifibav3-ipptool-"));
  }
  const filePath = path.join(ipptoolTestDir, fileName);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, content, "utf8");
  }
  return filePath;
}

function ensureGetJobsTestFile() {
  return ensureIpptoolTestFile("get-jobs.test", GET_JOBS_TEST);
}

function parseCsvLine(line) {
  const fields = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      fields.push(field);
      field = "";
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

// Salida de "ipptool -c": una linea de encabezado y una por trabajo.
function parseIpptoolJobs(stdout) {
  const lines = String(stdout || "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const headerIndex = lines.findIndex((line) => line.startsWith("job-id"));
  if (headerIndex === -1) return [];
  const header = parseCsvLine(lines[headerIndex]);
  return lines.slice(headerIndex + 1).map((line) => {
    const values = parseCsvLine(line);
    const row = Object.fromEntries(header.map((key, index) => [key, values[index] ?? ""]));
    return {
      number: Number(row["job-id"]),
      state: row["job-state"] || "unknown",
      reasons: String(row["job-state-reasons"] || "")
        .split(",")
        .map((reason) => reason.trim())
        .filter((reason) => reason && reason !== "none"),
      printerMessage: row["job-printer-state-message"] || ""
    };
  }).filter((job) => Number.isFinite(job.number));
}

const JOB_REASON_LABELS = {
  "aborted-by-system": "CUPS lo abortó",
  "job-canceled-by-user": "Cancelado por un usuario",
  "job-canceled-at-device": "Cancelado en la impresora",
  "job-canceled-by-operator": "Cancelado desde macOS",
  "document-format-error": "La impresora no aceptó el formato del archivo",
  "document-unprintable-error": "El archivo no se pudo imprimir",
  "unsupported-document-format": "Formato de archivo no soportado",
  "unsupported-compression": "Compresión no soportada",
  "printer-stopped": "La impresora está pausada",
  "printer-stopped-partly": "La impresora está pausada en parte",
  "job-hold-until-specified": "Retenido en la cola",
  "resources-are-not-ready": "La impresora no está lista",
  "job-incoming": "Recibiendo el archivo",
  "job-printing": "Imprimiendo",
  "job-transforming": "Preparando la impresión",
  "job-queued": "En cola",
  "job-completed-with-errors": "Terminó con errores",
  "job-completed-with-warnings": "Terminó con advertencias",
  "cups-backend-failed": "Falló la conexión con la impresora",
  "cups-filter-failed": "Falló el driver al preparar la impresión",
  "cups-held-for-authentication": "Retenido: pide autenticación"
};

function describeJobReasons(reasons) {
  return reasons
    .map((reason) => JOB_REASON_LABELS[reason])
    .filter(Boolean)
    .filter((label, index, all) => all.indexOf(label) === index)
    .join(" · ");
}

// Estado de los trabajos de una cola: { "COLA-12": { state, reasons, message } }.
// state: pending | pending-held | processing | processing-stopped | canceled |
// aborted | completed.
async function getJobStates(printerName, { which = "all" } = {}) {
  if (!isSafePrinterName(printerName)) {
    throw new Error("Nombre de impresora invalido.");
  }
  const { stdout } = await runCups("ipptool", [
    "-c",
    "-d",
    `which=${which}`,
    "-d",
    `user=${os.userInfo().username}`,
    `ipp://localhost/printers/${encodeURIComponent(printerName)}`,
    ensureGetJobsTestFile()
  ]);
  const states = {};
  for (const job of parseIpptoolJobs(stdout)) {
    const description = describeJobReasons(job.reasons);
    states[`${printerName}-${job.number}`] = {
      state: job.state,
      reasons: job.reasons,
      message: [description, job.printerMessage].filter(Boolean).join(" · ")
    };
  }
  return states;
}

// "HP_LaserJet-12   benjamin   1024   mar 01 dic 2026 10:00:00"
// El nombre de la cola puede tener guiones: el numero es lo que sigue al ultimo.
function parseLpstatJobs(stdout) {
  const jobs = [];
  for (const line of String(stdout || "").split("\n")) {
    const match = line.match(/^(\S+)-(\d+)\s/);
    if (match) {
      jobs.push({ jobId: `${match[1]}-${match[2]}`, printer: match[1], number: Number(match[2]) });
    }
  }
  return jobs;
}

// "request id is HP-12 (1 file(s))" o su traduccion: se busca el id por forma.
function parseLpRequestId(stdout, printerName) {
  const pattern = new RegExp(`(?:^|\\s)(${escapeRegExp(printerName)}-\\d+)(?=\\s|$|[).,])`);
  const match = String(stdout || "").match(pattern);
  return match ? match[1] : null;
}

// lpoptions -l: "PageSize/Media Size: Letter *A4 4x6.Fullbleed". El "*" marca
// el valor que la impresora usa por defecto.
function parseLpoptionsList(stdout) {
  const options = [];
  for (const line of String(stdout || "").split("\n")) {
    const match = line.match(/^([^/:\s]+)(?:\/([^:]*))?:\s*(.*)$/);
    if (!match) {
      continue;
    }
    const [, key, label, rest] = match;
    let defaultValue = null;
    const choices = rest
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => {
        const isDefault = token.startsWith("*");
        const value = isDefault ? token.slice(1) : token;
        if (isDefault) defaultValue = value;
        return { value, label: value };
      });
    if (choices.length === 0) {
      continue;
    }
    options.push({ key, label: (label || key).trim(), defaultValue, choices });
  }
  return options;
}

// Los PPD escriben algunos caracteres en hexadecimal entre < > ("pulg<2E>" es
// "pulg.", "Normal <2F> Bright" es "Normal / Bright"); los bytes van en UTF-8.
function decodePpdHex(text) {
  const value = String(text || "");
  if (!value.includes("<")) return value;
  const parts = [];
  let last = 0;
  for (const match of value.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
    const hex = match[1].replace(/\s+/g, "");
    if (hex.length === 0 || hex.length % 2 !== 0) continue;
    parts.push(Buffer.from(value.slice(last, match.index), "utf8"), Buffer.from(hex, "hex"));
    last = match.index + match[0].length;
  }
  parts.push(Buffer.from(value.slice(last), "utf8"));
  return Buffer.concat(parts).toString("utf8");
}

// Del PPD solo interesan los textos legibles de cada valor ("4x6.Fullbleed" ->
// "4 x 6 in (sin bordes)"). Si el PPD trae traduccion al castellano ("*es.")
// se prefiere esa.
function parsePpdLabels(ppdText) {
  const optionLabels = new Map();
  const choiceLabels = new Map();
  const localizedOptionLabels = new Map();
  const localizedChoiceLabels = new Map();

  for (const line of String(ppdText || "").split(/\r?\n/)) {
    const openUi = line.match(/^\*(?:JCL)?OpenUI \*([^/:\s]+)(?:\/([^:]*))?:/);
    if (openUi) {
      if (openUi[2]) optionLabels.set(openUi[1], openUi[2].trim());
      continue;
    }
    const localizedOption = line.match(/^\*es(?:_[A-Za-z]+)?\.Translation\s+([^/:\s]+)\/([^:]*):/);
    if (localizedOption) {
      localizedOptionLabels.set(localizedOption[1], localizedOption[2].trim());
      continue;
    }
    const localizedChoice = line.match(/^\*es(?:_[A-Za-z]+)?\.([^\s/:]+)\s+([^/:\s]+)\/([^:]*):/);
    if (localizedChoice) {
      localizedChoiceLabels.set(`${localizedChoice[1]}\u0000${localizedChoice[2]}`, localizedChoice[3].trim());
      continue;
    }
    const choice = line.match(/^\*([A-Za-z][^\s/:]*)\s+([^/:\s]+)\/([^:]*):/);
    if (choice && !choice[1].startsWith("Default") && !choice[1].includes(".")) {
      choiceLabels.set(`${choice[1]}\u0000${choice[2]}`, choice[3].trim());
    }
  }

  const decoded = (label) => (label ? decodePpdHex(label) : null);
  return {
    optionLabel: (key) => decoded(localizedOptionLabels.get(key) || optionLabels.get(key)),
    choiceLabel: (key, value) =>
      decoded(localizedChoiceLabels.get(`${key}\u0000${value}`) || choiceLabels.get(`${key}\u0000${value}`))
  };
}

async function listPrinterNames() {
  const { stdout } = await runCups("lpstat", ["-e"]);
  return parseDestinationNames(stdout);
}

// Impresoras del sistema con su estado. Con onlyNames se consultan solo esas
// (la cola mira las que tiene activas; Ajustes las lista todas).
async function listPrinters({ onlyNames = null } = {}) {
  const names = await listPrinterNames();
  const wanted = onlyNames ? names.filter((name) => onlyNames.includes(name)) : names;
  return Promise.all(
    wanted.map(async (name) => {
      const { stdout } = await runCups("lpoptions", ["-p", name]);
      return printerFromOptionPairs(name, parseOptionPairs(stdout));
    })
  );
}

// Trabajos sin terminar de todas las colas (pendientes, retenidos o
// imprimiendose).
async function listActiveJobs() {
  const { stdout } = await runCups("lpstat", ["-W", "not-completed", "-o"]);
  return parseLpstatJobs(stdout);
}

async function getPrinterOptions(printerName) {
  if (!isSafePrinterName(printerName)) {
    throw new Error("Nombre de impresora invalido.");
  }
  const { stdout } = await runCups("lpoptions", ["-p", printerName, "-l"]);
  const options = parseLpoptionsList(stdout);

  // Los textos legibles salen del PPD de la cola. Si no se puede leer (permiso,
  // impresora sin PPD) se muestran los valores tal cual los da CUPS.
  try {
    const ppdPath = `/etc/cups/ppd/${printerName}.ppd`;
    if (fs.existsSync(ppdPath)) {
      // Los PPD de HP declaran ISOLatin1 pero traen las traducciones en UTF-8.
      const labels = parsePpdLabels(photoLayout.decodePpd(fs.readFileSync(ppdPath)));
      for (const option of options) {
        option.label = labels.optionLabel(option.key) || option.label;
        for (const choice of option.choices) {
          choice.label = labels.choiceLabel(option.key, choice.value) || choice.label;
        }
      }
    }
  } catch {
    // Sin textos del PPD se sigue con los valores crudos.
  }

  return options;
}

// Comandos de mantenimiento que el driver acepta por CUPS (*cupsCommands del
// PPD): "Clean" limpia cabezales, "PrintSelfTestPage" imprime el test de
// inyectores. Solo se ofrecen estos dos.
const MAINTENANCE_COMMANDS = ["PrintSelfTestPage", "Clean"];

function parsePpdCommands(ppdText) {
  const match = String(ppdText || "").match(/^\*cupsCommands:\s*"([^"]*)"/m);
  if (!match) return [];
  const declared = match[1].split(/\s+/).filter(Boolean);
  return MAINTENANCE_COMMANDS.filter((command) => declared.includes(command));
}

function getPrinterCommands(printerName) {
  if (!isSafePrinterName(printerName)) return [];
  try {
    return parsePpdCommands(photoLayout.readPpdText(printerName));
  } catch {
    return [];
  }
}

// Manda un comando de mantenimiento como trabajo de CUPS: un archivo de texto
// que empieza con "#CUPS-COMMAND", que CUPS reconoce y le pasa al driver.
async function runPrinterCommand(printerName, command) {
  if (!getPrinterCommands(printerName).includes(command)) {
    throw new Error("La impresora no acepta ese comando.");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lifibav3-cmd-"));
  const filePath = path.join(dir, "command.txt");
  try {
    fs.writeFileSync(filePath, `#CUPS-COMMAND\n${command}\n`);
    return await submitJob({ printerName, filePath, title: command });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Algunos drivers dejan el trabajo "imprimiendo" en CUPS varios minutos
// después de que salió la hoja: el de HP para la DeskJet 2130 espera una
// confirmación de la impresora que en macOS no llega. Su propio estado
// (printer-state-reasons com.hp.s.N) sí dice cuándo la impresora está
// trabajando y cuándo volvió a quedar inactiva.
//   "busy": ocupada (com.hp.s.1 imprimiendo, s.2 conectando, s.5 cancelando)
//   "idle": inactiva (com.hp.s.0)
//   null:  el driver no informa nada de esto, o la impresora no responde
function driverActivity(reasonsValue) {
  const reasons = String(reasonsValue || "")
    .split(",")
    .map((reason) => reason.trim());
  if (reasons.includes("offline-report")) return null;
  const hp = reasons.filter((reason) => /^com\.hp\.s\.\d+-/.test(reason));
  if (hp.some((reason) => /^com\.hp\.s\.(1|2|5)-/.test(reason))) return "busy";
  if (hp.includes("com.hp.s.0-report")) return "idle";
  return null;
}

function buildLpArgs({ printerName, filePath, title, options = {} }) {
  if (!isSafePrinterName(printerName)) {
    throw new Error("Nombre de impresora invalido.");
  }
  const args = ["-d", printerName, "-n", "1"];
  if (title) {
    // El titulo es lo que se ve en la cola de macOS; sin saltos de linea.
    args.push("-t", String(title).replace(/[\r\n]+/g, " ").slice(0, 120));
  }
  for (const [key, value] of Object.entries(options)) {
    if (value === true) {
      if (isSafeOptionToken(key)) args.push("-o", key);
      continue;
    }
    if (!isSafeOptionToken(key) || !isSafeOptionToken(String(value))) {
      continue;
    }
    args.push("-o", `${key}=${value}`);
  }
  // "--" corta el parseo de opciones: un archivo que empiece con "-" no se
  // confunde con un flag.
  args.push("--", filePath);
  return args;
}

async function submitJob(params) {
  const { stdout, stderr } = await runCups("lp", buildLpArgs(params), { timeoutMs: 60_000 });
  const jobId = parseLpRequestId(`${stdout}\n${stderr}`, params.printerName);
  if (!jobId) {
    throw new Error(`CUPS no devolvió el número de trabajo: ${(stdout || stderr).trim() || "(sin salida)"}`);
  }
  return jobId;
}

// Formato real del archivo, por sus primeros bytes. La extensión miente seguido
// (fotos bajadas de la web o de WhatsApp guardadas como .jpg que son WebP o
// PNG) y un archivo mal identificado termina impreso sin la hoja armada.
function sniffFileType(filePath) {
  let head;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      head = Buffer.alloc(12);
      const read = fs.readSync(fd, head, 0, 12, 0);
      head = head.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const ascii = head.toString("latin1");
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpg";
  if (ascii.startsWith("\x89PNG\r\n\x1a\n")) return ".png";
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return ".gif";
  if (ascii.startsWith("II*\0") || ascii.startsWith("MM\0*")) return ".tif";
  if (ascii.startsWith("%PDF-")) return ".pdf";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return ".webp";
  if (ascii.slice(4, 8) === "ftyp") return ".heic";
  if (ascii.startsWith("BM")) return ".bmp";
  return null;
}

// Devuelve un archivo que CUPS sepa imprimir: el original o una copia JPEG en
// cacheDir (una por foto y fecha de modificacion, se reutiliza entre copias).
// Con onlyJpeg, todo lo que no sea JPEG se convierte. Con reencode se convierte
// siempre: sips reescribe el JPEG en su forma más común (8 bits, Huffman).
async function preparePrintableFile(filePath, cacheDir, { onlyJpeg = false, reencode = false } = {}) {
  const type = sniffFileType(filePath) || path.extname(filePath).toLowerCase();
  const direct = onlyJpeg ? type === ".jpg" || type === ".jpeg" : DIRECT_PRINT_EXTENSIONS.has(type);
  if (direct && !reencode) {
    return filePath;
  }
  const stats = fs.statSync(filePath);
  const hash = crypto
    .createHash("sha1")
    .update(`${filePath}\u0000${stats.size}\u0000${stats.mtimeMs}${reencode ? "\u0000reencode" : ""}`)
    .digest("hex");
  const outputPath = path.join(cacheDir, `${hash}.jpg`);
  if (fs.existsSync(outputPath)) {
    return outputPath;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const partialPath = `${outputPath}.${process.pid}.partial.jpg`;
  try {
    await runCups("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "best", filePath, "--out", partialPath], {
      timeoutMs: 60_000
    });
    fs.renameSync(partialPath, outputPath);
  } catch (error) {
    fs.rmSync(partialPath, { force: true });
    const reason = String(error.message || error).split("\n")[0].replace(/^Error:\s*/, "");
    throw new Error(`No se pudo leer la foto para imprimir (${path.basename(filePath)}): ${reason}`);
  }
  return outputPath;
}

// Opciones de CUPS para cuando se le manda la foto suelta y la ajusta él.
function scalingToOptions(scaling) {
  if (scaling === "fill") return { "print-scaling": "fill" };
  if (scaling === "none") return { "print-scaling": "none" };
  return { "fit-to-page": true, "print-scaling": "fit" };
}

// Valores de una opción del PPD con su texto: "*EPIJ_Size 1/A4: ..." -> { value: "1", label: "A4" }.
function ppdChoices(ppdText, key) {
  const choices = [];
  const pattern = new RegExp(`^\\*${escapeRegExp(key)}\\s+([^/:\\s]+)(?:/([^:]*))?:`);
  for (const line of String(ppdText || "").split(/\r?\n/)) {
    const match = line.match(pattern);
    if (match) choices.push({ value: match[1], label: decodePpdHex((match[2] || match[1]).trim()) });
  }
  return choices;
}

// El papel va siempre explícito en el trabajo, y es el mismo con el que se
// arma la hoja: la hoja y el driver no pueden quedar con tamaños distintos
// aunque alguien cambie el papel por defecto de la cola en macOS. Sin papel
// elegido en Ajustes vale el por defecto del driver (ojo: la Epson se instala
// en Carta aunque macOS esté en A4).
//
// El driver de Epson lleva el tamaño por duplicado (PageSize y EPIJ_Size) y usa
// el suyo para ubicar la hoja: si falta, se completa con el del mismo texto.
function completePaperOptions(ppdText, options) {
  const completed = { ...options };
  if (!ppdText) return completed;
  const { defaultPageSize, sizes } = photoLayout.parsePpdPageSizes(ppdText);
  if (!completed.PageSize && defaultPageSize && sizes.has(defaultPageSize) && isSafeOptionToken(defaultPageSize)) {
    completed.PageSize = defaultPageSize;
  }
  if (completed.PageSize && !completed.EPIJ_Size) {
    const vendorSizes = ppdChoices(ppdText, "EPIJ_Size");
    if (vendorSizes.length > 0) {
      const label = ppdChoices(ppdText, "PageSize").find((choice) => choice.value === completed.PageSize)?.label;
      const match =
        vendorSizes.find((choice) => choice.value === completed.PageSize) ||
        (label ? vendorSizes.find((choice) => choice.label === label) : null);
      if (match && isSafeOptionToken(match.value)) completed.EPIJ_Size = match.value;
    }
  }
  return completed;
}

// Archivo y opciones de lp para imprimir una foto con los ajustes de una
// impresora. Si el PPD dice el tamaño del papel, se arma la hoja con márgenes
// parejos (ver photo-layout.js) y CUPS la imprime tal cual: layout "sheet".
//
// Si no hay forma de armarla (impresora sin PPD, tamaño a medida, "Tamaño
// real"), la foto va suelta y la ajusta CUPS: layout "cups". Ese camino no
// centra: CUPS ajusta contra el área imprimible del driver, que no es
// simétrica, y lo hace dos veces (al pasar la foto a PDF y al dibujar la hoja).
// Por eso antes de usarlo se reintenta con la foto reescrita por sips.
async function preparePrintJob({ photoPath, config, cacheDir }) {
  const scaling = config.scaling || "fit";
  let ppdText = null;
  try {
    ppdText = photoLayout.readPpdText(config.name);
  } catch {
    ppdText = null;
  }
  const options = completePaperOptions(ppdText, config.options || {});

  if (scaling !== "none") {
    let paper = null;
    try {
      paper = photoLayout.resolvePaper(ppdText, options.PageSize);
    } catch {
      paper = null;
    }
    if (paper) {
      const sheetFor = (jpegPath) =>
        photoLayout.writePhotoSheet({
          jpegPath,
          paper,
          scaling,
          marginMode: config.margins,
          offsetMm: { x: config.offsetX, y: config.offsetY },
          cacheDir
        });
      const sheetOptions = { ...options, "print-scaling": "none" };
      let jpegPath = await preparePrintableFile(photoPath, cacheDir, { onlyJpeg: true });
      try {
        return { filePath: sheetFor(jpegPath), options: sheetOptions, layout: "sheet" };
      } catch (firstError) {
        // JPEG que no se puede meter tal cual en el PDF (12 bits, codificación
        // aritmética, encabezado roto): sips lo reescribe y se arma la hoja
        // igual. Si sips tampoco lo puede leer, el archivo no es una foto: el
        // trabajo falla con ese mensaje en vez de mandar basura a la impresora.
        jpegPath = await preparePrintableFile(photoPath, cacheDir, { onlyJpeg: true, reencode: true });
        try {
          return { filePath: sheetFor(jpegPath), options: sheetOptions, layout: "sheet" };
        } catch (secondError) {
          console.warn(
            `[print] No se pudo armar la hoja de ${path.basename(photoPath)} (${String(firstError.message || firstError)}; ` +
              `${String(secondError.message || secondError)}): la ajusta CUPS y puede salir descentrada.`
          );
          return { filePath: jpegPath, options: { ...options, ...scalingToOptions(scaling) }, layout: "cups" };
        }
      }
    }
  }
  return {
    filePath: await preparePrintableFile(photoPath, cacheDir),
    options: { ...options, ...scalingToOptions(scaling) },
    layout: "cups"
  };
}

function buildPurgeJobArgs(jobId, userName, testFilePath) {
  const number = String(jobId).match(/-(\d+)$/)[1];
  return ["-q", "-d", `user=${userName}`, `ipp://localhost/jobs/${number}`, testFilePath];
}

// Cancela un trabajo. Con force lo corta en el momento y libera la impresora
// (ver PURGE_JOB_TEST): es para un trabajo cuya hoja ya salió y que el driver
// dejó colgado. Sin force el driver termina prolijo (para cancelar a mitad de
// una hoja), pero la impresora puede quedar tomada hasta JobKillDelay.
async function cancelJob(jobId, { force = false } = {}) {
  if (!/^\S+-\d+$/.test(String(jobId || ""))) {
    return;
  }
  if (force) {
    try {
      await runCups(
        "ipptool",
        buildPurgeJobArgs(jobId, os.userInfo().username, ensureIpptoolTestFile("purge-job.test", PURGE_JOB_TEST))
      );
      return;
    } catch {
      // Si CUPS no acepta la purga, queda el cancelado común.
    }
  }
  await runCups("cancel", [jobId]);
}

module.exports = {
  listPrinters,
  listActiveJobs,
  getPrinterOptions,
  submitJob,
  cancelJob,
  buildPurgeJobArgs,
  PURGE_JOB_TEST,
  preparePrintableFile,
  preparePrintJob,
  completePaperOptions,
  sniffFileType,
  getPrinterCommands,
  runPrinterCommand,
  parsePpdCommands,
  driverActivity,
  decodePpdHex,
  scalingToOptions,
  isSafePrinterName,
  isSafeOptionToken,
  buildLpArgs,
  parseDestinationNames,
  parseOptionPairs,
  printerFromOptionPairs,
  describeReasons,
  getJobStates,
  parseIpptoolJobs,
  describeJobReasons,
  parseLpstatJobs,
  parseLpRequestId,
  parseLpoptionsList,
  parsePpdLabels
};
