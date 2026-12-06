// Lado del operador de la camara del celular.
//
// El proceso main levanta un servidor local y muestra su direccion en un QR. El
// celular abre esa pagina, manda una oferta WebRTC y aca se responde: el video
// llega directo del celular a esta ventana por la red local. Por el mismo enlace
// viaja un canal de datos para que el celular dispare el escaneo y vea su estado.
//
// Respaldo: si el video directo no conecta, el celular manda cuadros JPEG por
// HTTPS y main los reenvia aca. Se dibujan en un canvas y su captureStream() se
// entrega como un video mas: la captura y el indicador de cara no notan la
// diferencia. El estado para el celular viaja en la respuesta a cada cuadro.

// Id reservado en el selector de camaras. No choca con un deviceId real.
export const PHONE_CAMERA_ID = "phone-camera";

const ICE_GATHER_TIMEOUT_MS = 2000;
// Un corte breve de Wi-Fi no desconecta: WebRTC suele recuperarse solo. No mas
// que esto: mientras tanto el operador ve la ultima imagen congelada.
const DISCONNECT_GRACE_MS = 2000;
// Sin cuadros del respaldo durante este lapso, el celular se fue (o paso a
// segundo plano): se suelta el video y se sigue esperando.
const RELAY_IDLE_MS = 5000;

function waitForIceGathering(peer) {
  if (peer.iceGatheringState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      window.clearTimeout(timeoutId);
      peer.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => {
      if (peer.iceGatheringState === "complete") {
        finish();
      }
    };
    const timeoutId = window.setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
    peer.addEventListener("icegatheringstatechange", check);
  });
}

/**
 * Empieza a esperar un celular. Devuelve { send, close }.
 *
 * - onInfo(info): direcciones del servidor para armar el QR (cambia con la red).
 * - onStream(stream): llego el video de un celular (uno nuevo reemplaza al anterior).
 * - onDisconnect(): el celular se fue; se sigue esperando otro.
 * - onChannelChange(open): el canal de datos se abrio o se cerro.
 * - onCommand(type): el celular pidio "scan" o "cancel".
 * - onError(error): no se pudo levantar el servidor.
 */
