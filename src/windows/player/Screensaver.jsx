import { useEffect, useRef, useState } from "react";
import { createSlideshowQueue } from "../../shared/slideshowQueue";

// Cada foto queda a la vista este tiempo; el cambio es un fundido de ~1,2 s (CSS).
const SLIDE_INTERVAL_MS = 6000;
// Si una foto no se puede cargar se pasa a la siguiente sin esperar todo el intervalo.
const FAILED_SLIDE_RETRY_MS = 300;

// Carga y decodifica la foto antes de mostrarla: el fundido nunca muestra una
// imagen a medio bajar (las fotos del evento pesan ~10 MB).
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new window.Image();
    image.decoding = "async";
    image.onload = () => {
      (image.decode ? image.decode() : Promise.resolve()).then(() => resolve(url), () => resolve(url));
    };
    image.onerror = () => reject(new Error(`No se pudo cargar ${url}`));
    image.src = url;
  });
}

/**
 * Protector de pantalla: pasan solas las fotos del evento, en orden aleatorio.
 * Se pide la lista a main al arrancar y al terminar cada vuelta (así entran las
 * fotos importadas mientras tanto).
 */
export default function Screensaver({ desktopApi }) {
  // Dos capas que se alternan: la nueva se carga oculta y aparece con un fundido.
  const [layers, setLayers] = useState([null, null]);
  const [front, setFront] = useState(0);
  const [empty, setEmpty] = useState(false);
  const queueRef = useRef(null);
  if (!queueRef.current) {
    queueRef.current = createSlideshowQueue();
  }

  useEffect(() => {
    let cancelled = false;
    let timeoutId = 0;
    let frontLayer = 0;
    const queue = queueRef.current;

    const refreshList = async () => {
      try {
        const result = await desktopApi.invoke("player:get-screensaver-photos");
        const urls = (Array.isArray(result?.photos) ? result.photos : []).map((photo) => photo.url).filter(Boolean);
        queue.setItems(urls);
      } catch {
        // Sin lista nueva se sigue con la que habia.
      }
      if (!cancelled) {
        setEmpty(queue.size() === 0);
      }
    };

    const showNext = async () => {
      if (queue.size() === 0 || queue.atEndOfRound()) {
        await refreshList();
      }
      if (cancelled) {
        return;
      }
      const url = queue.next();
      if (!url) {
        timeoutId = window.setTimeout(showNext, SLIDE_INTERVAL_MS);
        return;
      }
      try {
        await loadImage(url);
      } catch {
        if (!cancelled) {
          timeoutId = window.setTimeout(showNext, FAILED_SLIDE_RETRY_MS);
        }
        return;
      }
      if (cancelled) {
        return;
      }
      const backLayer = 1 - frontLayer;
      setLayers((current) => {
        const next = current.slice();
        next[backLayer] = url;
        return next;
      });
      frontLayer = backLayer;
      setFront(backLayer);
      timeoutId = window.setTimeout(showNext, SLIDE_INTERVAL_MS);
    };

    showNext();
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [desktopApi]);

  return (
    <section className="player-screensaver" aria-label="Fotos del evento">
      {layers.map((url, index) =>
        url ? (
          <img
            key={index}
            className={`player-screensaver-image${index === front ? " player-screensaver-image-front" : ""}`}
            src={url}
            alt=""
            draggable={false}
          />
        ) : null
      )}
      {empty ? (
        <p className="player-screensaver-empty">Todavía no hay fotos del evento para mostrar.</p>
      ) : (
        <p className="player-screensaver-caption">¿Estás en estas fotos? Acercate y te las buscamos</p>
      )}
    </section>
  );
}
