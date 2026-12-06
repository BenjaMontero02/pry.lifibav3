import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import FallbackImage from "../../shared/FallbackImage";
import { getDesktopApi } from "../../shared/desktopApi";
import isEditableTarget from "../../shared/isEditableTarget";
import { buildSourceThumbUrl } from "../../shared/sourceUrls";
import Screensaver from "./Screensaver";

const EMPTY_PAYLOAD = Object.freeze({ photos: [], updatedAt: null, activeIndex: 0 });
// Desplazamiento minimo (px) para que deslizar el dedo cambie de foto.
const SWIPE_MIN_DISTANCE_PX = 50;
const preloadedImageUrls = new Set();

function resolveDisplayNumber(photo, fallbackIndex) {
  if (Number.isFinite(photo?.displayNumber) && photo.displayNumber > 0) {
    return photo.displayNumber;
  }
  return fallbackIndex + 1;
}

function clampIndex(index, length) {
  if (length <= 0 || !Number.isFinite(index)) {
    return 0;
  }
  return Math.min(Math.max(Math.trunc(index), 0), length - 1);
}

// Mismo calculo que electron/player-navigation.js: se aplica al instante en esta
// pantalla y main lo confirma para la del operador.
function resolveNavigation(current, length, request) {
  if (length <= 0) {
    return 0;
  }
  if (request.action === "next") {
    return (clampIndex(current, length) + 1) % length;
  }
  if (request.action === "prev") {
    return (clampIndex(current, length) - 1 + length) % length;
  }
  return clampIndex(request.index, length);
}

function preloadPhotoUrl(url) {
  if (!url || preloadedImageUrls.has(url) || typeof window === "undefined") {
    return;
  }
  preloadedImageUrls.add(url);
  const image = new window.Image();
  image.decoding = "async";
  image.src = url;
}

function exitDocumentFullscreen() {
  if (!document.fullscreenElement || !document.exitFullscreen) {
    return;
  }
  document.exitFullscreen().catch(() => undefined);
}

function toggleDocumentFullscreen() {
  if (document.fullscreenElement) {
    exitDocumentFullscreen();
    return;
  }
  document.documentElement.requestFullscreen?.().catch(() => undefined);
}

function ChevronIcon({ direction }) {
  return (
    <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={direction === "prev" ? "M15 5l-7 7 7 7" : "M9 5l7 7-7 7"} />
    </svg>
  );
}

const StripPhoto = memo(function StripPhoto({ photo, index, active, onSelect, registerRef }) {
  const handleClick = useCallback(() => onSelect(index), [onSelect, index]);
  const handleRef = useCallback((element) => registerRef(index, element), [registerRef, index]);
  return (
    <button
      ref={handleRef}
      type="button"
      className={`player-strip-photo${active ? " player-strip-photo-active" : ""}`}
      onClick={handleClick}
      aria-label={`Ver foto ${index + 1} de ${photo.total}`}
      aria-current={active ? "true" : undefined}
    >
      <FallbackImage
        className="player-strip-image"
        src={photo.thumbUrl || photo.url}
        fallbackSrc={photo.url}
        alt=""
        fallbackLabel=""
        loading="lazy"
        decoding="async"
        width="160"
        height="120"
      />
    </button>
  );
});

