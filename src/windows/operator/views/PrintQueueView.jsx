const PRINTER_STATUS_LABELS = {
  free: "Libre",
  busy: "Imprimiendo",
  finishing: "Liberándose",
  stopped: "Pausada",
  missing: "No conectada",
  error: "Con error"
};

const JOB_STATUS_LABELS = {
  queued: "En cola",
  sending: "Enviando",
  printing: "Imprimiendo",
  done: "Impresa",
  failed: "Falló",
  cancelled: "Cancelada"
};

function jobTitle(job) {
  const number = job.displayNumber != null ? `#${job.displayNumber} · ` : "";
  const copy = job.copies > 1 ? ` (copia ${job.copy} de ${job.copies})` : "";
  return `${number}${job.fileName}${copy}`;
}

function formatTime(timestamp) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

// Linea compacta para el pie de Escanear: cuanto falta y como esta cada
// impresora. Al tocarla se abre la vista Impresion.
export function PrintQueueSummary({ queue, onClick }) {
  const { counts, printers } = queue;
  const pending = counts.queued + counts.sending;
  if (printers.length === 0 && pending === 0 && counts.printing === 0) {
    return null;
  }
  return (
    <button type="button" className="print-queue-summary" onClick={onClick} title="Ver la cola de impresión">
      <span className="print-queue-summary-count">{pending > 0 ? `${pending} en cola` : "Cola vacía"}</span>
      {printers.map((printer) => (
        <span key={printer.name} className={`printer-pill printer-pill-${printer.status}`} title={printer.message || ""}>
          {printer.displayName}: {PRINTER_STATUS_LABELS[printer.status] || printer.status}
        </span>
      ))}
    </button>
  );
}

export default function PrintQueueView({ printQueue, onOpenSettings }) {
  const { queue, actionError, cancelJob, retryJob, moveJob, cancelQueued, clearFinished } = printQueue;
  const { jobs, printers, counts, lastCupsError } = queue;
  const activeJobs = jobs.filter((job) => ["queued", "sending", "printing"].includes(job.status));
  const finishedJobs = jobs.filter((job) => !["queued", "sending", "printing"].includes(job.status)).reverse();
  const usablePrinters = printers.filter((printer) => ["free", "busy", "finishing"].includes(printer.status)).length;

  return (
    <article className="operator-card">
      <p className="eyebrow">Impresión</p>
      <h1>Cola de impresión</h1>

      {printers.length === 0 ? (
        <p className="status status-error">
          No hay impresoras activas.{" "}
          <button type="button" className="btn btn-secondary btn-compact" onClick={onOpenSettings}>
            Configurar en Ajustes
          </button>
        </p>
      ) : (
        <div className="printer-status-grid">
          {printers.map((printer) => (
            <div key={printer.name} className={`printer-status printer-status-${printer.status}`}>
              <strong>{printer.displayName}</strong>
              <span className={`printer-pill printer-pill-${printer.status}`}>
                {PRINTER_STATUS_LABELS[printer.status] || printer.status}
              </span>
              {printer.message ? <span className="meta">{printer.message}</span> : null}
              {printer.genericDriver ? (
                <span className="printer-driver-warning">
                  Driver genérico ({printer.model}): puede no imprimir nada. Revisalo en Ajustes.
                </span>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {lastCupsError ? <p className="status status-error">{lastCupsError}</p> : null}
      {actionError ? <p className="status status-error">{actionError}</p> : null}
      {printers.length > 0 && usablePrinters === 0 && activeJobs.length > 0 ? (
        <p className="status status-error">
          Ninguna impresora está en condiciones de imprimir: la cola espera a que alguna vuelva a estar libre.
        </p>
      ) : null}

      <div className="print-queue-head">
        <h2>
          En curso <span className="meta">({counts.queued + counts.sending} en cola, {counts.printing} imprimiendo)</span>
        </h2>
        <button
          type="button"
          className="btn btn-secondary btn-compact"
          onClick={cancelQueued}
          disabled={counts.queued === 0}
        >
          Cancelar las que están en cola
        </button>
      </div>

      {activeJobs.length === 0 ? (
        <p className="meta">No hay nada imprimiéndose.</p>
      ) : (
        <ul className="print-job-list">
          {activeJobs.map((job) => (
            <li key={job.id} className={`print-job print-job-${job.status}${job.stalled ? " print-job-stalled" : ""}`}>
              <span className={`printer-pill printer-pill-job-${job.status}`}>{JOB_STATUS_LABELS[job.status]}</span>
              <span className="print-job-title">{jobTitle(job)}</span>
              <span className="meta print-job-printer">
                {job.printerDisplayName ? `en ${job.printerDisplayName}` : ""}
                {job.message ? ` · ${job.message}` : ""}
              </span>
              <span className="print-job-actions">
                {job.status === "printing" && printers.length > 1 ? (
                  <button
                    type="button"
                    className={`btn btn-compact ${job.stalled ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => moveJob(job.id)}
                    title="La cancela en esta impresora y la manda a la siguiente libre"
                  >
                    Mandar a otra
                  </button>
                ) : null}
                <button type="button" className="btn btn-secondary btn-compact" onClick={() => cancelJob(job.id)}>
                  Cancelar
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="print-queue-head">
        <h2>
          Terminadas <span className="meta">({counts.done} impresas, {counts.failed} con error)</span>
        </h2>
        <button
          type="button"
          className="btn btn-secondary btn-compact"
          onClick={clearFinished}
          disabled={finishedJobs.length === 0}
        >
          Limpiar lista
        </button>
      </div>

      {finishedJobs.length === 0 ? (
        <p className="meta">Todavía no terminó ninguna.</p>
      ) : (
        <ul className="print-job-list">
          {finishedJobs.map((job) => (
            <li key={job.id} className={`print-job print-job-${job.status}`}>
              <span className={`printer-pill printer-pill-job-${job.status}`}>{JOB_STATUS_LABELS[job.status]}</span>
              <span className="print-job-title">{jobTitle(job)}</span>
              <span className="meta print-job-printer">
                {job.printerDisplayName ? `${job.printerDisplayName} · ` : ""}
                {formatTime(job.finishedAt)}
                {job.message ? ` · ${job.message}` : ""}
              </span>
              <span className="print-job-actions">
                {job.status !== "done" ? (
                  <button type="button" className="btn btn-secondary btn-compact" onClick={() => retryJob(job.id)}>
                    Reintentar
                  </button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
