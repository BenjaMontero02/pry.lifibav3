"use strict";

const path = require("path");

// Cola de impresion con varias impresoras. Cada copia de cada foto es un
// trabajo aparte (una hoja), asi 5 fotos con 2 impresoras salen en paralelo:
// el despachador le da el siguiente trabajo a la impresora que quede libre.
//
// "Libre" se le pregunta a CUPS: la impresora no tiene ningun trabajo sin
// terminar en su cola (ni nuestro ni de otra app), no esta pausada y acepta
// trabajos. A cada impresora se le manda de a un trabajo; el siguiente sale
// cuando CUPS da el anterior por terminado. Si una impresora se queda sin
// papel o se traba, su trabajo queda retenido en CUPS, la impresora sigue
// "ocupada" y el resto de la cola sale por las otras.

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_IDLE_POLL_INTERVAL_MS = 10_000;
// Un trabajo que tarda mas que esto se marca como trabado para que el operador
// revise la impresora. No se reenvia solo: podria salir la foto dos veces.
const DEFAULT_STALL_AFTER_MS = 3 * 60_000;
// Si el driver informa que la impresora trabajó y volvió a quedar inactiva,
// pasado este tiempo la hoja ya salió aunque CUPS siga mostrando el trabajo
// (ver driverActivity en cups.js).
const DEFAULT_DRIVER_IDLE_RELEASE_MS = 20_000;
// Si "lp" falla contra una impresora, se la deja descansar antes de volver a
// mandarle algo, y el trabajo vuelve a la cola para que lo tome otra.
const SUBMIT_FAILURE_COOLDOWN_MS = 30_000;
const MAX_SUBMIT_ATTEMPTS = 3;
const MAX_FINISHED_JOBS_KEPT = 100;

const ACTIVE_STATUSES = new Set(["queued", "sending", "printing"]);
const FINISHED_STATUSES = new Set(["done", "failed", "cancelled"]);

function scalingToOptions(scaling) {
  if (scaling === "fill") return { "print-scaling": "fill" };
  if (scaling === "none") return { "print-scaling": "none" };
  return { "fit-to-page": true, "print-scaling": "fit" };
}

function defaultPrepareJob(photoPath, config) {
  return { filePath: photoPath, options: { ...(config.options || {}), ...scalingToOptions(config.scaling) } };
}