export function createPhoneCameraLink({
  desktopApi,
  onInfo,
  onStream,
  onDisconnect,
  onChannelChange,
  onCommand,
  onError
}) {
  let closed = false;
  let peer = null;
  let channel = null;
  let disconnectTimer = 0;
  // { canvas, context, stream, started, decoding, pending, idleTimer } mientras llegan cuadros.
  let relay = null;

  // Devuelve true si el respaldo ya habia entregado video.
  const stopRelay = () => {
    if (!relay) {
      return false;
    }
    const hadStream = relay.started;
    window.clearTimeout(relay.idleTimer);
    relay.stream?.getTracks().forEach((track) => track.stop());
    relay = null;
    return hadStream;
  };

  const endRelay = () => {
    if (stopRelay() && !closed) {
      onChannelChange(false);
      onDisconnect();
    }
  };

  const dropPeer = () => {
    window.clearTimeout(disconnectTimer);
    const hadChannel = Boolean(channel);
    if (channel) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onmessage = null;
      channel = null;
    }
    if (peer) {
      peer.ontrack = null;
      peer.ondatachannel = null;
      peer.onconnectionstatechange = null;
      peer.close();
      peer = null;
    }
    if (hadChannel && !closed) {
      onChannelChange(false);
    }
  };

  const handleRelayFrame = async (bytes) => {
    if (closed || !bytes) {
      return;
    }
    if (!relay) {
      // El celular abandono el video directo: la conexion WebRTC que quedo
      // intentando se descarta sin avisar (nunca llego a dar video).
      dropPeer();
      const canvas = document.createElement("canvas");
      relay = { canvas, context: canvas.getContext("2d"), stream: null, started: false, decoding: false, pending: null, idleTimer: 0 };
    }
    const current = relay;
    window.clearTimeout(current.idleTimer);
    current.idleTimer = window.setTimeout(endRelay, RELAY_IDLE_MS);
    // Si todavia se esta dibujando el anterior, solo se guarda el ultimo.
    current.pending = bytes;
    if (current.decoding) {
      return;
    }
    current.decoding = true;
    try {
      while (current.pending && relay === current) {
        const next = current.pending;
        current.pending = null;
        let bitmap;
        try {
          bitmap = await createImageBitmap(new Blob([next], { type: "image/jpeg" }));
        } catch {
          continue; // Cuadro danado: se saltea.
        }
        if (relay !== current) {
          bitmap.close();
          break;
        }
        if (current.canvas.width !== bitmap.width || current.canvas.height !== bitmap.height) {
          current.canvas.width = bitmap.width;
          current.canvas.height = bitmap.height;
        }
        current.context.drawImage(bitmap, 0, 0);
        bitmap.close();
        if (!current.started) {
          current.started = true;
          // captureStream(0) + requestFrame: cada cuadro se entrega apenas se
          // dibuja. Con captureStream() Chromium solo toma un cuadro cuando
          // redibuja la ventana, y el video llegaba a tirones.
          current.stream = current.canvas.captureStream(0);
          onStream(current.stream);
          onChannelChange(true);
        }
        current.stream.getVideoTracks()[0]?.requestFrame?.();
      }
    } finally {
      current.decoding = false;
    }
  };

  const handleOffer = async ({ id, sdp }) => {
    if (closed) {
      desktopApi.invoke("phone-camera:answer", { id, error: "closed" }).catch(() => {});
      return;
    }
    // Un celular por vez: la oferta nueva reemplaza a la conexion anterior
    // (el mismo celular reconectando, u otro que escaneo el QR).
    const hadRelay = stopRelay();
    const hadPeer = Boolean(peer);
    dropPeer();
    if (hadRelay) {
      onChannelChange(false);
    }
    if (hadPeer || hadRelay) {
      onDisconnect();
    }

    // Sin servidores STUN/TURN: los dos equipos estan en la misma red local.
    const current = new RTCPeerConnection({ iceServers: [] });
    peer = current;

    current.ontrack = (event) => {
      if (peer === current) {
        onStream(event.streams[0] || new MediaStream([event.track]));
      }
    };
    current.ondatachannel = (event) => {
      if (peer !== current) {
        return;
      }
      channel = event.channel;
      channel.onopen = () => onChannelChange(true);
      channel.onclose = () => onChannelChange(false);
      channel.onmessage = (message) => {
        try {
          const parsed = JSON.parse(message.data);
          if (parsed?.type === "scan" || parsed?.type === "cancel") {
            onCommand(parsed.type);
          }
        } catch {
          // Mensaje que no es JSON: se ignora.
        }
      };
    };
    current.onconnectionstatechange = () => {
      if (peer !== current) {
        return;
      }
      const state = current.connectionState;
      window.clearTimeout(disconnectTimer);
      if (state === "failed" || state === "closed") {
        dropPeer();
        onDisconnect();
      } else if (state === "disconnected") {
        disconnectTimer = window.setTimeout(() => {
          if (peer === current) {
            dropPeer();
            onDisconnect();
          }
        }, DISCONNECT_GRACE_MS);
      }
    };

    try {
      await current.setRemoteDescription({ type: "offer", sdp });
      await current.setLocalDescription(await current.createAnswer());
      // La respuesta viaja en un solo mensaje, con los candidatos ICE ya incluidos.
      await waitForIceGathering(current);
      if (peer !== current) {
        throw new Error("superseded");
      }
      await desktopApi.invoke("phone-camera:answer", { id, sdp: current.localDescription.sdp });
    } catch (error) {
      if (peer === current) {
        dropPeer();
      }
      desktopApi.invoke("phone-camera:answer", { id, error: String(error?.message || error) }).catch(() => {});
    }
  };

  const unsubscribe = [
    desktopApi.on("phone-camera:offer", handleOffer),
    desktopApi.on("phone-camera:changed", (info) => {
      if (!closed) {
        onInfo(info);
      }
    }),
    desktopApi.on("phone-camera:frame", handleRelayFrame),
    desktopApi.on("phone-camera:command", (message) => {
      if (!closed && relay?.started && (message?.type === "scan" || message?.type === "cancel")) {
        onCommand(message.type);
      }
    })
  ];

  desktopApi
    .invoke("phone-camera:start")
    .then((info) => {
      if (!closed) {
        onInfo(info);
      }
    })
    .catch((error) => {
      if (!closed) {
        onError(error);
      }
    });

  return {
    /** Manda un mensaje al celular; se descarta si no hay canal abierto. */
    send(message) {
      if (relay?.started) {
        desktopApi.invoke("phone-camera:relay-state", message).catch(() => {});
        return;
      }
      if (channel?.readyState === "open") {
        channel.send(JSON.stringify(message));
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      unsubscribe.forEach((off) => off());
      stopRelay();
      dropPeer();
      desktopApi.invoke("phone-camera:stop").catch(() => {});
    }
  };
}
