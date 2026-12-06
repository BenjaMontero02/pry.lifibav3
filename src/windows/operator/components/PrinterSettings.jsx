import { useEffect, useState } from "react";

// Opciones del driver que se muestran siempre; el resto queda en "Mas opciones".
// Los nombres son los de CUPS/PPD, que macOS usa tanto para drivers de HP o
// Epson como para impresoras AirPrint.
const MAIN_OPTION_KEYS = [
  "PageSize",
  "MediaType",
  "InputSlot",
  "cupsPrintQuality",
  "print-quality",
  "OutputMode",
  "ColorModel",
  "print-color-mode",
  "Duplex"
];
const FALLBACK_OPTION_LABELS = {
  PageSize: "Tamaño de papel",
  MediaType: "Tipo de papel",
  InputSlot: "Bandeja",
  cupsPrintQuality: "Calidad",
  "print-quality": "Calidad",
  OutputMode: "Calidad",
  ColorModel: "Color",
  "print-color-mode": "Color",
  Duplex: "Doble faz"
};
const SCALING_OPTIONS = [
  { value: "fit", label: "Foto entera (puede quedar margen)" },
  { value: "fill", label: "Llenar el papel (recorta los bordes)" },
  { value: "none", label: "Tamaño real del archivo" }
];
// Corrección de centrado: milímetros que se corre la foto en la hoja impresa.
const OFFSET_AXES = [
  { key: "offsetX", label: "A la derecha (− izquierda)" },
  { key: "offsetY", label: "Hacia abajo (− arriba)" }
];
const MARGIN_OPTIONS = [
  { value: "even", label: "Iguales en los cuatro lados" },
  { value: "minimal", label: "Mínimos (arriba = abajo, izquierda = derecha)" }
];
const STATE_LABELS = {
  idle: "Libre",
  printing: "Imprimiendo",
  stopped: "Pausada",
  missing: "No conectada",
  unknown: "Sin estado"
};

function optionLabel(option) {
  if (option.label && option.label !== option.key) return option.label;
  return FALLBACK_OPTION_LABELS[option.key] || option.key;
}

