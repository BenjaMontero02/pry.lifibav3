import { useMemo, useState } from "react";
import qrcode from "qrcode-generator";

const QR_MARGIN_MODULES = 3;

// QR como SVG propio (sin innerHTML): un solo path con un cuadrado por modulo oscuro.
function QrCode({ value }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) {
        if (qr.isDark(row, column)) {
          d += `M${column},${row}h1v1h-1z`;
        }
      }
    }
    return { size: count, path: d };
  }, [value]);

  const total = size + QR_MARGIN_MODULES * 2;
  return (
    <svg
      className="phone-camera-qr"
      viewBox={`${-QR_MARGIN_MODULES} ${-QR_MARGIN_MODULES} ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="Codigo QR para conectar el celular"
    >
      <rect x={-QR_MARGIN_MODULES} y={-QR_MARGIN_MODULES} width={total} height={total} fill="#FFFFFF" />
      <path d={path} fill="#000000" />
    </svg>
  );
}

/**
 * Lo que se ve en lugar del video mientras ningun celular esta conectado:
 * el QR y los pasos para conectarlo.
 */
export default function PhoneCameraPanel({ phoneCamera, onOpenNetworkSettings }) {
  const [preferredAddress, setPreferredAddress] = useState("");
  const { urls, error, problem } = phoneCamera;

  if (error) {
    return (
      <div className="phone-camera-panel">
        <p className="status status-error" role="alert">
          {error}
        </p>
      </div>
    );
  }

  if (urls.length === 0) {
    return (
      <div className="phone-camera-panel">
        <p className="phone-camera-title">Esta computadora no esta conectada a ninguna red</p>
        <p className="meta">
          Conectala a la misma Wi-Fi que el celular, o al hotspot del celular (Compartir Internet). El codigo QR
          aparece solo cuando haya red.
        </p>
      </div>
    );
  }

  const selected = urls.find((entry) => entry.address === preferredAddress) || urls[0];

  return (
    <div className="phone-camera-panel">
      {problem === "local-network-blocked" ? (
        <div className="phone-camera-problem" role="alert">
          <p className="phone-camera-title">El sistema esta bloqueando la conexion con el celular</p>
          <p>
            El celular llego a esta computadora, pero macOS no deja responderle. En Ajustes del Sistema &gt;
            Privacidad y seguridad &gt; Red local, habilita esta aplicacion (o la terminal desde la que la
            abriste) y volve a abrirla.
          </p>
          <button type="button" className="btn btn-secondary btn-compact" onClick={onOpenNetworkSettings}>
            Abrir Ajustes de Red local
          </button>
        </div>
      ) : null}
      <QrCode value={selected.url} />
      <div className="phone-camera-steps">
        <p className="phone-camera-title">Usar un celular como camara</p>
        <ol>
          <li>Conecta el celular a la misma red que esta computadora (o esta computadora al hotspot del celular).</li>
          <li>Escanea el codigo con la camara del celular y abri el enlace.</li>
          <li>
            Si avisa que la conexion no es privada, toca "Mostrar detalles" o "Avanzado" y despues "Visitar el
            sitio" o "Continuar".
          </li>
          <li>Permiti el uso de la camara. El video aparece aca solo.</li>
        </ol>
        {urls.length > 1 ? (
          <label className="phone-camera-network">
            <span className="field-label">Red</span>
            <select
              className="scan-select"
              value={selected.address}
              onChange={(event) => setPreferredAddress(event.target.value)}
              name="phoneCameraNetwork"
            >
              {urls.map((entry) => (
                <option key={entry.address} value={entry.address}>
                  {entry.address} ({entry.name})
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <p className="meta-mono phone-camera-url">{`https://${selected.address}:${new URL(selected.url).port}`}</p>
      </div>
    </div>
  );
}
