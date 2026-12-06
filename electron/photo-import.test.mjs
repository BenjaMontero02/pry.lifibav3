import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { createPhotoImporter, scanImportFolder, describeFolderOverlap, candidateName } = require("./photo-import.js");

const isImageName = (name) => !name.startsWith("._") && /\.(jpe?g|png)$/i.test(name);
const isRawName = (name) => /\.nef$/i.test(name);

let root;
let card;
let event;

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function listed(dir) {
  return fs.readdirSync(dir).sort();
}

async function runImport({ mode = "move", fsp, isCancelled, onProgress } = {}) {
  const { files, rawPairs } = await scanImportFolder(card, { isImageName, isRawName });
  const importer = createPhotoImporter(fsp ? { fsp } : {});
  return importer.importPhotos({ files, rawPairs, destDir: event, mode, isCancelled, onProgress });
}

// fs.promises con link() roto: el camino de copia (tarjeta en otro disco, o
// disco sin hard links).
function fspWithoutLinks(code) {
  return {
    ...fs.promises,
    link: async () => {
      throw Object.assign(new Error(code), { code });
    }
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "photo-import-"));
  card = path.join(root, "tarjeta");
  event = path.join(root, "evento");
  fs.mkdirSync(card);
  fs.mkdirSync(event);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("candidateName", () => {
  it("agrega el sufijo antes de la extension", () => {
    expect(candidateName("IMG_0001.JPG", 1)).toBe("IMG_0001.JPG");
    expect(candidateName("IMG_0001.JPG", 2)).toBe("IMG_0001-2.JPG");
    expect(candidateName("foto.final.jpeg", 3)).toBe("foto.final-3.jpeg");
    expect(candidateName("sin_extension", 2)).toBe("sin_extension-2");
  });
});

describe("scanImportFolder", () => {
  it("recorre subcarpetas y saltea ocultos y archivos que no son fotos", async () => {
    write(path.join(card, "DCIM/100CANON/IMG_0002.JPG"), "b");
    write(path.join(card, "DCIM/100CANON/IMG_0001.JPG"), "aa");
    write(path.join(card, "DCIM/101CANON/IMG_0001.JPG"), "c");
    write(path.join(card, "DCIM/100CANON/IMG_0001.CR2"), "raw");
    write(path.join(card, "DCIM/100CANON/._IMG_0001.JPG"), "appledouble");
    write(path.join(card, ".Trashes/501/BORRADA.JPG"), "x");

    const result = await scanImportFolder(card, { isImageName });

    expect(result.files.map((file) => path.relative(card, file.path))).toEqual([
      path.join("DCIM", "100CANON", "IMG_0001.JPG"),
      path.join("DCIM", "100CANON", "IMG_0002.JPG"),
      path.join("DCIM", "101CANON", "IMG_0001.JPG")
    ]);
    expect(result.otherFiles).toBe(1);
    expect(result.totalBytes).toBe(4);
  });
});

describe("scanImportFolder: RAW", () => {
  it("empareja cada RAW con el JPG de su misma carpeta y cuenta los que no tienen", async () => {
    write(path.join(card, "100NIKON/DSC_0001.JPG"), "a");
    write(path.join(card, "100NIKON/DSC_0001.NEF"), "raw a");
    write(path.join(card, "100NIKON/dsc_0002.jpg"), "b");
    write(path.join(card, "100NIKON/DSC_0002.NEF"), "raw b");
    write(path.join(card, "100NIKON/DSC_0003.NEF"), "raw sin jpg");
    // Mismo numero en otra carpeta: es otra toma, no es su pareja.
    write(path.join(card, "101NIKON/DSC_0003.JPG"), "c");

    const result = await scanImportFolder(card, { isImageName, isRawName });

    expect(result.files).toHaveLength(3);
    expect(result.rawPairs.map((raw) => [raw.name, path.basename(raw.imagePath)])).toEqual([
      ["DSC_0001.NEF", "DSC_0001.JPG"],
      ["DSC_0002.NEF", "dsc_0002.jpg"]
    ]);
    expect(result.rawUnpaired).toBe(1);
    expect(result.otherFiles).toBe(0);
  });
});

