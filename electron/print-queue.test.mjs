import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { createPrintQueue } = require("./print-queue.js");
const { driverActivity } = require("./cups.js");

// CUPS de mentira: dos impresoras, cada trabajo enviado queda "sin terminar"
// hasta que el test lo da por impreso con finish().
function createFakeCups(printerNames = ["A", "B"]) {
  let counter = 0;
  const active = new Map(); // jobId -> printer
  const submitted = [];
  const cancelled = [];
  const printers = new Map(printerNames.map((name) => [name, { name, state: "idle", accepting: true, message: "" }]));
  const failingPrinters = new Set();

  return {
    submitted,
    cancelled,
    printers,
    failingPrinters,
    active,
    finish(jobId) {
      active.delete(jobId);
    },
    finishAllOn(printerName) {
      for (const [jobId, printer] of active) {
        if (printer === printerName) active.delete(jobId);
      }
    },
    async listPrinters() {
      return [...printers.values()].map((printer) => ({ ...printer, displayName: printer.name }));
    },
    async listActiveJobs() {
      return [...active].map(([jobId, printer]) => ({ jobId, printer }));
    },
    async submitJob({ printerName, filePath, options }) {
      if (failingPrinters.has(printerName)) {
        throw new Error(`lp: ${printerName} rota`);
      }
      counter += 1;
      const jobId = `${printerName}-${counter}`;
      active.set(jobId, printerName);
      submitted.push({ jobId, printerName, filePath, options });
      return jobId;
    },
    // Impresoras cuyo driver queda colgado después de imprimir: con un
    // cancelado común CUPS las deja "imprimiendo" (esperando al driver hasta
    // JobKillDelay); solo el cancelado forzado las libera en el momento.
    hangingDrivers: new Set(),
    forced: [],
    async cancelJob(jobId, { force = false } = {}) {
      cancelled.push(jobId);
      const printerName = active.get(jobId);
      active.delete(jobId);
      if (force) this.forced.push(jobId);
      if (printerName && this.hangingDrivers.has(printerName)) {
        printers.get(printerName).state = force ? "idle" : "printing";
      }
    },
    finalStates: {},
    async getJobStates() {
      return this.finalStates;
    }
  };
}

function createQueue(cups, configs, extra = {}) {
  let clock = 1_000;
  const queue = createPrintQueue({
    cups,
    getPrinterConfigs: () => configs,
    now: () => clock,
    // Sin timers reales: el test maneja cada vuelta con tick().
    setTimer: () => 0,
    clearTimer: () => {},
    ...extra
  });
  return {
    queue,
    advance(ms) {
      clock += ms;
    }
  };
}

const TWO_PRINTERS = [
  { name: "A", enabled: true, scaling: "fit", options: { PageSize: "4x6" } },
  { name: "B", enabled: true, scaling: "fill", options: { PageSize: "A6", MediaType: "photographic" } }
];

const photos = (count) =>
  Array.from({ length: count }, (_value, index) => ({ photoPath: `/fotos/foto-${index + 1}.jpg` }));

async function settle(queue) {
  // enqueue dispara un tick en segundo plano; se espera a que termine.
  await queue.tick();
  await new Promise((resolve) => setImmediate(resolve));
}

