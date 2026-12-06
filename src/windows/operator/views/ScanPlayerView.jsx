import { useEffect } from "react";
import FallbackImage from "../../../shared/FallbackImage";
import isEditableTarget from "../../../shared/isEditableTarget";
import PhoneCameraPanel from "../components/PhoneCameraPanel";
import { PHONE_CAMERA_ID } from "../phoneCameraLink";
import { PrintQueueSummary } from "./PrintQueueView";

const MAX_PRINT_COPIES = 20;

export default function ScanPlayerView({
  availableCameras,
  selectedCameraId,
  phoneCamera,
  phoneCommandHandlerRef,
  onSendToPhone,
  onOpenNetworkSettings,
  scanThreshold,
  scanQueryExpansion,
  scanMultiAngle,
  scanPrompt,
  facePreview,
  indexingPhotos,
  scanCameraStarting,
  scanCameraActive,
  scanVideoReady,
  scanInProgress,
  scanMatches,
  selectedMatchKeys,
  selectedMatches,
  sendingPreview,
  printingPhotos,
  printCopies,
  printQueue,
  clearingPlayer,
  scanStatus,
  jumpToMatchValue,
  jumpToMatchFeedback,
  scanVideoRef,
  scanCanvasRef,
  matchCardRefs,
  onSelectedCameraIdChange,
  onScanThresholdChange,
  onScanQueryExpansionChange,
  onScanMultiAngleChange,
  onToggleCamera,
  onCaptureAndSearch,
  onCancelScan,
  onVideoLoadedMetadata,
  onJumpToMatchValueChange,
  onJumpToMatch,
  onSendPreview,
  playerScreen,
  onPlayerNext,
  onPlayerPrevious,
  screensaverEnabled,
  onScreensaverChange,
  onClearPlayerScreen,
  onPrintSelected,
  onPrintCopiesChange,
  onOpenPrintQueue,
  onNewPlayer,
  onSelectAllMatches,
  onClearMatchSelection,
  onToggleMatchSelection
}) {
  const hasMatches = scanMatches.length > 0;
  const selectedCount = selectedMatches.length;
  const canCapture = scanCameraActive && scanVideoReady && !scanInProgress && !indexingPhotos;
  const canPrint = selectedCount > 0 && !printingPhotos && !sendingPreview;
  const canNewPlayer = !clearingPlayer && !printingPhotos;
  // Pantalla del jugador: cuantas fotos muestra y cual esta a la vista.
  const playerCount = playerScreen?.photoPaths?.length || 0;
  const playerIndex = Math.min(Math.max(playerScreen?.activeIndex || 0, 0), Math.max(playerCount - 1, 0));
  const onScreenPath = playerCount > 0 ? playerScreen.photoPaths[playerIndex] : null;
  const onScreenMatch = onScreenPath ? scanMatches.find((match) => match.photoPath === onScreenPath) : null;

  // Atajos solo mientras esta vista esta montada. Se ignoran si el foco esta en
  // un campo de texto o select (ahi Ctrl+Enter/Esc tienen su propio uso).
  // Las teclas reservadas siempre frenan la accion nativa (Ctrl+P abriria la
  // impresion de la ventana), aunque la accion no este disponible ahora.
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.defaultPrevented || event.repeat || isEditableTarget(event.target)) {
        return;
      }
      const key = String(event.key || "").toLowerCase();
      const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;

      if (ctrl && !event.shiftKey && key === "enter") {
        event.preventDefault();
        if (canCapture) {
          onCaptureAndSearch();
        }
        return;
      }
      if (ctrl && !event.shiftKey && key === "p") {
        event.preventDefault();
        if (canPrint) {
          onPrintSelected();
        }
        return;
      }
      if (ctrl && event.shiftKey && key === "a") {
        event.preventDefault();
        if (hasMatches && selectedCount < scanMatches.length) {
          onSelectAllMatches();
        }
        return;
      }
      if (ctrl && !event.shiftKey && key === "n") {
        event.preventDefault();
        if (canNewPlayer) {
          onNewPlayer();
        }
        return;
      }
      // Flechas: pasar la foto en la pantalla del jugador sin ir a esa pantalla.
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "arrowright" || key === "arrowleft") &&
        playerCount > 1
      ) {
        event.preventDefault();
        if (key === "arrowright") {
          onPlayerNext();
        } else {
          onPlayerPrevious();
        }
        return;
      }
      if (!ctrl && !event.shiftKey && key === "escape" && scanInProgress && scanPrompt) {
        event.preventDefault();
        onCancelScan();
        return;
      }
      if (!ctrl && !event.shiftKey && key === "escape" && selectedCount > 0) {
        event.preventDefault();
        onClearMatchSelection();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    canCapture,
    canNewPlayer,
    canPrint,
    hasMatches,
    onCancelScan,
    onCaptureAndSearch,
    onClearMatchSelection,
    onNewPlayer,
    onPlayerNext,
    onPlayerPrevious,
    onPrintSelected,
    onSelectAllMatches,
    playerCount,
    scanInProgress,
    scanMatches.length,
    scanPrompt,
    selectedCount
  ]);

  const feedback = jumpToMatchFeedback.message ? jumpToMatchFeedback : scanStatus;

  // La foto que esta en la pantalla del jugador queda a la vista en esta grilla.
  useEffect(() => {
    if (!onScreenMatch) {
      return;
    }
    matchCardRefs.current
      .get(onScreenMatch.key)
      ?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [matchCardRefs, onScreenMatch]);

  // Celular como camara: esperando = elegido pero todavia sin video.
  const phoneWaiting = Boolean(phoneCamera) && !phoneCamera.connected;
  const phoneChannelOpen = Boolean(phoneCamera?.channelOpen);

  // El celular puede disparar y cancelar el escaneo con las mismas reglas que
  // los botones de esta vista.
  useEffect(() => {
    phoneCommandHandlerRef.current = (command) => {
      if (command === "scan" && canCapture) {
        onCaptureAndSearch();
      } else if (command === "cancel" && scanInProgress && scanPrompt) {
        onCancelScan();
      }
    };
    return () => {
      phoneCommandHandlerRef.current = null;
    };
  }, [canCapture, onCancelScan, onCaptureAndSearch, phoneCommandHandlerRef, scanInProgress, scanPrompt]);

  // Y muestra lo mismo que el operador: indicaciones, indicador de cara y resultado.
  const phoneFaceState = facePreview && !scanPrompt ? facePreview.state : null;
  const phoneFaceMessage = facePreview && !scanPrompt ? facePreview.message : null;
  useEffect(() => {
    if (!phoneChannelOpen) {
      return;
    }
    onSendToPhone({
      type: "state",
      canScan: canCapture,
      scanning: scanInProgress,
      prompt: scanPrompt || null,
      face: phoneFaceState ? { state: phoneFaceState, message: phoneFaceMessage } : null,
      status: scanStatus.message ? { type: scanStatus.type, message: scanStatus.message } : null
    });
  }, [
    canCapture,
    onSendToPhone,
    phoneChannelOpen,
    phoneFaceMessage,
    phoneFaceState,
    scanInProgress,
    scanPrompt,
    scanStatus.message,
    scanStatus.type
  ]);

  return (
    <article className="operator-card operator-card-scan">
      {/* Titulo y controles de camara comparten fila: en 14" cada bloque
          apilado le come una fila entera de fotos a la grilla. */}
      <header className="scan-head">
        <h1>Escanear jugador</h1>
        <div className="scan-toolbar">
          <label className="field-label" htmlFor="camera-select">
            Camara
          </label>
          <select
            id="camera-select"
            className="scan-select"
            value={selectedCameraId}
            onChange={(event) => onSelectedCameraIdChange(event.target.value)}
            name="cameraId"
          >
            {availableCameras.length === 0 ? <option value="">Camara por defecto</option> : null}
            {availableCameras.map((camera, index) => (
              <option key={camera.deviceId || String(index)} value={camera.deviceId || ""}>
                {camera.label || `Camara ${index + 1}`}
              </option>
            ))}
            <option value={PHONE_CAMERA_ID}>Celular (QR)</option>
          </select>
          {/* A la vista y no en el panel plegado: en el evento se prende y se apaga
              para comparar cual de los dos escaneos encuentra mas fotos. */}
          <label
            className="scan-toolbar-toggle"
            title="Captura de frente y con un giro leve a cada lado (gira el jugador o se mueve la camara). Encuentra mas fotos de costado; tarda unos 9 segundos. Esc cancela."
          >
            <input
              type="checkbox"
              checked={scanMultiAngle}
              disabled={scanInProgress}
              onChange={(event) => onScanMultiAngleChange(event.target.checked)}
              name="scanMultiAngle"
            />
            <span>3 angulos</span>
          </label>
          <label
            className="scan-toolbar-toggle"
            title="Mientras no muestres fotos de alguien, la pantalla del jugador pasa sola todas las fotos del evento. Al tocar «Mostrar» se va; vuelve con «Quitar de pantalla» o «Nuevo jugador»."
          >
            <input
              type="checkbox"
              checked={screensaverEnabled}
              onChange={(event) => onScreensaverChange(event.target.checked)}
              name="screensaver"
            />
            <span>Protector</span>
          </label>
          <button type="button" className="btn btn-secondary" onClick={onToggleCamera} disabled={scanCameraStarting}>
            {scanCameraStarting ? "Encendiendo..." : scanCameraActive || phoneCamera ? "Apagar camara" : "Prender camara"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onCaptureAndSearch}
            disabled={!canCapture}
            title="Atajo: Ctrl+Enter"
          >
            {scanInProgress ? "Buscando..." : "Capturar y buscar"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onNewPlayer}
            disabled={!canNewPlayer}
            title="Atajo: Ctrl+N. Vacia la pantalla del jugador y los resultados"
          >
            {clearingPlayer ? "Limpiando..." : "Nuevo jugador"}
          </button>
        </div>
      </header>

      {indexingPhotos ? (
        <p className="status" role="status">
          Se estan analizando fotos. La busqueda se habilita cuando termine el analisis.
        </p>
      ) : null}

      {/* Plegado por defecto: se toca poco durante el evento y abierto le quita
          tres filas a la grilla en una pantalla de 14". */}
      <details className="scan-tuning-panel">
        <summary>
          Ajustes de busqueda (umbral {scanThreshold.toFixed(2)}
          {scanQueryExpansion ? " · ampliada" : ""})
        </summary>
        <div className="scan-tuning">
          <div className="scan-tuning-threshold">
            <label className="field-label" htmlFor="scan-threshold-slider">
              Umbral de coincidencia ({scanThreshold.toFixed(2)})
            </label>
            <input
              id="scan-threshold-slider"
              className="settings-slider"
              type="range"
              min="0.2"
              max="0.8"
              step="0.01"
              value={scanThreshold}
              onChange={(event) => onScanThresholdChange(Number(event.target.value))}
            />
            <div className="slider-labels">
              <span>0.20 (trae mas fotos, mas errores)</span>
              <span>0.80 (solo muy parecidas)</span>
            </div>
          </div>
          <label className="scan-tuning-toggle">
            <input
              type="checkbox"
              checked={scanQueryExpansion}
              onChange={(event) => onScanQueryExpansionChange(event.target.checked)}
            />
            <span>
              Busqueda ampliada (experimental): usa las fotos mas seguras para encontrar otras de perfil o
              borrosas. Puede traer fotos de otra persona parecida.
            </span>
          </label>
        </div>
      </details>

      {/* Con resultados la camara se achica a una ficha para apuntar de nuevo:
          la pantalla pasa a ser de las fotos, que es lo que se esta eligiendo. */}
      <div className={`scan-layout ${hasMatches ? "scan-layout-compact" : ""}`}>
        <div className="scan-preview">
          <video
            id="scan-video"
            ref={scanVideoRef}
            className={`scan-video ${phoneCamera ? "scan-video-phone" : ""}`}
            autoPlay
            muted
            playsInline
            hidden={phoneWaiting}
            onLoadedMetadata={onVideoLoadedMetadata}
          />
          {phoneWaiting ? (
            <PhoneCameraPanel phoneCamera={phoneCamera} onOpenNetworkSettings={onOpenNetworkSettings} />
          ) : null}
          {scanPrompt ? (
            <p className="scan-prompt-overlay" role="status" aria-live="assertive">
              {scanPrompt}
            </p>
          ) : null}
          {facePreview && !scanPrompt ? (
            <p className={`scan-face-indicator scan-face-${facePreview.state}`} aria-live="polite">
              {facePreview.message}
            </p>
          ) : null}
          {scanCameraStarting || (scanCameraActive && !scanVideoReady) ? (
            <p className="meta scan-preview-hint">Inicializando camara...</p>
          ) : null}
          <canvas id="scan-canvas" ref={scanCanvasRef} className="scan-canvas" aria-hidden="true" />
        </div>

        <div className="scan-results">
          {hasMatches ? (
            <div className="scan-results-head">
              <p className="scan-results-count">
                {scanMatches.length} {scanMatches.length === 1 ? "foto encontrada" : "fotos encontradas"}
              </p>
              <label className="field-label" htmlFor="jump-to-match-input">
                Ir a foto #
              </label>
              <input
                id="jump-to-match-input"
                className="scan-jump-input"
                type="number"
                min="1"
                step="1"
                value={jumpToMatchValue}
                onChange={(event) => onJumpToMatchValueChange(event.target.value)}
                name="jumpToMatch"
                inputMode="numeric"
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    onJumpToMatch();
                  }
                }}
                placeholder="Ej: 4"
              />
              <button type="button" className="btn btn-secondary btn-compact" onClick={onJumpToMatch}>
                Ir
              </button>
            </div>
          ) : null}

          {!hasMatches ? (
            <div className="scan-empty">
              <p className="scan-empty-title">Todavia no hay fotos</p>
              <p className="meta">Captura un rostro con la camara para buscar las fotos del jugador.</p>
              <p className="scan-shortcuts">
                Atajos: Ctrl+Enter capturar y buscar · ← → pasar la foto en la pantalla del jugador · Ctrl+P
                imprimir · Ctrl+Shift+A seleccionar todas · Esc limpiar seleccion o cancelar el escaneo guiado ·
                Ctrl+N nuevo jugador
              </p>
              {scanStatus.message ? (
                <p
                  className={scanStatus.type === "error" ? "status status-error" : "status status-success"}
                  aria-live="polite"
                >
                  {scanStatus.message}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="scan-matches-grid">
              {scanMatches.map((match) => (
                <button
                  key={match.key}
                  type="button"
                  ref={(element) => {
                    if (element) {
                      matchCardRefs.current.set(match.key, element);
                    } else {
                      matchCardRefs.current.delete(match.key);
                    }
                  }}
                  className={`scan-match-card ${selectedMatchKeys.includes(match.key) ? "scan-match-card-selected" : ""} ${
                    onScreenMatch?.key === match.key ? "scan-match-card-onscreen" : ""
                  }`}
                  onClick={() => onToggleMatchSelection(match.key)}
                  aria-pressed={selectedMatchKeys.includes(match.key)}
                  aria-label={`Foto ${match.displayNumber}`}
                >
                  <FallbackImage
                    src={match.thumbUrl}
                    alt={`Foto ${match.displayNumber}`}
                    className="scan-match-image"
                    fallbackLabel="Sin foto"
                    loading="lazy"
                    width="400"
                    height="300"
                  />
                  <span className="scan-match-number" aria-hidden="true">#{match.displayNumber}</span>
                  {onScreenMatch?.key === match.key ? (
                    <span className="scan-match-onscreen">En pantalla</span>
                  ) : null}
                  {match.viaSideAngle ? (
                    <span className="scan-match-angle" title="Solo la encontro un angulo girado: revisala">
                      angulo
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}

          {/* Las acciones van al pie del panel, no arriba: primero se eligen las
              fotos y despues se actua, y asi no empujan la grilla hacia abajo. */}
          {hasMatches ? (
            <div className="scan-actions">
              {feedback.message ? (
                <p
                  className={`scan-actions-feedback ${feedback.type === "error" ? "status-error" : "status-success"}`}
                  aria-live="polite"
                >
                  {feedback.message}
                </p>
              ) : null}
              <PrintQueueSummary queue={printQueue} onClick={onOpenPrintQueue} />
              {playerCount > 0 ? (
                <div className="player-remote" role="group" aria-label="Pantalla del jugador">
                  <span className="player-remote-label">Pantalla del jugador</span>
                  <button
                    type="button"
                    className="btn btn-secondary player-remote-btn"
                    onClick={onPlayerPrevious}
                    disabled={playerCount <= 1}
                    aria-label="Foto anterior en la pantalla del jugador"
                    title="Atajo: flecha izquierda"
                  >
                    ◀
                  </button>
                  <span className="player-remote-position" aria-live="polite">
                    Foto {playerIndex + 1} de {playerCount}
                    {onScreenMatch ? <span className="meta"> · #{onScreenMatch.displayNumber}</span> : null}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary player-remote-btn"
                    onClick={onPlayerNext}
                    disabled={playerCount <= 1}
                    aria-label="Foto siguiente en la pantalla del jugador"
                    title="Atajo: flecha derecha"
                  >
                    ▶
                  </button>
                  {playerCount > 1 ? <span className="meta player-remote-hint">o ← → en el teclado</span> : null}
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact player-remote-clear"
                    onClick={onClearPlayerScreen}
                    title={
                      screensaverEnabled
                        ? "Saca las fotos de la pantalla del jugador y vuelve el protector. Tus resultados quedan aca."
                        : "Saca las fotos de la pantalla del jugador. Tus resultados quedan aca."
                    }
                  >
                    Quitar de pantalla
                  </button>
                </div>
              ) : null}
              <div className="scan-actions-row">
                <p className="scan-selection-count" aria-live="polite">
                  {selectedCount === 0 ? "Toca las fotos para elegir" : `${selectedCount} elegidas`}
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={onSelectAllMatches}
                  disabled={selectedCount === scanMatches.length}
                  title="Atajo: Ctrl+Shift+A"
                >
                  Todas
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={onClearMatchSelection}
                  disabled={selectedCount === 0}
                  title="Atajo: Esc"
                >
                  Ninguna
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onSendPreview}
                  disabled={sendingPreview || printingPhotos}
                  title={
                    selectedCount === 0
                      ? "Muestra todas las fotos encontradas en la pantalla del jugador"
                      : "Muestra solo las fotos elegidas en la pantalla del jugador"
                  }
                >
                  {sendingPreview
                    ? "Enviando..."
                    : selectedCount === 0
                      ? `Mostrar todas (${scanMatches.length})`
                      : `Mostrar ${selectedCount} ${selectedCount === 1 ? "elegida" : "elegidas"}`}
                </button>
                <div className="print-copies" role="group" aria-label="Copias de cada foto">
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    onClick={() => onPrintCopiesChange(Math.max(1, printCopies - 1))}
                    disabled={printCopies <= 1}
                    aria-label="Una copia menos"
                  >
                    −
                  </button>
                  <span className="print-copies-value" aria-live="polite">
                    {printCopies} {printCopies === 1 ? "copia" : "copias"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    onClick={() => onPrintCopiesChange(Math.min(MAX_PRINT_COPIES, printCopies + 1))}
                    disabled={printCopies >= MAX_PRINT_COPIES}
                    aria-label="Una copia más"
                  >
                    +
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onPrintSelected}
                  disabled={!canPrint}
                  title="Atajo: Ctrl+P. Va a la cola y sale por la primera impresora libre."
                >
                  {printingPhotos
                    ? "Encolando..."
                    : selectedCount > 1
                      ? `Imprimir ${selectedCount} fotos`
                      : "Imprimir foto"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}