describe("importPhotos: RAW + JPG", () => {
  it("al mover no copia los RAW y los borra del origen junto con su JPG", async () => {
    write(path.join(card, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0001.NEF"), "raw a");
    write(path.join(card, "DSC_0002.JPG"), "b");
    write(path.join(card, "DSC_0002.NEF"), "raw b");

    const summary = await runImport();

    expect(summary).toMatchObject({ imported: 2, rawRemoved: 2, rawNotRemoved: 0 });
    expect(listed(event)).toEqual(["DSC_0001.JPG", "DSC_0002.JPG"]);
    expect(listed(card)).toEqual([]);
  });

  it("nunca borra un RAW que no tiene JPG", async () => {
    write(path.join(card, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0009.NEF"), "unica copia de la foto");

    const summary = await runImport();

    expect(summary).toMatchObject({ imported: 1, rawRemoved: 0 });
    expect(listed(card)).toEqual(["DSC_0009.NEF"]);
    expect(read(path.join(card, "DSC_0009.NEF"))).toBe("unica copia de la foto");
  });

  it("borra el RAW tambien cuando el JPG ya estaba importado", async () => {
    write(path.join(event, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0001.NEF"), "raw a");

    const summary = await runImport();

    expect(summary).toMatchObject({ imported: 0, duplicates: 1, rawRemoved: 1 });
    expect(listed(card)).toEqual([]);
  });

  it("al copiar deja los RAW en el origen", async () => {
    write(path.join(card, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0001.NEF"), "raw a");

    const summary = await runImport({ mode: "copy" });

    expect(summary).toMatchObject({ imported: 1, rawRemoved: 0 });
    expect(listed(event)).toEqual(["DSC_0001.JPG"]);
    expect(listed(card)).toEqual(["DSC_0001.JPG", "DSC_0001.NEF"]);
  });

  it("conserva el RAW de una foto que no se pudo importar o que no se llego a importar", async () => {
    write(path.join(card, "DSC_0001.JPG"), "a");
    write(path.join(card, "DSC_0001.NEF"), "raw a");
    write(path.join(card, "DSC_0002.JPG"), "b");
    write(path.join(card, "DSC_0002.NEF"), "raw b");
    write(path.join(card, "DSC_0003.JPG"), "c");
    write(path.join(card, "DSC_0003.NEF"), "raw c");
    const base = fspWithoutLinks("EXDEV");
    let cancelled = false;

    const summary = await runImport({
      fsp: {
        ...base,
        copyFile: async (source, ...rest) => {
          if (source.endsWith("DSC_0001.JPG")) {
            throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
          }
          return base.copyFile(source, ...rest);
        }
      },
      isCancelled: () => cancelled,
      onProgress: ({ done }) => {
        if (done === 2) cancelled = true;
      }
    });

    expect(summary).toMatchObject({ imported: 1, rawRemoved: 1, cancelled: true });
    expect(summary.failed).toHaveLength(1);
    expect(listed(event)).toEqual(["DSC_0002.JPG"]);
    expect(listed(card)).toEqual(["DSC_0001.JPG", "DSC_0001.NEF", "DSC_0003.JPG", "DSC_0003.NEF"]);
  });
});

describe("describeFolderOverlap", () => {
  it("detecta la misma carpeta, una dentro de otra y carpetas separadas", async () => {
    const inner = path.join(event, "tanda2");
    fs.mkdirSync(inner);
    expect(await describeFolderOverlap(event, event)).toBe("same");
    expect(await describeFolderOverlap(inner, event)).toBe("inside");
    expect(await describeFolderOverlap(root, event)).toBe("contains");
    expect(await describeFolderOverlap(card, event)).toBeNull();
  });
});

describe.each([
  ["mismo disco (hard link)", undefined],
  ["otro disco (copia)", () => fspWithoutLinks("EXDEV")],
  ["disco sin hard links", () => fspWithoutLinks("EPERM")]
])("importPhotos: %s", (_label, makeFsp) => {
  const fsp = () => (makeFsp ? makeFsp() : undefined);

  it("mueve las fotos y vacia el origen", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");
    write(path.join(card, "IMG_0002.JPG"), "dos");

    const summary = await runImport({ fsp: fsp() });

    expect(summary).toMatchObject({ total: 2, imported: 2, renamed: 0, duplicates: 0, failed: [] });
    expect(listed(event)).toEqual(["IMG_0001.JPG", "IMG_0002.JPG"]);
    expect(read(path.join(event, "IMG_0001.JPG"))).toBe("uno");
    expect(listed(card)).toEqual([]);
  });

  it("no pisa una foto con el mismo nombre: la nueva se guarda con sufijo", async () => {
    write(path.join(event, "IMG_0001.JPG"), "tanda 1");
    write(path.join(card, "IMG_0001.JPG"), "tanda 2");

    const second = await runImport({ fsp: fsp() });
    expect(second).toMatchObject({ imported: 1, renamed: 1, duplicates: 0 });

    // La camara vuelve a arrancar en 0001 por tercera vez.
    write(path.join(card, "IMG_0001.JPG"), "tanda 3");
    const third = await runImport({ fsp: fsp() });
    expect(third).toMatchObject({ imported: 1, renamed: 1 });

    expect(listed(event)).toEqual(["IMG_0001-2.JPG", "IMG_0001-3.JPG", "IMG_0001.JPG"]);
    expect(read(path.join(event, "IMG_0001.JPG"))).toBe("tanda 1");
    expect(read(path.join(event, "IMG_0001-2.JPG"))).toBe("tanda 2");
    expect(read(path.join(event, "IMG_0001-3.JPG"))).toBe("tanda 3");
    expect(listed(card)).toEqual([]);
  });

  it("conserva las dos fotos cuando el nombre se repite entre subcarpetas del origen", async () => {
    write(path.join(card, "100CANON/IMG_0001.JPG"), "carpeta 100");
    write(path.join(card, "101CANON/IMG_0001.JPG"), "carpeta 101");

    const summary = await runImport({ fsp: fsp() });

    expect(summary).toMatchObject({ imported: 2, renamed: 1 });
    expect(read(path.join(event, "IMG_0001.JPG"))).toBe("carpeta 100");
    expect(read(path.join(event, "IMG_0001-2.JPG"))).toBe("carpeta 101");
  });

  it("no duplica una foto identica que ya estaba, tampoco si quedo renombrada", async () => {
    write(path.join(event, "IMG_0001.JPG"), "otra foto");
    write(path.join(event, "IMG_0001-2.JPG"), "misma foto");
    write(path.join(card, "IMG_0001.JPG"), "misma foto");

    const summary = await runImport({ fsp: fsp() });

    expect(summary).toMatchObject({ imported: 0, duplicates: 1, renamed: 0 });
    expect(listed(event)).toEqual(["IMG_0001-2.JPG", "IMG_0001.JPG"]);
    // Al mover, el original repetido tambien sale del origen.
    expect(listed(card)).toEqual([]);
  });

  it("al copiar deja el origen intacto y una segunda pasada no duplica", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");

    const first = await runImport({ mode: "copy", fsp: fsp() });
    const second = await runImport({ mode: "copy", fsp: fsp() });

    expect(first).toMatchObject({ imported: 1, duplicates: 0 });
    expect(second).toMatchObject({ imported: 0, duplicates: 1 });
    expect(listed(event)).toEqual(["IMG_0001.JPG"]);
    expect(listed(card)).toEqual(["IMG_0001.JPG"]);
  });

  it("no deja temporales en la carpeta del evento", async () => {
    write(path.join(event, ".lifiba-import-999-1.part"), "resto de una importacion cortada");
    write(path.join(card, "IMG_0001.JPG"), "uno");

    await runImport({ fsp: fsp() });

    expect(listed(event)).toEqual(["IMG_0001.JPG"]);
  });
});

describe("importPhotos: cortes y fallas", () => {
  it("al cancelar deja en el origen lo que no llego a importar", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");
    write(path.join(card, "IMG_0002.JPG"), "dos");
    write(path.join(card, "IMG_0003.JPG"), "tres");
    let cancelled = false;

    const summary = await runImport({
      isCancelled: () => cancelled,
      onProgress: ({ done }) => {
        if (done === 1) cancelled = true;
      }
    });

    expect(summary).toMatchObject({ imported: 1, cancelled: true });
    expect(listed(event)).toEqual(["IMG_0001.JPG"]);
    expect(listed(card)).toEqual(["IMG_0002.JPG", "IMG_0003.JPG"]);
  });

  it("si la copia falla no borra el original ni deja restos", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");
    write(path.join(card, "IMG_0002.JPG"), "dos");
    const base = fspWithoutLinks("EXDEV");
    const fsp = {
      ...base,
      copyFile: async (source, ...rest) => {
        if (source.endsWith("IMG_0001.JPG")) {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return base.copyFile(source, ...rest);
      }
    };

    const summary = await runImport({ fsp });

    expect(summary.imported).toBe(1);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]).toMatchObject({ name: "IMG_0001.JPG" });
    expect(listed(event)).toEqual(["IMG_0002.JPG"]);
    expect(listed(card)).toEqual(["IMG_0001.JPG"]);
  });

  it("corta la importacion si el disco se llena", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");
    write(path.join(card, "IMG_0002.JPG"), "dos");
    const fsp = {
      ...fspWithoutLinks("EXDEV"),
      copyFile: async () => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
    };

    const summary = await runImport({ fsp });

    expect(summary).toMatchObject({ imported: 0, aborted: "disk-full" });
    expect(summary.failed).toHaveLength(1);
    expect(listed(card)).toEqual(["IMG_0001.JPG", "IMG_0002.JPG"]);
  });

  it("si no puede borrar el original lo informa y la foto queda importada", async () => {
    write(path.join(card, "IMG_0001.JPG"), "uno");
    const fsp = {
      ...fs.promises,
      unlink: async (target) => {
        if (target.startsWith(card)) {
          throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
        }
        return fs.promises.unlink(target);
      }
    };

    const summary = await runImport({ fsp });

    expect(summary).toMatchObject({ imported: 1, sourceNotRemoved: 1, failed: [] });
    expect(read(path.join(event, "IMG_0001.JPG"))).toBe("uno");
  });
});
