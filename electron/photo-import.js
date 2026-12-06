"use strict";

// Importar fotos: lleva las fotos de una carpeta (la tarjeta o la carpeta que
// deja el fotografo) a la carpeta del evento SIN pisar nada. Las camaras
// reinician la numeracion (IMG_0001.JPG vuelve a aparecer en cada tanda), asi
// que un nombre repetido es lo normal:
//   - mismo nombre y mismo contenido  -> ya estaba importada, no se duplica;
//   - mismo nombre y otro contenido   -> se guarda como IMG_0001-2.JPG, -3, ...
// Los RAW (camaras en modo RAW + JPG) no se copian: la app no los usa. Al mover,
// el RAW se borra del origen cuando el JPG de la misma toma ya quedo en el evento.
// Node puro (sin Electron) para poder testearlo.

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");

const TEMP_PREFIX = ".lifiba-import-";
const TEMP_SUFFIX = ".part";
// Tras tantas fallas seguidas se corta: casi seguro se desconecto la tarjeta o
// la carpeta de destino dejo de estar disponible.
const MAX_CONSECUTIVE_FAILURES = 10;
const DISK_FULL_CODES = new Set(["ENOSPC", "EDQUOT"]);
const MAX_NAME_ATTEMPTS = 10_000;

function isInside(filePath, directoryPath) {
  const relativePath = path.relative(directoryPath, filePath);
  return (
    relativePath === "" ||
    (relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath))
  );
}

// "same": es la misma carpeta; "inside": el origen esta dentro del destino;
// "contains": el origen contiene al destino; null: no se tocan.
async function describeFolderOverlap(importDir, destDir, { fsp = fs.promises } = {}) {
  const [realImport, realDest] = await Promise.all([fsp.realpath(importDir), fsp.realpath(destDir)]);
  const comparableImport = realImport.toLowerCase();
  const comparableDest = realDest.toLowerCase();
  if (comparableImport === comparableDest) return "same";
  if (isInside(comparableImport, comparableDest)) return "inside";
  if (isInside(comparableDest, comparableImport)) return "contains";
  return null;
}

// Recorre la carpeta (con subcarpetas: las camaras guardan en DCIM/100CANON,
// 101CANON, ...) y devuelve las fotos ordenadas por ruta. Las carpetas ocultas
// se saltean: en una tarjeta, ".Trashes" tiene las fotos que se borraron.
//
// Un RAW queda "en pareja" si en su misma carpeta hay una foto con el mismo
// nombre (DSC_0006.NEF + DSC_0006.JPG): es la misma toma, la camara escribe los
// dos juntos. Esas parejas van en rawPairs. Un RAW sin JPG es la unica copia de
// esa foto: solo se cuenta (rawUnpaired) y nunca se toca.
async function scanImportFolder(importDir, { isImageName, isRawName = () => false, fsp = fs.promises } = {}) {
  const root = path.resolve(importDir);
  const queue = [root];
  const files = [];
  const rawPairs = [];
  let rawUnpaired = 0;
  let otherFiles = 0;
  let totalBytes = 0;

  while (queue.length > 0) {
    const currentDirectory = queue.shift();
    let entries = [];
    try {
      entries = await fsp.readdir(currentDirectory, { withFileTypes: true });
    } catch (error) {
      // La carpeta elegida tiene que poder leerse; una subcarpeta sin permiso se saltea.
      if (currentDirectory === root) throw error;
      continue;
    }

    const imagesByBaseName = new Map();
    const rawsHere = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isRawName(entry.name)) {
        rawsHere.push({ path: fullPath, name: entry.name });
        continue;
      }
      if (!isImageName(entry.name)) {
        otherFiles += 1;
        continue;
      }
      let size = 0;
      try {
        size = (await fsp.stat(fullPath)).size;
      } catch {
        continue;
      }
      files.push({ path: fullPath, name: entry.name, size });
      totalBytes += size;
      const baseName = baseNameKey(entry.name);
      if (!imagesByBaseName.has(baseName)) {
        imagesByBaseName.set(baseName, fullPath);
      }
    }

    for (const raw of rawsHere) {
      const imagePath = imagesByBaseName.get(baseNameKey(raw.name));
      if (imagePath) {
        rawPairs.push({ ...raw, imagePath });
      } else {
        rawUnpaired += 1;
      }
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, rawPairs, rawUnpaired, otherFiles, totalBytes };
}

