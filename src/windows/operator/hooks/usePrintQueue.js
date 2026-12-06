import { useCallback, useEffect, useState } from "react";

const EMPTY_QUEUE = Object.freeze({
  jobs: [],
  printers: [],
  counts: { queued: 0, sending: 0, printing: 0, done: 0, failed: 0, cancelled: 0 },
  lastCupsError: "",
  lastCupsCheckAt: 0
});

// Estado de la cola de impresion. Vive en el proceso main (sigue imprimiendo
// aunque se cambie de vista); aca solo se escucha y se mandan acciones.
export default function usePrintQueue(desktopApi) {
  const [queue, setQueue] = useState(EMPTY_QUEUE);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    let active = true;
    const unsubscribe = desktopApi.on("print:queue-changed", (state) => {
      if (active && state) setQueue(state);
    });
    desktopApi
      .invoke("print:get-queue")
      .then((state) => {
        if (active && state) setQueue(state);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, [desktopApi]);

  const run = useCallback(
    async (channel, payload) => {
      setActionError("");
      try {
        await desktopApi.invoke(channel, payload);
      } catch (error) {
        setActionError(String(error.message || error));
      }
    },
    [desktopApi]
  );

  return {
    queue,
    actionError,
    cancelJob: useCallback((id) => run("print:cancel-job", { id }), [run]),
    retryJob: useCallback((id) => run("print:retry-job", { id }), [run]),
    moveJob: useCallback((id) => run("print:move-job", { id }), [run]),
    cancelQueued: useCallback(() => run("print:cancel-queued"), [run]),
    clearFinished: useCallback(() => run("print:clear-finished"), [run])
  };
}