export default function App() {
  const desktopApi = useMemo(() => getDesktopApi(), []);
  const lastAppliedUpdatedAtRef = useRef(null);
  const hasAppliedPreviewRef = useRef(false);
  const payloadRef = useRef(EMPTY_PAYLOAD);
  const activeIndexRef = useRef(0);
  const stripRefs = useRef(new Map());
  const swipeRef = useRef(null);
  const [previewPayload, setPreviewPayload] = useState(EMPTY_PAYLOAD);
  const [activePhotoIndex, setActivePhotoIndex] = useState(0);
  // Indicacion del escaneo en 3 angulos ("Mira a la camara"...); null = oculta.
  const [scanPrompt, setScanPrompt] = useState(null);
  // Protector de pantalla: lo prende el operador; corre mientras no haya fotos elegidas.
  const [screensaverEnabled, setScreensaverEnabled] = useState(false);

  useEffect(() => {
    if (!desktopApi?.on) {
      return undefined;
    }
    return desktopApi.on("player:scan-prompt", (payload) => {
      setScanPrompt(typeof payload?.text === "string" && payload.text ? payload.text : null);
    });
  }, [desktopApi]);

  useEffect(() => {
    let active = true;
    desktopApi
      .invoke("player:get-screensaver")
      .then((state) => {
        if (active) {
          setScreensaverEnabled(state?.enabled === true);
        }
      })
      .catch(() => {});
    const unsubscribe = desktopApi.on("player:screensaver", (state) => {
      setScreensaverEnabled(state?.enabled === true);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [desktopApi]);

  useEffect(() => {
    let active = true;

    const applyPreviewPayload = (payload) => {
      const nextPayload = payload || EMPTY_PAYLOAD;
      const updatedAt = Number(nextPayload.updatedAt);
      const hasUpdatedAt = Number.isFinite(updatedAt) && updatedAt > 0;
      const lastAppliedAt = lastAppliedUpdatedAtRef.current;

      if (lastAppliedAt !== null && (!hasUpdatedAt || updatedAt <= lastAppliedAt)) {
        return;
      }

      if (hasUpdatedAt) {
        lastAppliedUpdatedAtRef.current = updatedAt;
      }
      hasAppliedPreviewRef.current = true;
      payloadRef.current = nextPayload;
      setPreviewPayload(nextPayload);
      const length = Array.isArray(nextPayload.photos) ? nextPayload.photos.length : 0;
      const index = clampIndex(Number(nextPayload.activeIndex) || 0, length);
      activeIndexRef.current = index;
      setActivePhotoIndex(index);
    };

    const loadCurrentPreview = async () => {
      try {
        const payload = await desktopApi.invoke("player:get-preview-photos");
        if (active && payload) {
          applyPreviewPayload(payload);
        }
      } catch {
        if (active && !hasAppliedPreviewRef.current) {
          setPreviewPayload(EMPTY_PAYLOAD);
        }
      }
    };

    loadCurrentPreview();
    const unsubscribePhotos = desktopApi.on("player:preview-photos", (payload) => {
      if (active) {
        applyPreviewPayload(payload);
      }
    });
    // El operador cambio de foto desde su pantalla.
    const unsubscribeIndex = desktopApi.on("player:active-index", (state) => {
      if (!active || Number(state?.updatedAt) !== Number(payloadRef.current.updatedAt)) {
        return;
      }
      const length = Array.isArray(payloadRef.current.photos) ? payloadRef.current.photos.length : 0;
      const index = clampIndex(Number(state.index), length);
      activeIndexRef.current = index;
      setActivePhotoIndex(index);
    });

    return () => {
      active = false;
      unsubscribePhotos?.();
      unsubscribeIndex?.();
    };
  }, [desktopApi]);

  const photos = useMemo(() => {
    if (!Array.isArray(previewPayload?.photos)) {
      return [];
    }
    const validPhotos = previewPayload.photos.filter((photo) => photo && photo.url);
    return validPhotos.map((photo, index) => ({
      photoPath: photo.photoPath,
      url: photo.url,
      thumbUrl: photo.photoPath ? buildSourceThumbUrl(photo.photoPath) : "",
      displayNumber: resolveDisplayNumber(photo, index),
      total: validPhotos.length
    }));
  }, [previewPayload]);

  const total = photos.length;
  const currentIndex = clampIndex(activePhotoIndex, total);
  const heroPhoto = photos[currentIndex] || null;

  // Cambia la foto aca al instante y le avisa a main, que la sincroniza con el operador.
  const navigate = useCallback(
    (request) => {
      const length = Array.isArray(payloadRef.current.photos) ? payloadRef.current.photos.length : 0;
      if (length <= 1 && request.action !== "goto") {
        return;
      }
      const index = resolveNavigation(activeIndexRef.current, length, request);
      activeIndexRef.current = index;
      setActivePhotoIndex(index);
      desktopApi
        .invoke("player:navigate", { action: "goto", index, updatedAt: payloadRef.current.updatedAt })
        .catch(() => undefined);
    },
    [desktopApi]
  );

  const handleNext = useCallback(() => navigate({ action: "next" }), [navigate]);
  const handlePrevious = useCallback(() => navigate({ action: "prev" }), [navigate]);
  const handleSelect = useCallback((index) => navigate({ action: "goto", index }), [navigate]);
  const registerStripRef = useCallback((index, element) => {
    if (element) {
      stripRefs.current.set(index, element);
    } else {
      stripRefs.current.delete(index);
    }
  }, []);

  // Precarga de las vecinas: pasar de foto no espera a que baje la imagen.
  useEffect(() => {
    if (total <= 1) {
      return;
    }
    preloadPhotoUrl(photos[(currentIndex - 1 + total) % total]?.url);
    preloadPhotoUrl(photos[(currentIndex + 1) % total]?.url);
  }, [currentIndex, photos, total]);

  // La miniatura de la foto actual queda siempre a la vista en la tira.
  useEffect(() => {
    stripRefs.current.get(currentIndex)?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [currentIndex, photos]);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.defaultPrevented || isEditableTarget(event.target)) {
        return;
      }
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        if (!event.repeat) {
          navigate({ action: event.key === "ArrowRight" ? "next" : "prev" });
        }
        return;
      }
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        if (!event.repeat) {
          toggleDocumentFullscreen();
        }
        return;
      }
      if (event.key === "Escape" && document.fullscreenElement) {
        event.preventDefault();
        exitDocumentFullscreen();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [navigate]);

  // Deslizar el dedo (o arrastrar con el mouse) sobre la foto: izquierda = siguiente.
  const handlePointerDown = useCallback((event) => {
    if (event.target.closest("button")) {
      return;
    }
    swipeRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }, []);

  const handlePointerUp = useCallback(
    (event) => {
      const start = swipeRef.current;
      swipeRef.current = null;
      if (!start || start.id !== event.pointerId) {
        return;
      }
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.abs(dx) >= SWIPE_MIN_DISTANCE_PX && Math.abs(dx) > Math.abs(dy)) {
        navigate({ action: dx < 0 ? "next" : "prev" });
      }
    },
    [navigate]
  );

  const handlePointerCancel = useCallback(() => {
    swipeRef.current = null;
  }, []);

  return (
    <main className="player-shell">
      {total === 0 && screensaverEnabled ? (
        <Screensaver desktopApi={desktopApi} />
      ) : total === 0 ? (
        <section className="player-stage">
          <section className="player-empty">
            <span className="player-empty-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 8h3l2-2.5h6L17 8h3v11H4z" />
                <circle cx="12" cy="13" r="3.2" />
              </svg>
            </span>
            <p className="player-empty-title">Tus fotos van a aparecer acá</p>
            <p className="player-empty-text">Cuando el operador elija tus fotos, se muestran en esta pantalla.</p>
          </section>
        </section>
      ) : (
        <section className="player-viewer" aria-label="Tus fotos del evento">
          <div
            className="player-hero"
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
          >
            {heroPhoto ? (
              <FallbackImage
                key={heroPhoto.url}
                className="player-hero-media"
                src={heroPhoto.url}
                alt={`Foto ${currentIndex + 1} de ${total}`}
                fallbackLabel="Sin imagen"
                loading="eager"
                fetchPriority="high"
                decoding="sync"
                draggable={false}
              />
            ) : null}
            {total > 1 ? (
              <>
                <button type="button" className="player-nav player-nav-prev" onClick={handlePrevious} aria-label="Foto anterior">
                  <ChevronIcon direction="prev" />
                </button>
                <button type="button" className="player-nav player-nav-next" onClick={handleNext} aria-label="Foto siguiente">
                  <ChevronIcon direction="next" />
                </button>
              </>
            ) : null}
            <span className="player-counter" aria-live="polite">
              {currentIndex + 1} de {total}
            </span>
            {heroPhoto ? <span className="player-reference">Foto #{heroPhoto.displayNumber}</span> : null}
          </div>

          {total > 1 ? (
            <nav className="player-strip" aria-label="Todas tus fotos">
              {photos.map((photo, index) => (
                <StripPhoto
                  key={`${photo.photoPath || photo.url}-${index}`}
                  photo={photo}
                  index={index}
                  active={index === currentIndex}
                  onSelect={handleSelect}
                  registerRef={registerStripRef}
                />
              ))}
            </nav>
          ) : null}
        </section>
      )}
      {scanPrompt ? (
        <div className="player-scan-prompt" role="status" aria-live="assertive">
          <p>{scanPrompt}</p>
        </div>
      ) : null}
    </main>
  );
}