function OptionSelect({ printer, option, value, onChange }) {
  const id = `printer-${printer.name}-${option.key}`;
  const defaultChoice = option.choices.find((choice) => choice.value === option.defaultValue);
  return (
    <label className="printer-option" htmlFor={id}>
      <span className="field-label">{optionLabel(option)}</span>
      <select
        id={id}
        className="scan-select printer-option-select"
        value={value || ""}
        onChange={(event) => onChange(printer, option.key, event.target.value)}
      >
        <option value="">Predeterminado de la impresora{defaultChoice ? ` (${defaultChoice.label})` : ""}</option>
        {option.choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
    </label>
  );
}

// Campo de milímetros. Guarda el texto aparte del número: si no, al escribir
// el signo menos el valor vuelve a 0 y no se puede tipear un negativo.
function OffsetInput({ id, value, onCommit }) {
  const [text, setText] = useState(String(value ?? 0));
  useEffect(() => {
    setText((current) => (Number(current) === (value ?? 0) ? current : String(value ?? 0)));
  }, [value]);
  return (
    <input
      id={id}
      className="scan-jump-input printer-offset-input"
      type="number"
      min="-15"
      max="15"
      step="0.5"
      inputMode="decimal"
      value={text}
      onChange={(event) => {
        const raw = event.target.value;
        setText(raw);
        if (raw.trim() !== "" && Number.isFinite(Number(raw))) onCommit(Number(raw));
      }}
      onBlur={() => setText(String(value ?? 0))}
    />
  );
}

function PrinterCard({
  printer,
  catalog,
  testResult,
  commandResult,
  onApplyRecommended,
  onRunCommand,
  onSetEnabled,
  onSetScaling,
  onSetMargins,
  onSetOffset,
  onSetOption,
  onRemove,
  onReloadOptions,
  onPrintTest
}) {
  const config = printer.config;
  const enabled = Boolean(config?.enabled);
  const options = catalog?.options || [];
  const savedOptions = config?.options || {};
  const mainOptions = options.filter((option) => MAIN_OPTION_KEYS.includes(option.key));
  const otherOptions = options.filter((option) => !MAIN_OPTION_KEYS.includes(option.key));
  // Valores guardados que el driver ya no ofrece (cambio de driver): se avisan.
  const unknownSaved = Object.keys(savedOptions).filter(
    (key) => options.length > 0 && !options.some((option) => option.key === key)
  );

  const baseLabel = STATE_LABELS[printer.state] || printer.state;
  const stateLabel = printer.message ? `${baseLabel} · ${printer.message}` : baseLabel;

  return (
    <section className={`printer-card${enabled ? " printer-card-enabled" : ""}`}>
      <div className="printer-card-head">
        <label className="scan-tuning-toggle printer-enable">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!printer.present && !enabled}
            onChange={(event) => onSetEnabled(printer, event.target.checked)}
          />
          <span>
            <strong className="printer-name">{printer.displayName}</strong>
            <span className="meta-mono printer-queue-name">
              {printer.model ? `${printer.model} · ` : ""}
              {printer.name}
            </span>
          </span>
        </label>
        <span className={`printer-state printer-state-${printer.state}`}>{stateLabel}</span>
        {!printer.present ? (
          <button type="button" className="btn btn-secondary btn-compact" onClick={() => onRemove(printer.name)}>
            Quitar
          </button>
        ) : null}
      </div>

      {printer.genericDriver ? (
        <p className="printer-driver-warning">
          Instalada con un driver genérico ({printer.model}). Muchas impresoras, sobre todo las de chorro de tinta, no
          entienden ese formato: macOS da los trabajos por impresos y no sale nada. Instalá el driver del fabricante o
          volvé a agregarla en Ajustes del Sistema &gt; Impresoras y escáneres eligiendo su modelo.
        </p>
      ) : null}

      {enabled ? (
        <div className="printer-card-body">
          <label className="printer-option" htmlFor={`printer-${printer.name}-scaling`}>
            <span className="field-label">Cómo entra la foto en el papel</span>
            <select
              id={`printer-${printer.name}-scaling`}
              className="scan-select printer-option-select"
              value={config.scaling || "fit"}
              onChange={(event) => onSetScaling(printer, event.target.value)}
            >
              {SCALING_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          {config.scaling !== "none" ? (
            <label className="printer-option" htmlFor={`printer-${printer.name}-margins`}>
              <span className="field-label">Márgenes</span>
              <select
                id={`printer-${printer.name}-margins`}
                className="scan-select printer-option-select"
                value={config.margins || "even"}
                onChange={(event) => onSetMargins(printer, event.target.value)}
              >
                {MARGIN_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {config.scaling !== "none" ? (
            <div className="printer-option printer-offset">
              <span className="field-label">Corrección de centrado (mm)</span>
              <div className="printer-offset-fields">
                {OFFSET_AXES.map((axis) => (
                  <label key={axis.key} className="printer-offset-field" htmlFor={`printer-${printer.name}-${axis.key}`}>
                    <span className="meta">{axis.label}</span>
                    <OffsetInput
                      id={`printer-${printer.name}-${axis.key}`}
                      value={config[axis.key] ?? 0}
                      onCommit={(value) => onSetOffset(printer, axis.key, value)}
                    />
                  </label>
                ))}
              </div>
              <p className="meta printer-offset-help">
                Dejalo en 0 salvo que esta impresora saque la foto corrida. Mirá la hoja en vertical, con el borde que
                salió primero de la impresora hacia arriba, y medí los bordes blancos con una regla: si el de la
                izquierda mide 6 mm y el de la derecha 2, la foto está 2 mm corrida a la derecha (la mitad de la
                diferencia): poné −2 en «a la derecha». Lo mismo con arriba y abajo.
              </p>
            </div>
          ) : null}

          {!printer.present ? (
            <p className="meta">
              La impresora no aparece en macOS ahora. Se guardan sus ajustes y la cola la usa cuando vuelva a estar
              conectada.
            </p>
          ) : catalog?.loading ? (
            <p className="meta">Leyendo las opciones del driver...</p>
          ) : catalog?.error ? (
            <p className="status status-error">
              No se pudieron leer las opciones: {catalog.error}{" "}
              <button type="button" className="btn btn-secondary btn-compact" onClick={() => onReloadOptions(printer.name)}>
                Reintentar
              </button>
            </p>
          ) : (
            <>
              {mainOptions.map((option) => (
                <OptionSelect
                  key={option.key}
                  printer={printer}
                  option={option}
                  value={savedOptions[option.key]}
                  onChange={onSetOption}
                />
              ))}
              {catalog?.recommended ? (
                <div className="printer-test">
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    onClick={() => onApplyRecommended(printer)}
                    title="Papel fotográfico A4, la mejor calidad que no hace esperar de más, foto entera con márgenes iguales"
                  >
                    Usar ajustes recomendados
                  </button>
                  <span className="meta">Papel fotográfico A4: buena calidad sin esperar de más.</span>
                </div>
              ) : null}
              {otherOptions.length > 0 ? (
                <details className="printer-more-options">
                  <summary>Más opciones del driver ({otherOptions.length})</summary>
                  {otherOptions.map((option) => (
                    <OptionSelect
                      key={option.key}
                      printer={printer}
                      option={option}
                      value={savedOptions[option.key]}
                      onChange={onSetOption}
                    />
                  ))}
                </details>
              ) : null}
              <div className="printer-test">
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={() => onPrintTest(printer)}
                  disabled={Boolean(testResult?.sending)}
                  title="Elegí cualquier foto (de una carpeta o de Fotos) y se imprime en esta impresora con los ajustes de arriba, aunque no estén guardados"
                >
                  {testResult?.sending ? "Enviando prueba..." : "Imprimir prueba"}
                </button>
                {testResult?.message ? (
                  <span
                    className={`status ${testResult.type === "error" ? "status-error" : testResult.type === "success" ? "status-success" : ""}`}
                    aria-live="polite"
                  >
                    {testResult.message}
                  </span>
                ) : (
                  <span className="meta">Elegí cualquier foto: usa los ajustes de arriba aunque no estén guardados.</span>
                )}
                {testResult?.detail ? <p className="meta printer-test-detail">{testResult.detail}</p> : null}
              </div>
              {catalog?.commands?.length > 0 ? (
                <div className="printer-test">
                  {catalog.commands.includes("PrintSelfTestPage") ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={() => onRunCommand(printer, "PrintSelfTestPage")}
                      disabled={Boolean(commandResult?.sending)}
                      title="Imprime un patrón con cada color: si faltan líneas, hay inyectores tapados"
                    >
                      Test de inyectores
                    </button>
                  ) : null}
                  {catalog.commands.includes("Clean") ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={() => onRunCommand(printer, "Clean")}
                      disabled={Boolean(commandResult?.sending)}
                      title="Limpia los cabezales (usa algo de tinta). Sirve cuando las fotos salen con rayas"
                    >
                      Limpiar cabezales
                    </button>
                  ) : null}
                  {commandResult?.message ? (
                    <span
                      className={`status ${commandResult.type === "error" ? "status-error" : commandResult.type === "success" ? "status-success" : ""}`}
                      aria-live="polite"
                    >
                      {commandResult.message}
                    </span>
                  ) : (
                    <span className="meta">Si las fotos salen con rayas de colores.</span>
                  )}
                </div>
              ) : null}
              {unknownSaved.length > 0 ? (
                <p className="meta">
                  Hay opciones guardadas que este driver ya no ofrece ({unknownSaved.join(", ")}): CUPS las ignora.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

export default function PrinterSettings({ printerSettings }) {
  const {
    printers,
    optionCatalogs,
    testResults,
    loading,
    saving,
    status,
    hasChanges,
    reload,
    loadOptions,
    setEnabled,
    setScaling,
    setMargins,
    setOffset,
    applyRecommended,
    commandResults,
    runPrinterCommand,
    setOption,
    removePrinter,
    printTestPage,
    queueTest,
    printQueueTest,
    handleSave
  } = printerSettings;

  // Las impresoras activas muestran sus opciones: se piden al driver una vez.
  useEffect(() => {
    for (const printer of printers) {
      if (printer.present && printer.config?.enabled) {
        loadOptions(printer.name);
      }
    }
  }, [loadOptions, printers]);

  const activeCount = printers.filter((printer) => printer.config?.enabled).length;

  return (
    <>
      <h2>Impresoras</h2>
      <p className="intro">
        Activá las impresoras que se usan en el evento y elegí el papel y la calidad de cada una. Al imprimir no se
        abre ningún diálogo: cada foto va a la primera impresora libre con estos ajustes. Las impresoras se agregan
        desde Ajustes del Sistema de macOS.
      </p>

      <div className="actions printer-list-actions">
        <button type="button" className="btn btn-secondary btn-compact" onClick={reload} disabled={loading}>
          {loading ? "Buscando..." : "Volver a buscar impresoras"}
        </button>
        <span className="meta">
          {activeCount === 0 ? "Ninguna activa" : `${activeCount} ${activeCount === 1 ? "activa" : "activas"}`}
        </span>
      </div>

      {printers.length === 0 && !loading ? (
        <p className="meta">
          macOS no tiene impresoras instaladas. Agregalas en Ajustes del Sistema &gt; Impresoras y escáneres y volvé a
          buscar.
        </p>
      ) : null}

      <div className="printer-list">
        {printers.map((printer) => (
          <PrinterCard
            key={printer.name}
            printer={printer}
            catalog={optionCatalogs[printer.name]}
            testResult={testResults[printer.name]}
            commandResult={commandResults[printer.name]}
            onApplyRecommended={applyRecommended}
            onRunCommand={runPrinterCommand}
            onPrintTest={printTestPage}
            onSetEnabled={setEnabled}
            onSetScaling={setScaling}
            onSetMargins={setMargins}
            onSetOffset={setOffset}
            onSetOption={setOption}
            onRemove={removePrinter}
            onReloadOptions={(name) => loadOptions(name, { force: true })}
          />
        ))}
      </div>

      <div className="actions">
        <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving || !hasChanges}>
          {saving ? "Guardando..." : "Guardar impresoras"}
        </button>
        <span className="meta">{hasChanges ? "Cambios sin guardar" : "Configuración guardada"}</span>
      </div>

      <section className="printer-queue-test">
        <h3>Probar la cola con las impresoras activas</h3>
        <p className="meta">
          Elegí hasta 3 fotos (si elegís menos, se repiten): entran a la cola de impresión como en el evento y cada una
          sale por la impresora activa que esté libre, con sus ajustes guardados.
        </p>
        <div className="printer-test">
          <button
            type="button"
            className="btn btn-secondary btn-compact"
            onClick={printQueueTest}
            disabled={queueTest.sending || activeCount === 0}
          >
            {queueTest.sending ? "Mandando..." : "Imprimir 3 fotos de prueba"}
          </button>
          {queueTest.message ? (
            <span
              className={`status ${queueTest.type === "error" ? "status-error" : queueTest.type === "success" ? "status-success" : ""}`}
              aria-live="polite"
            >
              {queueTest.message}
            </span>
          ) : activeCount === 0 ? (
            <span className="meta">Activá al menos una impresora.</span>
          ) : null}
        </div>
      </section>

      {status.message ? (
        <p
          className={`status ${status.type === "success" ? "status-success" : status.type === "error" ? "status-error" : ""}`}
          aria-live="polite"
        >
          {status.message}
        </p>
      ) : null}
    </>
  );
}