describe("print queue", () => {
  it("reparte una foto por impresora libre y espera a que terminen", async () => {
    const cups = createFakeCups();
    const { queue } = createQueue(cups, TWO_PRINTERS);

    queue.enqueue(photos(5));
    await settle(queue);

    expect(cups.submitted.map((job) => job.printerName).sort()).toEqual(["A", "B"]);
    expect(queue.snapshot().counts).toMatchObject({ queued: 3, printing: 2 });

    // Termina A: el siguiente trabajo va a A, B sigue ocupada.
    cups.finishAllOn("A");
    await queue.tick();
    expect(cups.submitted).toHaveLength(3);
    expect(cups.submitted[2].printerName).toBe("A");
    expect(queue.snapshot().counts).toMatchObject({ queued: 2, printing: 2, done: 1 });

    // Las fotos salen en orden.
    expect(cups.submitted.map((job) => job.filePath)).toEqual([
      "/fotos/foto-1.jpg",
      "/fotos/foto-2.jpg",
      "/fotos/foto-3.jpg"
    ]);
  });

  it("manda las opciones guardadas de cada impresora", async () => {
    const cups = createFakeCups();
    const { queue } = createQueue(cups, TWO_PRINTERS);
    queue.enqueue(photos(2));
    await settle(queue);

    const byPrinter = Object.fromEntries(cups.submitted.map((job) => [job.printerName, job.options]));
    expect(byPrinter.A).toEqual({ PageSize: "4x6", "fit-to-page": true, "print-scaling": "fit" });
    expect(byPrinter.B).toEqual({ PageSize: "A6", MediaType: "photographic", "print-scaling": "fill" });
  });

  it("cada copia es una hoja aparte, intercalando las fotos", async () => {
    const cups = createFakeCups(["A"]);
    const { queue } = createQueue(cups, [{ name: "A", enabled: true, options: {} }]);
    queue.enqueue(photos(2), 3);
    const jobs = queue.snapshot().jobs;
    expect(jobs).toHaveLength(6);
    expect(jobs.map((job) => `${job.fileName}#${job.copy}`)).toEqual([
      "foto-1.jpg#1",
      "foto-2.jpg#1",
      "foto-1.jpg#2",
      "foto-2.jpg#2",
      "foto-1.jpg#3",
      "foto-2.jpg#3"
    ]);
  });

  it("no usa impresoras desactivadas, pausadas o con trabajos de otra app", async () => {
    const cups = createFakeCups(["A", "B", "C"]);
    cups.printers.get("B").state = "stopped";
    cups.active.set("C-99", "C"); // trabajo ajeno en C
    const { queue } = createQueue(cups, [
      { name: "A", enabled: false, options: {} },
      { name: "B", enabled: true, options: {} },
      { name: "C", enabled: true, options: {} }
    ]);

    queue.enqueue(photos(2));
    await settle(queue);
    expect(cups.submitted).toHaveLength(0);
    expect(queue.snapshot().printers.map((printer) => printer.status)).toEqual(["stopped", "busy"]);

    cups.finish("C-99");
    await queue.tick();
    expect(cups.submitted.map((job) => job.printerName)).toEqual(["C"]);
  });

  it("si lp falla en una impresora, el trabajo lo toma otra", async () => {
    const cups = createFakeCups();
    cups.failingPrinters.add("A");
    const { queue } = createQueue(cups, TWO_PRINTERS);

    queue.enqueue(photos(1));
    await settle(queue);
    // Si A fue primero, fallo y volvio a la cola; la siguiente vuelta la toma B.
    await queue.tick();
    expect(cups.submitted.map((job) => job.printerName)).toEqual(["B"]);
    expect(queue.snapshot().printers.find((printer) => printer.name === "A").status).toBe("error");
  });

  it("da por fallido un trabajo despues de varios intentos", async () => {
    const cups = createFakeCups(["A"]);
    cups.failingPrinters.add("A");
    const { queue, advance } = createQueue(cups, [{ name: "A", enabled: true, options: {} }]);
    queue.enqueue(photos(1));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await queue.tick();
      advance(31_000); // pasa el descanso de la impresora
    }
    const [job] = queue.snapshot().jobs;
    expect(job.status).toBe("failed");
    expect(job.message).toContain("rota");
  });

  it("marca trabado un trabajo que tarda y permite mandarlo a otra impresora", async () => {
    const cups = createFakeCups();
    const { queue, advance } = createQueue(cups, TWO_PRINTERS, { stallAfterMs: 60_000 });
    queue.enqueue(photos(2));
    await settle(queue);

    const stuck = queue.snapshot().jobs.find((job) => job.printer === "A");
    cups.finishAllOn("B");
    advance(61_000);
    await queue.tick();
    expect(queue.snapshot().jobs.find((job) => job.id === stuck.id).stalled).toBe(true);

    // B quedo libre pero no hay nada en cola: al mover el trabajo de A, lo toma B.
    await queue.moveToAnotherPrinter(stuck.id);
    await queue.tick();
    expect(cups.cancelled).toContain(stuck.cupsJobId);
    const moved = queue.snapshot().jobs.find((job) => job.id === stuck.id);
    expect(moved.status).toBe("printing");
    expect(moved.printer).toBe("B");
  });

  it("cancela en cola y en CUPS, y permite reintentar", async () => {
    const cups = createFakeCups(["A"]);
    const { queue } = createQueue(cups, [{ name: "A", enabled: true, options: {} }]);
    const [first, second] = queue.enqueue(photos(2));
    await settle(queue);

    await queue.cancel(first);
    expect(cups.cancelled).toHaveLength(1);
    await queue.tick();
    // A quedo libre: sale la segunda.
    expect(queue.snapshot().jobs.find((job) => job.id === second).status).toBe("printing");

    expect(queue.retry(first)).toBe(true);
    expect(queue.snapshot().jobs.find((job) => job.id === first).status).toBe("queued");
  });

  it("si la foto no se puede preparar, falla sin castigar a la impresora", async () => {
    const cups = createFakeCups(["A"]);
    const { queue } = createQueue(cups, [{ name: "A", enabled: true, options: {} }], {
      prepareJob: async (photoPath, config) => {
        if (photoPath.endsWith("foto-1.jpg")) throw new Error("archivo roto");
        return { filePath: `/cache/${photoPath.split("/").pop()}`, options: config.options };
      }
    });
    queue.enqueue(photos(2));
    await settle(queue);
    await queue.tick();
    const [first, second] = queue.snapshot().jobs;
    expect(first).toMatchObject({ status: "failed", message: "archivo roto" });
    expect(second.status).toBe("printing");
    expect(cups.submitted.map((job) => job.filePath)).toEqual(["/cache/foto-2.jpg"]);
  });

  it("un trabajo que CUPS aborto queda como fallido, no como impreso", async () => {
    const cups = createFakeCups(["A"]);
    const { queue } = createQueue(cups, [{ name: "A", enabled: true, options: {} }]);
    const [first, second] = queue.enqueue(photos(2));
    await settle(queue);
    const firstCupsId = queue.snapshot().jobs.find((job) => job.id === first).cupsJobId;

    cups.finalStates = { [firstCupsId]: { state: "aborted", reasons: ["cups-filter-failed"], message: "Falló el driver" } };
    cups.finish(firstCupsId);
    await queue.tick();

    const jobs = queue.snapshot().jobs;
    expect(jobs.find((job) => job.id === first)).toMatchObject({ status: "failed", message: "CUPS no lo pudo imprimir: Falló el driver" });
    expect(jobs.find((job) => job.id === second).status).toBe("printing");
  });

  it("libera la impresora cuando el driver de HP vuelve a inactiva aunque CUPS siga imprimiendo", async () => {
    const cups = createFakeCups(["HP", "EPSON"]);
    cups.driverActivity = driverActivity;
    cups.hangingDrivers.add("HP");
    const { queue, advance } = createQueue(cups, [
      { name: "HP", enabled: true, options: {} },
      { name: "EPSON", enabled: true, options: {} }
    ]);
    queue.enqueue(photos(3));
    await settle(queue);
    const hpJob = queue.snapshot().jobs.find((job) => job.printer === "HP");

    // La HP imprime (ocupada) y vuelve a inactiva; CUPS sigue con el trabajo.
    cups.printers.get("HP").state = "printing";
    cups.printers.get("HP").reasons = "com.hp.s.1-warning,other-report";
    await queue.tick();
    cups.printers.get("HP").reasons = "com.hp.s.0-report,other-report";
    await queue.tick();
    expect(queue.snapshot().jobs.find((job) => job.id === hpJob.id).status).toBe("printing");
    // Mientras tanto la tercera foto espera: no se le suma a ninguna de las dos.
    expect(cups.submitted).toHaveLength(2);
    expect(queue.snapshot().counts.queued).toBe(1);

    advance(21_000);
    await queue.tick();
    // Se corta a la fuerza: un cancelado común dejaría la HP tomada 5 minutos.
    expect(cups.forced).toEqual([hpJob.cupsJobId]);
    expect(queue.snapshot().jobs.find((job) => job.id === hpJob.id).status).toBe("done");
    // La tercera foto va a la HP, que terminó primero; la Epson sigue ocupada.
    await queue.tick();
    expect(cups.submitted.map((job) => job.printerName)).toEqual(expect.arrayContaining(["HP", "EPSON"]));
    expect(cups.submitted[2].printerName).toBe("HP");
  });

  it("no le manda nada a una impresora que CUPS todavía no liberó", async () => {
    const cups = createFakeCups(["HP", "EPSON"]);
    cups.hangingDrivers.add("HP");
    const { queue } = createQueue(cups, [
      { name: "HP", enabled: true, options: {} },
      { name: "EPSON", enabled: true, options: {} }
    ]);
    queue.enqueue(photos(3));
    await settle(queue);
    const hpJob = queue.snapshot().jobs.find((job) => job.printer === "HP");

    // El operador cancela la foto de la HP: cancelado común, el driver sigue vivo.
    await queue.cancel(hpJob.id);
    await queue.tick();
    expect(cups.forced).toHaveLength(0);
    expect(queue.snapshot().printers.find((printer) => printer.name === "HP").status).toBe("finishing");
    expect(cups.submitted).toHaveLength(2);

    // Cuando CUPS la libera, toma la que estaba esperando.
    cups.printers.get("HP").state = "idle";
    await queue.tick();
    expect(cups.submitted[2].printerName).toBe("HP");
  });

  it("no libera una impresora que todavía no empezó (inactiva sin haber estado ocupada)", async () => {
    const cups = createFakeCups(["HP"]);
    cups.driverActivity = driverActivity;
    cups.printers.get("HP").reasons = "com.hp.s.0-report";
    const { queue, advance } = createQueue(cups, [{ name: "HP", enabled: true, options: {} }]);
    queue.enqueue(photos(2));
    await settle(queue);
    advance(60_000);
    await queue.tick();
    expect(cups.cancelled).toHaveLength(0);
    expect(queue.snapshot().counts).toMatchObject({ printing: 1, queued: 1 });
  });

  it("no hace nada si CUPS no responde, y lo informa", async () => {
    const cups = createFakeCups();
    cups.listPrinters = async () => {
      throw new Error("lpstat no anda");
    };
    const { queue } = createQueue(cups, TWO_PRINTERS);
    queue.enqueue(photos(1));
    await settle(queue);
    expect(cups.submitted).toHaveLength(0);
    expect(queue.snapshot().lastCupsError).toContain("lpstat no anda");
  });
});
