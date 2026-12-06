import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const cups = require("./cups.js");

describe("cups parsers", () => {
  it("lee los nombres de cola de lpstat -e", () => {
    expect(cups.parseDestinationNames("HP_LaserJet_Pro\nEPSON_L8050-Series\n\n")).toEqual([
      "HP_LaserJet_Pro",
      "EPSON_L8050-Series"
    ]);
    expect(cups.parseDestinationNames("")).toEqual([]);
  });

  it("lee los pares de lpoptions -p con comillas y escapes", () => {
    const pairs = cups.parseOptionPairs(
      "copies=1 device-uri=ipp://10.0.0.5/ipp/print finishings=3 printer-info='EPSON L8050 Series' " +
        "printer-is-accepting-jobs=true printer-make-and-model=HP\\ LaserJet\\ Pro printer-state=4 " +
        'printer-state-reasons=media-empty-error,marker-supply-low-warning printer-location="Mesa 1" job-sheets=none,none\n'
    );
    expect(pairs).toMatchObject({
      "device-uri": "ipp://10.0.0.5/ipp/print",
      "printer-info": "EPSON L8050 Series",
      "printer-make-and-model": "HP LaserJet Pro",
      "printer-state": "4",
      "printer-state-reasons": "media-empty-error,marker-supply-low-warning",
      "printer-location": "Mesa 1",
      "job-sheets": "none,none"
    });
  });

  it("arma el estado de la impresora sin depender del idioma", () => {
    const libre = cups.printerFromOptionPairs("HP", {
      "printer-state": "3",
      "printer-state-reasons": "none",
      "printer-is-accepting-jobs": "true",
      "printer-info": "HP LaserJet"
    });
    expect(libre).toMatchObject({ state: "idle", blocked: false, accepting: true, message: "", displayName: "HP LaserJet" });

    const sinPapel = cups.printerFromOptionPairs("Epson_Foto", {
      "printer-state": "4",
      "printer-state-reasons": "media-empty-error,marker-supply-low-warning",
      "printer-is-accepting-jobs": "true"
    });
    expect(sinPapel).toMatchObject({
      state: "printing",
      blocked: true,
      message: "Sin papel · Tinta o tóner bajo",
      displayName: "Epson Foto"
    });

    // Dormida: avisa offline pero no se la saltea, se despierta con el trabajo.
    const dormida = cups.printerFromOptionPairs("HP", { "printer-state": "3", "printer-state-reasons": "offline-report" });
    expect(dormida.blocked).toBe(false);

    const pausada = cups.printerFromOptionPairs("HP", {
      "printer-state": "5",
      "printer-state-reasons": "paused",
      "printer-is-accepting-jobs": "false"
    });
    expect(pausada).toMatchObject({ state: "stopped", blocked: true, accepting: false, message: "Pausada" });
  });

  it("lee trabajos sin terminar aunque la cola tenga guiones", () => {
    const stdout = [
      "EPSON_L8050-Series-12   benja   2048   mar 01 dic 2026 10:00:00",
      "HP-3    benja   1024   Tue Dec  1 10:00:01 2026",
      ""
    ].join("\n");
    expect(cups.parseLpstatJobs(stdout)).toEqual([
      { jobId: "EPSON_L8050-Series-12", printer: "EPSON_L8050-Series", number: 12 },
      { jobId: "HP-3", printer: "HP", number: 3 }
    ]);
  });

  it("encuentra el id del trabajo en la salida de lp en cualquier idioma", () => {
    expect(cups.parseLpRequestId("request id is HP-42 (1 file(s))\n", "HP")).toBe("HP-42");
    expect(cups.parseLpRequestId("la id. de la petición es EPSON_L8050-Series-7 (1 archivo(s))\n", "EPSON_L8050-Series")).toBe(
      "EPSON_L8050-Series-7"
    );
    expect(cups.parseLpRequestId("request id is OTRA-5 (1 file(s))", "HP")).toBeNull();
  });

  it("lee las opciones de lpoptions -l con su valor por defecto", () => {
    const stdout = [
      "PageSize/Media Size: Letter *A4 4x6.Fullbleed",
      "cupsPrintQuality/Quality: Draft *Normal High",
      "Duplex/2-Sided Printing: *None DuplexNoTumble",
      ""
    ].join("\n");
    const [pageSize, quality] = cups.parseLpoptionsList(stdout);
    expect(pageSize).toEqual({
      key: "PageSize",
      label: "Media Size",
      defaultValue: "A4",
      choices: [
        { value: "Letter", label: "Letter" },
        { value: "A4", label: "A4" },
        { value: "4x6.Fullbleed", label: "4x6.Fullbleed" }
      ]
    });
    expect(quality.defaultValue).toBe("Normal");
  });

  it("toma del PPD los textos legibles, prefiriendo el castellano", () => {
    const labels = cups.parsePpdLabels(
      [
        '*OpenUI *PageSize/Media Size: PickOne',
        '*DefaultPageSize: A4',
        '*PageSize A4/A4: "<</PageSize[595 842]>>setpagedevice"',
        '*PageSize 4x6.Fullbleed/4 x 6 in (Borderless): "<<>>setpagedevice"',
        '*es.Translation PageSize/Tamaño del papel: ""',
        '*es.PageSize 4x6.Fullbleed/10 x 15 cm (sin bordes): ""'
      ].join("\n")
    );
    expect(labels.optionLabel("PageSize")).toBe("Tamaño del papel");
    expect(labels.choiceLabel("PageSize", "4x6.Fullbleed")).toBe("10 x 15 cm (sin bordes)");
    expect(labels.choiceLabel("PageSize", "A4")).toBe("A4");
    expect(labels.choiceLabel("PageSize", "Letter")).toBeNull();
  });

  it("arma los argumentos de lp descartando valores peligrosos", () => {
    const args = cups.buildLpArgs({
      printerName: "HP",
      filePath: "-raro.jpg",
      title: "foto\n1.jpg",
      options: {
        PageSize: "4x6.Fullbleed",
        "fit-to-page": true,
        MediaType: "-o evil",
        "bad key": "x"
      }
    });
    expect(args).toEqual([
      "-d",
      "HP",
      "-n",
      "1",
      "-t",
      "foto 1.jpg",
      "-o",
      "PageSize=4x6.Fullbleed",
      "-o",
      "fit-to-page",
      "--",
      "-raro.jpg"
    ]);
    expect(() => cups.buildLpArgs({ printerName: "-d otra", filePath: "x.jpg" })).toThrow();
  });

  it("lee el estado final de los trabajos que devuelve ipptool -c", () => {
    const jobs = cups.parseIpptoolJobs(
      [
        "job-id,job-state,job-state-reasons,job-printer-state-message",
        "3,completed,processing-to-stop-point,",
        '4,aborted,"aborted-by-system,cups-filter-failed","Filter failed"',
        ""
      ].join("\n")
    );
    expect(jobs).toEqual([
      { number: 3, state: "completed", reasons: ["processing-to-stop-point"], printerMessage: "" },
      { number: 4, state: "aborted", reasons: ["aborted-by-system", "cups-filter-failed"], printerMessage: "Filter failed" }
    ]);
    expect(cups.describeJobReasons(jobs[1].reasons)).toBe("CUPS lo abortó · Falló el driver al preparar la impresión");
  });

  it("no muestra como error los avisos informativos del driver", () => {
    const hp = cups.printerFromOptionPairs("HP", {
      "printer-state": "4",
      "printer-state-reasons": "com.hp.s.0-report,other-report"
    });
    expect(hp).toMatchObject({ blocked: false, message: "" });
    expect(cups.describeReasons("offline-report")).toBe("Puede estar apagada o dormida");
    expect(cups.describeReasons("com.hp.s.7-error")).toBe("Error de la impresora (com.hp.s.7)");
    expect(cups.describeReasons("other-warning")).toBe("Aviso de la impresora");
  });

  it("no frena la impresora por la confirmación que el driver de HP no recibe", () => {
    const aviso = "El driver de HP no recibió respuesta de la impresora (puede haber impreso igual)";
    const hp = cups.printerFromOptionPairs("HP", {
      "printer-state": "3",
      "printer-state-reasons": "com.hp.e.2-error,other-error"
    });
    expect(hp).toMatchObject({ state: "idle", blocked: false, message: aviso });

    // Si macOS pausó la cola, sigue pausada: los trabajos no salen hasta reanudarla.
    const pausada = cups.printerFromOptionPairs("HP", {
      "printer-state": "5",
      "printer-state-reasons": "com.hp.e.2-error,other-error,paused"
    });
    expect(pausada).toMatchObject({ state: "stopped", blocked: true, message: `${aviso} · Pausada` });

    // Con otro error de verdad al lado, frena y el "other-error" se muestra.
    const conOtroError = cups.printerFromOptionPairs("HP", {
      "printer-state": "3",
      "printer-state-reasons": "com.hp.e.2-error,com.hp.e.4-error,other-error"
    });
    expect(conOtroError.blocked).toBe(true);
    expect(conOtroError.message).toBe(`${aviso} · Error de la impresora (com.hp.e.4) · Error de la impresora`);
    expect(cups.printerFromOptionPairs("X", { "printer-state": "3", "printer-state-reasons": "other-error" }).blocked).toBe(true);
  });

  it("detecta impresoras instaladas con driver generico", () => {
    expect(cups.printerFromOptionPairs("HP", { "printer-make-and-model": "Generic PCL Laser Printer" }).genericDriver).toBe(true);
    expect(cups.printerFromOptionPairs("HP", { "printer-make-and-model": "HP DeskJet 2130 series" }).genericDriver).toBe(false);
  });

  it("reconoce el formato por el contenido y no por la extensión", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lifibav3-sniff-"));
    try {
      const write = (name, bytes) => {
        const filePath = path.join(dir, name);
        fs.writeFileSync(filePath, Buffer.from(bytes));
        return filePath;
      };
      // PNG y WebP guardados como .jpg (pasa con fotos bajadas de la web).
      expect(cups.sniffFileType(write("a.jpg", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))).toBe(".png");
      expect(cups.sniffFileType(write("b.jpg", [...Buffer.from("RIFF\0\0\0\0WEBP", "latin1")]))).toBe(".webp");
      expect(cups.sniffFileType(write("c.png", [0xff, 0xd8, 0xff, 0xe0, 0, 16]))).toBe(".jpg");
      expect(cups.sniffFileType(write("d.jpg", [...Buffer.from("\0\0\0\x18ftypheic", "latin1")]))).toBe(".heic");
      expect(cups.sniffFileType(write("e.bin", [1, 2, 3, 4]))).toBe(null);
      expect(cups.sniffFileType(path.join(dir, "no-existe.jpg"))).toBe(null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("manda siempre el papel explícito y completa el tamaño propio de Epson", () => {
    const epsonPpd = [
      "*DefaultPageSize: Letter",
      '*PageSize A4/A4: "<</PageSize[595.20 841.80]>>setpagedevice"',
      '*PageSize Letter/US Letter: "<</PageSize[612 792]>>setpagedevice"',
      '*PageSize EP4x6in/4 x 6 in: "<</PageSize[288 432]>>setpagedevice"',
      '*PaperDimension A4/A4: "595.20 841.80"',
      '*PaperDimension Letter/US Letter: "612.00 792.00"',
      '*PaperDimension EP4x6in/4 x 6 in: "288.00 432.00"',
      "*DefaultEPIJ_Size: 4",
      '*EPIJ_Size 1/A4: ""',
      '*EPIJ_Size 4/US Letter: ""',
      '*EPIJ_Size 74/4 x 6 in: ""'
    ].join("\n");

    // Papel elegido sin su par de Epson: se completa por el texto.
    expect(cups.completePaperOptions(epsonPpd, { PageSize: "A4" })).toEqual({ PageSize: "A4", EPIJ_Size: "1" });
    expect(cups.completePaperOptions(epsonPpd, { PageSize: "EP4x6in" })).toMatchObject({ EPIJ_Size: "74" });
    // Sin papel elegido vale el del driver, pero explícito y con su par.
    expect(cups.completePaperOptions(epsonPpd, {})).toEqual({ PageSize: "Letter", EPIJ_Size: "4" });
    // Lo que ya eligió el operador no se toca.
    expect(cups.completePaperOptions(epsonPpd, { PageSize: "A4", EPIJ_Size: "4", MediaType: "13" })).toEqual({
      PageSize: "A4",
      EPIJ_Size: "4",
      MediaType: "13"
    });

    // Driver sin tamaño propio (HP) y cola sin PPD.
    const hpPpd = ['*DefaultPageSize: A4', '*PaperDimension A4/A4: "595.29 841.89"'].join("\n");
    expect(cups.completePaperOptions(hpPpd, {})).toEqual({ PageSize: "A4" });
    expect(cups.completePaperOptions(null, { MediaType: "x" })).toEqual({ MediaType: "x" });
  });

  it("arma el cancelado forzado con el atributo que CUPS lee al cancelar un trabajo", () => {
    // cancel_job() de cupsd lee "purge-job"; "cancel -x" manda "purge-jobs" y no purga.
    expect(cups.PURGE_JOB_TEST).toContain("OPERATION Cancel-Job");
    expect(cups.PURGE_JOB_TEST).toMatch(/ATTR boolean purge-job true/);
    expect(cups.PURGE_JOB_TEST).not.toContain("purge-jobs");
    expect(cups.buildPurgeJobArgs("HP_DeskJet-2130-35", "ana", "/tmp/purge.test")).toEqual([
      "-q",
      "-d",
      "user=ana",
      "ipp://localhost/jobs/35",
      "/tmp/purge.test"
    ]);
  });
});