function createPrintQueue({
  cups,
  getPrinterConfigs,
  // Arma lo que se le manda a lp para esa foto en esa impresora: { filePath, options }.
  prepareJob = async (photoPath, config) => defaultPrepareJob(photoPath, config),
  onChange = () => {},
  now = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  idlePollIntervalMs = DEFAULT_IDLE_POLL_INTERVAL_MS,
  stallAfterMs = DEFAULT_STALL_AFTER_MS,
  driverIdleReleaseMs = DEFAULT_DRIVER_IDLE_RELEASE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let jobs = [];
  let nextJobNumber = 1;
  // name -> { cooldownUntil, lastError, lastAssignedAt }
  const printerRuntime = new Map();
  // Ultima foto de CUPS: impresoras del sistema y colas activas.
  let systemPrinters = [];
  let activeCupsJobs = [];
  let lastCupsError = "";
  let lastCupsCheckAt = 0;

  let tickRequested = false;
  let timerId = null;
  let stopped = false;
  let lastEmitted = "";

  function runtimeFor(name) {
    if (!printerRuntime.has(name)) {
      printerRuntime.set(name, { cooldownUntil: 0, lastError: "", lastAssignedAt: 0 });
    }
    return printerRuntime.get(name);
  }

  function enabledConfigs() {
    return (getPrinterConfigs() || []).filter((config) => config && config.enabled && config.name);
  }

  function printerView(config) {
    const system = systemPrinters.find((printer) => printer.name === config.name);
    const runtime = runtimeFor(config.name);
    const ourJob = jobs.find(
      (job) => job.printer === config.name && (job.status === "printing" || job.status === "sending")
    );
    const foreignJobs = activeCupsJobs.filter(
      (cupsJob) => cupsJob.printer === config.name && !jobs.some((job) => job.cupsJobId === cupsJob.jobId)
    ).length;

    let status = "free";
    let message = "";
    if (!system) {
      status = "missing";
      message = lastCupsCheckAt ? "No aparece en el sistema: ¿está apagada o desconectada?" : "";
    } else if (system.state === "stopped" || system.blocked) {
      status = "stopped";
      message = system.message || "Pausada en macOS.";
    } else if (!system.accepting) {
      status = "stopped";
      message = "No está aceptando trabajos.";
    } else if (ourJob || foreignJobs > 0) {
      status = "busy";
      message = ourJob ? "" : `Tiene ${foreignJobs} trabajo(s) de otra aplicación.`;
    } else if (system.state === "printing") {
      // Sin trabajos pero macOS la sigue mostrando ocupada: el driver todavía
      // no terminó de cerrar el último (el de HP tarda hasta que macOS lo corta).
      status = "finishing";
      message = "Ya imprimió; macOS todavía no la liberó.";
    } else if (runtime.cooldownUntil > now()) {
      status = "error";
      message = runtime.lastError;
    }
    // Avisos que no frenan (tinta baja, poco papel) se muestran igual.
    if (!message && system?.message) {
      message = system.message;
    }

    return {
      name: config.name,
      displayName: config.displayName || system?.displayName || config.name,
      status,
      message,
      currentJobId: ourJob ? ourJob.id : null,
      lastError: runtime.lastError,
      model: system?.model || "",
      genericDriver: Boolean(system?.genericDriver)
    };
  }

  function snapshot() {
    const counts = { queued: 0, sending: 0, printing: 0, done: 0, failed: 0, cancelled: 0 };
    for (const job of jobs) {
      counts[job.status] = (counts[job.status] || 0) + 1;
    }
    return {
      jobs: jobs.map((job) => ({ ...job })),
      printers: enabledConfigs().map(printerView),
      counts,
      lastCupsError,
      lastCupsCheckAt
    };
  }

  function emit() {
    const state = snapshot();
    const serialized = JSON.stringify({ ...state, lastCupsCheckAt: 0 });
    if (serialized === lastEmitted) {
      return;
    }
    lastEmitted = serialized;
    try {
      onChange(state);
    } catch {
      // Un listener roto no puede frenar la cola.
    }
  }

  function hasActiveJobs() {
    return jobs.some((job) => ACTIVE_STATUSES.has(job.status));
  }

  function schedule() {
    if (stopped) return;
    if (timerId) {
      clearTimer(timerId);
      timerId = null;
    }
    // Con trabajos en curso se mira seguido; sin trabajos, el estado de las
    // impresoras configuradas (libre, pausada, apagada) se refresca mas despacio.
    const delay = hasActiveJobs()
      ? pollIntervalMs
      : enabledConfigs().length > 0
        ? idlePollIntervalMs
        : null;
    if (delay !== null) {
      timerId = setTimer(() => {
        timerId = null;
        requestTick();
      }, delay);
    }
  }

  function pruneFinished() {
    const finished = jobs.filter((job) => FINISHED_STATUSES.has(job.status));
    if (finished.length <= MAX_FINISHED_JOBS_KEPT) return;
    const drop = new Set(finished.slice(0, finished.length - MAX_FINISHED_JOBS_KEPT).map((job) => job.id));
    jobs = jobs.filter((job) => !drop.has(job.id));
  }

  async function refreshCups() {
    try {
      const onlyNames = enabledConfigs().map((config) => config.name);
      const [printers, active] = await Promise.all([cups.listPrinters({ onlyNames }), cups.listActiveJobs()]);
      systemPrinters = printers;
      activeCupsJobs = active;
      lastCupsError = "";
      lastCupsCheckAt = now();
      return true;
    } catch (error) {
      lastCupsError = `No se pudo consultar el sistema de impresión: ${String(error.message || error)}`;
      return false;
    }
  }

  // Estado final de los trabajos que salieron de la cola de CUPS, por
  // impresora. Si no se puede consultar, se asume que terminaron bien (es lo
  // que pasa casi siempre y no frena la cola).
  async function finalStatesFor(finishedJobs) {
    if (typeof cups.getJobStates !== "function" || finishedJobs.length === 0) {
      return {};
    }
    const printers = [...new Set(finishedJobs.map((job) => job.printer))];
    const results = await Promise.all(
      printers.map((printerName) => cups.getJobStates(printerName, { which: "completed" }).catch(() => ({})))
    );
    return Object.assign({}, ...results);
  }

  async function updatePrintingJobs() {
    const activeIds = new Set(activeCupsJobs.map((cupsJob) => cupsJob.jobId));
    const currentTime = now();
    const finished = jobs.filter((job) => job.status === "printing" && !activeIds.has(job.cupsJobId));
    const finalStates = await finalStatesFor(finished);

    for (const job of finished) {
      if (job.status !== "printing") continue; // cambio mientras se consultaba
      const final = finalStates[job.cupsJobId];
      job.finishedAt = currentTime;
      job.stalled = false;
      if (final?.state === "aborted") {
        job.status = "failed";
        job.message = `CUPS no lo pudo imprimir${final.message ? `: ${final.message}` : "."}`;
      } else if (final?.state === "canceled") {
        job.status = "cancelled";
        job.message = final.message || "Cancelado desde macOS.";
      } else {
        job.status = "done";
        job.message = "";
      }
    }

    const released = [];
    for (const job of jobs) {
      if (job.status !== "printing") continue;
      const system = systemPrinters.find((printer) => printer.name === job.printer);

      // Driver que deja el trabajo colgado después de imprimir: si la impresora
      // estuvo ocupada con este trabajo y ya volvió a estar inactiva un rato, la
      // hoja salió.
      const activity =
        system && typeof cups.driverActivity === "function" ? cups.driverActivity(system.reasons) : null;
      if (activity === "busy") {
        job.driverSawBusy = true;
        job.driverIdleSince = null;
      } else if (activity === "idle" && job.driverSawBusy) {
        job.driverIdleSince = job.driverIdleSince || currentTime;
        if (currentTime - job.driverIdleSince >= driverIdleReleaseMs) {
          released.push(job);
          continue;
        }
      } else {
        job.driverIdleSince = null;
      }

      // Una impresora pausada (macOS la pausa si se desconecta o da error) no
      // va a terminar sola: el trabajo se marca trabado sin esperar.
      job.stalled =
        currentTime - job.startedAt > stallAfterMs || !system || system.state === "stopped" || system.blocked;
      job.message = job.stalled ? system?.message || "Tarda más de lo normal: revisá la impresora." : "";
    }

    // Se da por impreso y se saca de CUPS a la fuerza: la hoja ya salió, y con
    // un cancelado común CUPS deja la impresora tomada hasta 5 minutos más
    // esperando que el driver termine solo. En ese tiempo la cola no le puede
    // mandar nada y la foto siguiente termina yendo a la otra impresora.
    for (const job of released) {
      job.status = "done";
      job.stalled = false;
      job.finishedAt = currentTime;
      job.message = "";
      activeCupsJobs = activeCupsJobs.filter((cupsJob) => cupsJob.jobId !== job.cupsJobId);
      await cups.cancelJob(job.cupsJobId, { force: true }).catch(() => undefined);
    }
  }

  function availablePrinters(configs) {
    return configs
      .map((config) => ({ config, view: printerView(config) }))
      .filter(({ view }) => view.status === "free")
      .map(({ config }) => config)
      // La que hace mas que no recibe un trabajo va primero: con dos
      // impresoras libres, las fotos se alternan entre las dos.
      .sort((a, b) => runtimeFor(a.name).lastAssignedAt - runtimeFor(b.name).lastAssignedAt);
  }

  function takeNextJobFor(printerName, otherPrinterUsable) {
    const queued = jobs.filter((job) => job.status === "queued");
    // Un trabajo sacado de una impresora trabada no vuelve a esa misma
    // mientras haya otra en condiciones de imprimirlo (aunque ahora este ocupada).
    return queued.find((job) => !otherPrinterUsable || job.avoidPrinter !== printerName) || null;
  }

  async function submit(job, config) {
    const runtime = runtimeFor(config.name);
    let prepared;
    try {
      prepared = await prepareJob(job.photoPath, config);
    } catch (error) {
      // Problema del archivo, no de la impresora: no se reintenta en otra.
      if (job.status === "sending") {
        job.status = "failed";
        job.printer = null;
        job.finishedAt = now();
        job.message = String(error.message || error);
      }
      return;
    }
    try {
      const cupsJobId = await cups.submitJob({
        printerName: config.name,
        filePath: prepared.filePath,
        title: job.fileName,
        options: prepared.options
      });
      if (job.status !== "sending") {
        // Se cancelo mientras se enviaba: el trabajo ya esta en CUPS, se baja.
        await cups.cancelJob(cupsJobId).catch(() => undefined);
        return;
      }
      job.status = "printing";
      job.cupsJobId = cupsJobId;
      job.startedAt = now();
      runtime.lastError = "";
    } catch (error) {
      const reason = String(error.message || error);
      runtime.lastError = reason;
      runtime.cooldownUntil = now() + SUBMIT_FAILURE_COOLDOWN_MS;
      if (job.status !== "sending") return;
      job.attempts += 1;
      job.printer = null;
      if (job.attempts >= MAX_SUBMIT_ATTEMPTS) {
        job.status = "failed";
        job.finishedAt = now();
        job.message = `No se pudo enviar a la impresora: ${reason}`;
      } else {
        job.status = "queued";
        job.message = `Reintentando (falló en ${config.displayName || config.name}).`;
      }
    }
  }

  async function dispatch() {
    const configs = enabledConfigs();
    const usable = configs
      .map((config) => ({ name: config.name, status: printerView(config).status }))
      .filter(({ status }) => status === "free" || status === "busy" || status === "finishing");
    const free = availablePrinters(configs);
    const submissions = [];
    for (const config of free) {
      const job = takeNextJobFor(config.name, usable.some(({ name }) => name !== config.name));
      if (!job) continue;
      job.status = "sending";
      job.printer = config.name;
      job.printerDisplayName = config.displayName || config.name;
      job.message = "";
      runtimeFor(config.name).lastAssignedAt = now();
      submissions.push(submit(job, config));
    }
    if (submissions.length > 0) {
      emit();
      await Promise.all(submissions);
    }
  }

  let currentTick = null;

  // Una sola vuelta a la vez. Si piden otra mientras corre, se encadena al
  // final de la actual y quien la pidio espera a que termine.
  function tick() {
    if (stopped) return Promise.resolve();
    if (currentTick) {
      tickRequested = true;
      return currentTick;
    }
    currentTick = (async () => {
      try {
        do {
          tickRequested = false;
          const ok = await refreshCups();
          if (ok) {
            await updatePrintingJobs();
            await dispatch();
          }
          pruneFinished();
          emit();
        } while (tickRequested && !stopped);
      } finally {
        currentTick = null;
        schedule();
      }
    })();
    return currentTick;
  }

  function requestTick() {
    tick().catch(() => undefined);
  }

  function enqueue(items, copies = 1) {
    const copyCount = Math.max(1, Math.min(50, Math.floor(Number(copies) || 1)));
    const created = [];
    const batchId = `b${now()}-${nextJobNumber}`;
    for (let copy = 1; copy <= copyCount; copy += 1) {
      // Primero una copia de cada foto y despues las siguientes: si alguien
      // pide 3 fotos x 2 copias, en la primera vuelta ya salen las 3 distintas.
      for (const item of items) {
        const job = {
          id: `job-${nextJobNumber}`,
          batchId,
          photoPath: item.photoPath,
          fileName: item.fileName || path.basename(item.photoPath),
          displayNumber: item.displayNumber ?? null,
          copy,
          copies: copyCount,
          status: "queued",
          printer: null,
          printerDisplayName: null,
          cupsJobId: null,
          attempts: 0,
          avoidPrinter: null,
          stalled: false,
          message: "",
          createdAt: now(),
          startedAt: null,
          finishedAt: null
        };
        nextJobNumber += 1;
        jobs.push(job);
        created.push(job);
      }
    }
    emit();
    requestTick();
    return created.map((job) => job.id);
  }

  function findJob(jobId) {
    return jobs.find((job) => job.id === jobId) || null;
  }

  async function cancel(jobId) {
    const job = findJob(jobId);
    if (!job || !ACTIVE_STATUSES.has(job.status)) return false;
    const wasPrinting = job.status === "printing";
    const cupsJobId = job.cupsJobId;
    job.status = "cancelled";
    job.finishedAt = now();
    job.stalled = false;
    emit();
    if (wasPrinting && cupsJobId) {
      await cups.cancelJob(cupsJobId).catch(() => undefined);
    }
    requestTick();
    return true;
  }

  function cancelQueued() {
    let count = 0;
    for (const job of jobs) {
      if (job.status === "queued") {
        job.status = "cancelled";
        job.finishedAt = now();
        count += 1;
      }
    }
    emit();
    return count;
  }

  // Saca un trabajo de la impresora donde quedo (trabada, sin papel) y lo
  // pone primero en la cola para que lo tome otra.
  async function moveToAnotherPrinter(jobId) {
    const job = findJob(jobId);
    if (!job || job.status !== "printing") return false;
    const previousPrinter = job.printer;
    const cupsJobId = job.cupsJobId;
    jobs = [
      { ...job, status: "queued", printer: null, printerDisplayName: null, cupsJobId: null, startedAt: null, stalled: false, avoidPrinter: previousPrinter, message: "" },
      ...jobs.filter((other) => other.id !== jobId)
    ];
    emit();
    await cups.cancelJob(cupsJobId).catch(() => undefined);
    requestTick();
    return true;
  }

  function retry(jobId) {
    const job = findJob(jobId);
    if (!job || (job.status !== "failed" && job.status !== "cancelled")) return false;
    Object.assign(job, {
      status: "queued",
      printer: null,
      printerDisplayName: null,
      cupsJobId: null,
      attempts: 0,
      stalled: false,
      message: "",
      startedAt: null,
      finishedAt: null
    });
    emit();
    requestTick();
    return true;
  }

  function clearFinished() {
    jobs = jobs.filter((job) => !FINISHED_STATUSES.has(job.status));
    emit();
  }

  function stop() {
    stopped = true;
    if (timerId) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  return {
    enqueue,
    cancel,
    cancelQueued,
    moveToAnotherPrinter,
    retry,
    clearFinished,
    refresh: requestTick,
    tick,
    snapshot,
    stop
  };
}

module.exports = { createPrintQueue, scalingToOptions };
