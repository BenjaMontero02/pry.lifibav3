import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function sameConfigs(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const TEST_FOLLOW_LIMIT_MS = 3 * 60_000;
const PRINTER_STATE_REFRESH_MS = 5_000;

// Traduce el estado de CUPS de la prueba a algo que el operador pueda resolver.
function describeTestJob(info, jobId, fileName, elapsedMs) {
  const printer = info?.printer || null;
  const printerNote = printer?.message ? ` La impresora informa: ${printer.message}.` : "";
  const jobNote = info?.message ? ` (${info.message})` : "";
  const genericDriverDetail = printer?.genericDriver
    ? `La impresora está instalada en macOS con un driver genérico (${printer.model}). Si no entiende ese formato, descarta los datos sin avisar: macOS lo da por impreso y no sale nada. Instalá el driver del fabricante o volvé a agregar la impresora en Ajustes del Sistema > Impresoras y escáneres eligiendo su modelo (o AirPrint, si lo ofrece).`
    : "";
  const base = { sending: false, final: true, detail: "" };

  switch (info?.state) {
    case "completed":
      if (printer?.genericDriver) {
        return {
          ...base,
          type: "error",
          message: `macOS dio por terminada la prueba (${jobId}), pero probablemente no salió nada.`,
          detail: genericDriverDetail
        };
      }
      return {
        ...base,
        type: "success",
        message: `macOS mandó completa la prueba (${fileName}) a la impresora.`,
        detail:
          "Si no salió la hoja, el problema está en la impresora: papel, tinta, bandeja o que esté encendida. Algunas impresoras por USB no informan esos errores a macOS."
      };
    case "aborted":
      return {
        ...base,
        type: "error",
        message: `macOS no pudo imprimir la prueba${jobNote}.${printerNote}`,
        detail: genericDriverDetail
      };
    case "canceled":
      return { ...base, type: "error", message: `La prueba se canceló${jobNote}.` };
    case "processing-stopped":
      return {
        ...base,
        final: false,
        sending: true,
        type: "error",
        message: `La impresora frenó la prueba${jobNote}.${printerNote || " Revisá papel, tinta y la bandeja."}`
      };
    default: {
      if (elapsedMs > TEST_FOLLOW_LIMIT_MS) {
        return {
          ...base,
          type: "error",
          message: `La prueba sigue sin imprimirse después de 3 minutos (estado: ${info?.state || "desconocido"}).${printerNote}`,
          detail: "Revisá que la impresora esté encendida y conectada, y mirá su cola en Ajustes del Sistema > Impresoras y escáneres."
        };
      }
      const label =
        info?.state === "processing"
          ? "Imprimiendo la prueba..."
          : info?.state === "pending-held"
            ? "La prueba está retenida en la cola de macOS."
            : "La prueba está en la cola de macOS, esperando a la impresora...";
      return {
        ...base,
        final: false,
        sending: true,
        type: printer?.blocked ? "error" : "idle",
        message: `${label}${jobNote}${printerNote}`
      };
    }
  }
}

// Configuracion de impresoras de Ajustes: cuales usa la cola y con que opciones
// de driver (papel, calidad, bandeja...). Lo que se guarda aca es lo que usa
// cada impresora al imprimir, sin dialogo.
// Opciones que el driver de Epson repite con otro nombre (PageSize y
// EPIJ_Size, MediaType y EPIJ_Medi): al cambiar una se cambia la otra al valor
// con el mismo texto, o el driver imprime con la que quedó vieja.
const PAIRED_OPTIONS = [
  ["PageSize", "EPIJ_Size"],
  ["MediaType", "EPIJ_Medi"]
];

function syncPairedOptions(options, catalogOptions, key, value) {
  const pair = PAIRED_OPTIONS.find((keys) => keys.includes(key));
  if (!pair) return options;
  const otherKey = pair[0] === key ? pair[1] : pair[0];
  const source = catalogOptions.find((option) => option.key === key);
  const target = catalogOptions.find((option) => option.key === otherKey);
  if (!source || !target) return options;
  const next = { ...options };
  if (!value) {
    delete next[otherKey];
    return next;
  }
  const label = source.choices.find((choice) => choice.value === value)?.label;
  const match =
    target.choices.find((choice) => choice.value === value) ||
    (label ? target.choices.find((choice) => choice.label === label) : null);
  if (match) next[otherKey] = match.value;
  return next;
}

export default function usePrinterSettings(desktopApi, activeView) {
  const [systemPrinters, setSystemPrinters] = useState([]);
  const [savedConfigs, setSavedConfigs] = useState([]);
  const [draftConfigs, setDraftConfigs] = useState([]);
  // name -> { loading, error, options: [{ key, label, defaultValue, choices }] }
  const [optionCatalogs, setOptionCatalogs] = useState({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState({ type: "idle", message: "" });
  // name -> { sending, type, message }: resultado de la ultima prueba de cada impresora.
  const [testResults, setTestResults] = useState({});
  // Copias en ref para las callbacks: decidir si el borrador tiene cambios sin
  // recrear loadPrinters, y no pedir dos veces las opciones de una impresora.
  const savedConfigsRef = useRef([]);
  const requestedOptionsRef = useRef(new Set());
  // Impresoras recién activadas sin ajustes: reciben los recomendados cuando
  // llegan sus opciones.
  const pendingRecommendedRef = useRef(new Set());

  const loadPrinters = useCallback(async () => {
    setLoading(true);
    try {
      const result = await desktopApi.invoke("print:list-printers");
      const configs = Array.isArray(result?.configs) ? result.configs : [];
      setSystemPrinters(Array.isArray(result?.printers) ? result.printers : []);
      const previousSaved = savedConfigsRef.current;
      savedConfigsRef.current = configs;
      setSavedConfigs(configs);
      // Un borrador con cambios sin guardar no se pisa al volver a Ajustes.
      setDraftConfigs((current) => (sameConfigs(current, previousSaved) ? configs : current));
      setStatus((current) => (current.type === "error" ? { type: "idle", message: "" } : current));
    } catch (error) {
      setStatus({ type: "error", message: `No se pudieron listar las impresoras: ${String(error.message || error)}` });
    } finally {
      setLoading(false);
    }
  }, [desktopApi]);

  // El estado (libre, pausada, sin papel) cambia mientras Ajustes está abierto:
  // se vuelve a pedir cada pocos segundos para no mostrar un error que ya pasó.
  const refreshPrinterStates = useCallback(async () => {
    try {
      const result = await desktopApi.invoke("print:list-printers");
      const next = Array.isArray(result?.printers) ? result.printers : [];
      setSystemPrinters((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    } catch {
      // Se reintenta en la próxima vuelta; el error lo muestra loadPrinters.
    }
  }, [desktopApi]);

  useEffect(() => {
    if (activeView !== "settings") return undefined;
    loadPrinters();
    const timer = setInterval(refreshPrinterStates, PRINTER_STATE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [activeView, loadPrinters, refreshPrinterStates]);

  const loadOptions = useCallback(
    async (name, { force = false } = {}) => {
      if (!force && requestedOptionsRef.current.has(name)) return;
      requestedOptionsRef.current.add(name);
      setOptionCatalogs((current) => ({
        ...current,
        [name]: { loading: true, error: "", options: current[name]?.options || [] }
      }));
      try {
        const result = await desktopApi.invoke("print:get-printer-options", { name });
        setOptionCatalogs((current) => ({
          ...current,
          [name]: {
            loading: false,
            error: "",
            options: Array.isArray(result?.options) ? result.options : [],
            commands: Array.isArray(result?.commands) ? result.commands : [],
            recommended: result?.recommended || null
          }
        }));
      } catch (error) {
        // Se puede volver a pedir (por ejemplo, despues de prender la impresora).
        requestedOptionsRef.current.delete(name);
        setOptionCatalogs((current) => ({
          ...current,
          [name]: { loading: false, error: String(error.message || error), options: [] }
        }));
      }
    },
    [desktopApi]
  );

  // Lista que ve el operador: todas las impresoras del sistema mas las
  // configuradas que hoy no aparecen (apagadas o desconectadas).
  const printers = useMemo(() => {
    const rows = systemPrinters.map((printer) => {
      const config = draftConfigs.find((item) => item.name === printer.name) || null;
      return { ...printer, present: true, config };
    });
    for (const config of draftConfigs) {
      if (!systemPrinters.some((printer) => printer.name === config.name)) {
        rows.push({
          name: config.name,
          displayName: config.displayName || config.name,
          state: "missing",
          message: "",
          accepting: false,
          present: false,
          config
        });
      }
    }
    return rows;
  }, [draftConfigs, systemPrinters]);

  const updateConfig = useCallback((printer, changes) => {
    setDraftConfigs((current) => {
      const existing = current.find((item) => item.name === printer.name);
      const base = existing || {
        name: printer.name,
        displayName: printer.displayName || printer.name,
        enabled: false,
        scaling: "fit",
        margins: "even",
        offsetX: 0,
        offsetY: 0,
        options: {}
      };
      const next = { ...base, ...changes };
      return existing ? current.map((item) => (item.name === printer.name ? next : item)) : [...current, next];
    });
    setStatus({ type: "idle", message: "" });
  }, []);

  const setEnabled = useCallback(
    (printer, enabled) => {
      if (enabled && Object.keys(printer.config?.options || {}).length === 0) {
        pendingRecommendedRef.current.add(printer.name);
      }
      updateConfig(printer, { enabled });
      if (enabled && printer.present !== false) {
        loadOptions(printer.name);
      }
    },
    [loadOptions, updateConfig]
  );

  const setScaling = useCallback((printer, scaling) => updateConfig(printer, { scaling }), [updateConfig]);
  const setMargins = useCallback((printer, margins) => updateConfig(printer, { margins }), [updateConfig]);
  // Corrección de centrado en mm: axis es "offsetX" (derecha) u "offsetY" (abajo).
  const setOffset = useCallback(
    (printer, axis, value) => {
      const number = Number(value);
      updateConfig(printer, { [axis]: Number.isFinite(number) ? Math.max(-15, Math.min(15, number)) : 0 });
    },
    [updateConfig]
  );

  const setOption = useCallback(
    (printer, key, value) => {
      let options = { ...(printer.config?.options || {}) };
      if (value) {
        options[key] = value;
      } else {
        delete options[key];
      }
      options = syncPairedOptions(options, optionCatalogs[printer.name]?.options || [], key, value);
      updateConfig(printer, { options });
    },
    [optionCatalogs, updateConfig]
  );

  // Ajustes recomendados (papel fotográfico A4, la mejor calidad que no hace
  // esperar de más): con el botón de cada impresora, y solos la primera vez
  // que se activa una impresora sin ajustes.
  const applyRecommended = useCallback(
    (printer) => {
      const recommended = optionCatalogs[printer.name]?.recommended;
      if (!recommended) return;
      updateConfig(printer, {
        options: { ...recommended.options },
        scaling: recommended.scaling,
        margins: recommended.margins
      });
    },
    [optionCatalogs, updateConfig]
  );

  useEffect(() => {
    for (const name of [...pendingRecommendedRef.current]) {
      const catalog = optionCatalogs[name];
      if (!catalog || catalog.loading) continue;
      pendingRecommendedRef.current.delete(name);
      const config = draftConfigs.find((item) => item.name === name);
      if (catalog.recommended && config?.enabled && Object.keys(config.options || {}).length === 0) {
        updateConfig({ name, displayName: config.displayName }, {
          options: { ...catalog.recommended.options },
          scaling: catalog.recommended.scaling,
          margins: catalog.recommended.margins
        });
      }
    }
  }, [draftConfigs, optionCatalogs, updateConfig]);

  // Test de inyectores y limpieza de cabezales.
  const [commandResults, setCommandResults] = useState({});
  const runPrinterCommand = useCallback(
    async (printer, command) => {
      const sendingText = command === "Clean" ? "Limpiando cabezales..." : "Imprimiendo el test de inyectores...";
      setCommandResults((current) => ({ ...current, [printer.name]: { sending: true, type: "idle", message: sendingText } }));
      try {
        await desktopApi.invoke("print:printer-command", { name: printer.name, command });
        setCommandResults((current) => ({
          ...current,
          [printer.name]: {
            sending: false,
            type: "success",
            message:
              command === "Clean"
                ? "Limpieza enviada: tarda un par de minutos. Después imprimí el test de inyectores."
                : "Test enviado. Si faltan líneas en algún color, limpiá los cabezales y repetí el test."
          }
        }));
      } catch (error) {
        setCommandResults((current) => ({
          ...current,
          [printer.name]: { sending: false, type: "error", message: `No se pudo enviar: ${String(error.message || error)}` }
        }));
      }
    },
    [desktopApi]
  );

  const removePrinter = useCallback((name) => {
    setDraftConfigs((current) => current.filter((item) => item.name !== name));
    setStatus({ type: "idle", message: "" });
  }, []);

  // Deja de seguir las pruebas en curso si se sale de la vista.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setTestResult = useCallback((name, result) => {
    if (mountedRef.current) {
      setTestResults((current) => ({ ...current, [name]: result }));
    }
  }, []);

  // Despues de mandar la prueba se sigue el trabajo en CUPS hasta que termina,
  // para decir que paso en vez de solo "enviada".
  const followTestJob = useCallback(
    async (printerName, jobId, fileName) => {
      const startedAt = Date.now();
      while (mountedRef.current) {
        let info;
        try {
          info = await desktopApi.invoke("print:get-job-state", { jobId });
        } catch (error) {
          setTestResult(printerName, {
            sending: false,
            type: "error",
            message: `Se envió ${fileName} (trabajo ${jobId}), pero no se pudo seguir su estado: ${String(error.message || error)}`
          });
          return;
        }
        const result = describeTestJob(info, jobId, fileName, Date.now() - startedAt);
        setTestResult(printerName, result);
        if (result.final) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    },
    [desktopApi, setTestResult]
  );

  const printTestPage = useCallback(
    async (printer) => {
      const config = printer.config || { name: printer.name, displayName: printer.displayName, options: {} };
      setTestResult(printer.name, { sending: true, type: "idle", message: "" });
      try {
        const result = await desktopApi.invoke("print:test-page", { printer: config });
        if (result?.cancelled) {
          setTestResult(printer.name, { sending: false, type: "idle", message: "" });
          return;
        }
        setTestResult(printer.name, {
          sending: true,
          type: "idle",
          message: `Enviada ${result.fileName} (trabajo ${result.jobId}). Siguiendo el trabajo...`
        });
        await followTestJob(printer.name, result.jobId, result.fileName);
      } catch (error) {
        setTestResult(printer.name, {
          sending: false,
          type: "error",
          message: `No se pudo imprimir la prueba: ${String(error.message || error)}`
        });
      }
    },
    [desktopApi, followTestJob, setTestResult]
  );

  const hasChanges = !sameConfigs(draftConfigs, savedConfigs);

  // Prueba de la cola: 3 fotos que se reparten entre las impresoras activas
  // guardadas, igual que en el evento.
  const [queueTest, setQueueTest] = useState({ sending: false, type: "idle", message: "" });
  const printQueueTest = useCallback(async () => {
    if (hasChanges) {
      setQueueTest({
        sending: false,
        type: "error",
        message: "Primero tocá Guardar impresoras: la cola usa los ajustes guardados."
      });
      return;
    }
    setQueueTest({ sending: true, type: "idle", message: "" });
    try {
      const result = await desktopApi.invoke("print:test-queue");
      if (result?.cancelled) {
        setQueueTest({ sending: false, type: "idle", message: "" });
        return;
      }
      const printerNames = (result.printers || []).join(" y ");
      setQueueTest({
        sending: false,
        type: "success",
        message: `${result.count} fotos en la cola, repartidas entre ${printerNames}. Seguilas en Impresión.`
      });
    } catch (error) {
      setQueueTest({
        sending: false,
        type: "error",
        message: `No se pudo mandar la prueba: ${String(error.message || error)}`
      });
    }
  }, [desktopApi, hasChanges]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const result = await desktopApi.invoke("print:set-printers", { printers: draftConfigs });
      const configs = Array.isArray(result?.configs) ? result.configs : draftConfigs;
      savedConfigsRef.current = configs;
      setSavedConfigs(configs);
      setDraftConfigs(configs);
      const active = configs.filter((config) => config.enabled).length;
      setStatus({
        type: "success",
        message:
          active === 0
            ? "Guardado. No hay impresoras activas: no se va a poder imprimir hasta activar al menos una."
            : `Guardado. La cola reparte entre ${active} ${active === 1 ? "impresora" : "impresoras"}.`
      });
    } catch (error) {
      setStatus({ type: "error", message: `No se pudo guardar: ${String(error.message || error)}` });
    } finally {
      setSaving(false);
    }
  }, [desktopApi, draftConfigs]);

  return {
    printers,
    optionCatalogs,
    testResults,
    loading,
    saving,
    status,
    hasChanges,
    reload: loadPrinters,
    loadOptions,
    setEnabled,
    setScaling,
    setMargins,
    setOffset,
    applyRecommended,
    commandResults,
    runPrinterCommand,
    queueTest,
    printQueueTest,
    setOption,
    removePrinter,
    printTestPage,
    handleSave
  };
}
