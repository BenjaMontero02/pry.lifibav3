import { useCallback, useEffect, useRef, useState } from "react";
import { formatCount } from "../../../shared/formatters";

// Electron antepone "Error invoking remote method '...': Error: " a lo que tira main.
function cleanIpcErrorMessage(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

function countPhotos(count) {
  return `${formatCount(count)} ${count === 1 ? "foto" : "fotos"}`;
}

// Arma el resumen que se muestra al terminar: una linea principal y los detalles.
export function describeImportResult(result) {
  if (result.empty) {
    const lines = ["No se encontraron fotos en la carpeta elegida."];
    if (result.rawUnpaired > 0) {
      lines.push(
        `Tiene ${formatCount(result.rawUnpaired)} ${result.rawUnpaired === 1 ? "archivo RAW (.NEF)" : "archivos RAW (.NEF)"} sin JPG, que la app no puede usar: no se ${result.rawUnpaired === 1 ? "tocó" : "tocaron"}.`
      );
    }
    if (result.otherFiles > 0) {
      lines.push(
        `Tiene ${formatCount(result.otherFiles)} archivos de otro tipo (RAW, videos…) que la app no usa.`
      );
    }
    return { type: "idle", lines };
  }

  const moved = result.mode === "move";
  const imported = Number(result.imported || 0);
  const renamed = Number(result.renamed || 0);
  const duplicates = Number(result.duplicates || 0);
  const failedCount = Number(result.failedCount || 0);
  const sourceNotRemoved = Number(result.sourceNotRemoved || 0);
  const rawRemoved = Number(result.rawRemoved || 0);
  const rawNotRemoved = Number(result.rawNotRemoved || 0);
  const rawUnpaired = Number(result.rawUnpaired || 0);
  // RAW con JPG que siguen en el origen: al copiar no se borra nada, y al mover
  // quedan los de las fotos que no se llegaron a importar.
  const rawLeft = Math.max(0, Number(result.rawPaired || 0) - rawRemoved - rawNotRemoved);
  const countRaw = (count) => `${formatCount(count)} ${count === 1 ? "archivo RAW (.NEF)" : "archivos RAW (.NEF)"}`;
  const lines = [];

  if (imported > 0) {
    const verb = moved ? (imported === 1 ? "movió" : "movieron") : imported === 1 ? "copió" : "copiaron";
    lines.push(
      `Se ${verb} ${countPhotos(imported)} a la carpeta del evento. Indexá las pendientes para que aparezcan en las búsquedas.`
    );
  } else if (duplicates > 0) {
    lines.push("No había fotos nuevas para importar.");
  } else {
    lines.push("No se importó ninguna foto.");
  }

  if (renamed > 0) {
    lines.push(
      `${countPhotos(renamed)} con un nombre que ya existía: ${renamed === 1 ? "se guardó" : "se guardaron"} con otro nombre (por ejemplo IMG_0001-2.JPG), sin pisar nada.`
    );
  }
  if (duplicates > 0) {
    lines.push(
      `${countPhotos(duplicates)} ya ${duplicates === 1 ? "estaba importada" : "estaban importadas"} (mismo nombre y mismo contenido): no se ${duplicates === 1 ? "duplicó" : "duplicaron"}.`
    );
  }
  if (sourceNotRemoved > 0) {
    lines.push(
      `${countPhotos(sourceNotRemoved)} no se ${sourceNotRemoved === 1 ? "pudo" : "pudieron"} borrar de la carpeta de origen (¿tarjeta protegida contra escritura?). En el evento ${sourceNotRemoved === 1 ? "quedó" : "quedaron"} bien.`
    );
  }
  if (rawRemoved > 0) {
    lines.push(
      `Se ${rawRemoved === 1 ? "borró" : "borraron"} ${countRaw(rawRemoved)} de la carpeta de origen: su JPG ya está en el evento.`
    );
  }
  if (rawNotRemoved > 0) {
    lines.push(`${countRaw(rawNotRemoved)} no se ${rawNotRemoved === 1 ? "pudo" : "pudieron"} borrar de la carpeta de origen.`);
  }
  if (rawLeft > 0) {
    lines.push(
      moved
        ? `${countRaw(rawLeft)} de fotos que no se importaron ${rawLeft === 1 ? "quedó" : "quedaron"} en la carpeta de origen.`
        : `${countRaw(rawLeft)} ${rawLeft === 1 ? "quedó" : "quedaron"} en la carpeta de origen (al copiar no se borra nada).`
    );
  }
  if (rawUnpaired > 0) {
    lines.push(
      `${countRaw(rawUnpaired)} sin JPG ${rawUnpaired === 1 ? "quedó" : "quedaron"} en la carpeta de origen: la app no ${rawUnpaired === 1 ? "lo" : "los"} puede usar.`
    );
  }
  if (result.cancelled) {
    lines.push("Importación cancelada: lo que faltaba quedó en la carpeta de origen.");
  }
  if (result.aborted === "disk-full") {
    lines.push("Se cortó porque no queda espacio en el disco. Lo que faltaba quedó en la carpeta de origen.");
  } else if (result.aborted === "too-many-failures") {
    lines.push(
      "Se cortó tras varias fallas seguidas (¿se desconectó la tarjeta?). Lo que faltaba quedó en la carpeta de origen."
    );
  }
  if (failedCount > 0) {
    const sample = (result.failed || [])[0];
    lines.push(
      `${countPhotos(failedCount)} no se ${failedCount === 1 ? "pudo" : "pudieron"} importar y ${failedCount === 1 ? "quedó" : "quedaron"} en el origen${sample ? `. ${sample.name}: ${sample.message}` : "."}`
    );
  }
  if (result.otherFiles > 0) {
    lines.push(
      `${formatCount(result.otherFiles)} ${result.otherFiles === 1 ? "archivo de otro tipo (RAW, video…) quedó" : "archivos de otro tipo (RAW, videos…) quedaron"} en la carpeta de origen.`
    );
  }

  const type = failedCount > 0 || result.aborted ? "error" : result.cancelled ? "idle" : "success";
  return { type, lines };
}

export default function usePhotoImport({ desktopApi, onImported }) {
  const [importing, setImporting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const importingRef = useRef(false);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  useEffect(() => {
    const unsubscribe = desktopApi.on("photos:import-progress", (event) => {
      if (importingRef.current) {
        setProgress(event || null);
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [desktopApi]);

  const handleImport = useCallback(async () => {
    if (importingRef.current) {
      return;
    }
    importingRef.current = true;
    setImporting(true);
    setCancelling(false);
    setProgress(null);
    setOutcome(null);

    try {
      const result = await desktopApi.invoke("photos:import-from-folder");
      if (!result?.canceled) {
        setOutcome(describeImportResult(result));
        if (!result.empty) {
          onImportedRef.current?.();
        }
      }
    } catch (error) {
      setOutcome({
        type: "error",
        lines: [cleanIpcErrorMessage(error)]
      });
    } finally {
      importingRef.current = false;
      setImporting(false);
      setCancelling(false);
      setProgress(null);
    }
  }, [desktopApi]);

  const handleCancel = useCallback(async () => {
    setCancelling(true);
    try {
      await desktopApi.invoke("photos:cancel-import");
    } catch {
      setCancelling(false);
    }
  }, [desktopApi]);

  const dismissOutcome = useCallback(() => setOutcome(null), []);

  return { importing, cancelling, progress, outcome, handleImport, handleCancel, dismissOutcome };
}