function baseNameKey(fileName) {
  return fileName.slice(0, fileName.length - path.extname(fileName).length).toLowerCase();
}

// IMG_0001.JPG -> IMG_0001-2.JPG, IMG_0001-3.JPG, ...
function candidateName(originalName, attempt) {
  if (attempt <= 1) return originalName;
  const extension = path.extname(originalName);
  const base = originalName.slice(0, originalName.length - extension.length);
  return `${base}-${attempt}${extension}`;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha1");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function statOrNull(fsp, filePath) {
  try {
    return await fsp.stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function removeQuietly(fsp, filePath) {
  try {
    await fsp.unlink(filePath);
  } catch {
    // Mejor esfuerzo: un temporal huerfano se limpia en la proxima importacion.
  }
}

async function removeStaleTempFiles(destDir, fsp) {
  let names = [];
  try {
    names = await fsp.readdir(destDir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith(TEMP_PREFIX) && name.endsWith(TEMP_SUFFIX))
      .map((name) => removeQuietly(fsp, path.join(destDir, name)))
  );
}

function createPhotoImporter({ fsp = fs.promises } = {}) {
  let tempCounter = 0;
  // Mover dentro del mismo disco es un hard link + borrar el original: instantaneo
  // y nunca pisa (link falla si el destino existe). Si el origen esta en otro disco
  // (lo normal con una tarjeta) o el disco no tiene hard links, se copia.
  let linkMoveWorks = true;

  // Deja `tempPath` con el nombre final sin pisar: false si el nombre ya existe.
  async function publishWithoutOverwrite(tempPath, targetPath) {
    try {
      await fsp.link(tempPath, targetPath);
    } catch (error) {
      if (error.code === "EEXIST") return false;
      // Disco sin hard links (exFAT, FAT, algunas carpetas de red): comprobar y
      // renombrar. Un solo importador escribe a la vez, asi que nadie se cuela.
      if (await statOrNull(fsp, targetPath)) return false;
      await fsp.rename(tempPath, targetPath);
      return true;
    }
    await removeQuietly(fsp, tempPath);
    return true;
  }

  async function copyToTemp(file, destDir, { durable }) {
    tempCounter += 1;
    const tempPath = path.join(destDir, `${TEMP_PREFIX}${process.pid}-${tempCounter}${TEMP_SUFFIX}`);
    try {
      // La foto se copia con un nombre temporal oculto y recien completa toma su
      // nombre: la app nunca ve (ni indexa, ni imprime) una foto a medio copiar.
      await fsp.copyFile(file.path, tempPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      const [sourceStats, copiedStats] = await Promise.all([fsp.stat(file.path), fsp.stat(tempPath)]);
      if (copiedStats.size !== sourceStats.size) {
        throw new Error(`La copia quedó incompleta (${copiedStats.size} de ${sourceStats.size} bytes).`);
      }
      await fsp.utimes(tempPath, sourceStats.atime, sourceStats.mtime).catch(() => {});
      if (durable) {
        // Antes de borrar el original, que la copia este escrita en el disco.
        const handle = await fsp.open(tempPath, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      return tempPath;
    } catch (error) {
      await removeQuietly(fsp, tempPath);
      throw error;
    }
  }

  // Devuelve { status: "imported" | "duplicate", name, renamed, sourceRemoved }.
  async function importOne(file, destDir, mode) {
    const move = mode === "move";
    let sourceHash = null;
    let tempPath = null;

    const removeSource = async () => {
      if (!move) return true;
      try {
        await fsp.unlink(file.path);
        return true;
      } catch {
        // Tarjeta protegida contra escritura o archivo de solo lectura: la foto
        // ya esta a salvo en el destino, solo no se pudo sacar del origen.
        return false;
      }
    };

    try {
      for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
        const name = candidateName(file.name, attempt);
        const targetPath = path.join(destDir, name);
        const existing = await statOrNull(fsp, targetPath);

        if (existing) {
          if (existing.isFile() && existing.size === file.size) {
            sourceHash = sourceHash || (await hashFile(file.path));
            if ((await hashFile(targetPath)) === sourceHash) {
              return { status: "duplicate", name, renamed: false, sourceRemoved: await removeSource() };
            }
          }
          continue;
        }

        if (move && linkMoveWorks && !tempPath) {
          try {
            await fsp.link(file.path, targetPath);
            return { status: "imported", name, renamed: attempt > 1, sourceRemoved: await removeSource() };
          } catch (error) {
            if (error.code === "EEXIST") continue;
            linkMoveWorks = false;
          }
        }

        tempPath = tempPath || (await copyToTemp(file, destDir, { durable: move }));
        if (await publishWithoutOverwrite(tempPath, targetPath)) {
          tempPath = null;
          return { status: "imported", name, renamed: attempt > 1, sourceRemoved: await removeSource() };
        }
      }
      throw new Error("No se encontró un nombre libre para la foto.");
    } finally {
      if (tempPath) await removeQuietly(fsp, tempPath);
    }
  }

  // files y rawPairs: los de scanImportFolder. mode: "move" (cortar) o "copy".
  async function importPhotos({ files, rawPairs = [], destDir, mode = "move", onProgress, isCancelled } = {}) {
    if (mode !== "move" && mode !== "copy") {
      throw new Error(`Modo de importación desconocido: ${String(mode)}`);
    }
    const destination = path.resolve(destDir);
    const summary = {
      mode,
      total: files.length,
      imported: 0,
      renamed: 0,
      duplicates: 0,
      // Solo al mover: fotos ya copiadas cuyo original no se pudo borrar.
      sourceNotRemoved: 0,
      // Solo al mover: RAW borrados del origen porque su JPG ya esta en el evento.
      rawRemoved: 0,
      rawNotRemoved: 0,
      failed: [],
      cancelled: false,
      aborted: null
    };
    linkMoveWorks = true;
    await removeStaleTempFiles(destination, fsp);

    const rawsByImagePath = new Map();
    for (const raw of rawPairs) {
      const list = rawsByImagePath.get(raw.imagePath) || [];
      list.push(raw.path);
      rawsByImagePath.set(raw.imagePath, list);
    }
    // Se borra apenas su JPG quedo a salvo (importado, o ya estaba): si la
    // importacion se corta, no quedan RAW huerfanos de fotos ya movidas.
    const removeRawsOf = async (file) => {
      if (mode !== "move") return;
      for (const rawPath of rawsByImagePath.get(file.path) || []) {
        try {
          await fsp.unlink(rawPath);
          summary.rawRemoved += 1;
        } catch {
          summary.rawNotRemoved += 1;
        }
      }
    };

    let consecutiveFailures = 0;
    for (let index = 0; index < files.length; index += 1) {
      if (isCancelled?.()) {
        summary.cancelled = true;
        break;
      }
      const file = files[index];
      try {
        const result = await importOne(file, destination, mode);
        if (result.status === "duplicate") {
          summary.duplicates += 1;
        } else {
          summary.imported += 1;
          if (result.renamed) summary.renamed += 1;
        }
        if (!result.sourceRemoved) summary.sourceNotRemoved += 1;
        await removeRawsOf(file);
        consecutiveFailures = 0;
      } catch (error) {
        summary.failed.push({ name: file.name, path: file.path, message: String(error?.message || error) });
        consecutiveFailures += 1;
        if (DISK_FULL_CODES.has(error?.code)) {
          summary.aborted = "disk-full";
          break;
        }
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          summary.aborted = "too-many-failures";
          break;
        }
      }
      onProgress?.({ done: index + 1, total: files.length, name: file.name });
    }

    return summary;
  }

  return { importPhotos };
}

module.exports = {
  createPhotoImporter,
  scanImportFolder,
  describeFolderOverlap,
  candidateName
};
