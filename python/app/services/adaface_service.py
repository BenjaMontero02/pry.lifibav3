"""Embeddings faciales con AdaFace IR-101 (ONNX) sobre caras detectadas por InsightFace.

AdaFace espera crops BGR 112x112 alineados por landmarks, normalizados a
[-1, 1], en formato NCHW. Las imagenes de cv2 ya estan en BGR.
"""

import os
import sys

import numpy as np
from insightface.utils import face_align

ADAFACE_MODEL_FILENAME = "adaface_ir101_webface12m.onnx"

_session = None
_session_failed = False
_session_error = None


def _resolve_model_path():
    if getattr(sys, "frozen", False):
        bundle_dir = getattr(sys, "_MEIPASS", "")
        return os.path.join(bundle_dir, "adaface_models", ADAFACE_MODEL_FILENAME)
    python_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(python_root, "models", ADAFACE_MODEL_FILENAME)


def is_available():
    return os.path.isfile(_resolve_model_path())


def _requested_providers(available):
    """Proveedores ONNX para AdaFace, en orden de preferencia.

    En macOS se usa CoreML (Neural Engine/GPU de Apple Silicon): medido en un
    M5, ~177 ms -> ~5 ms por cara con coseno 0.9999 contra CPU, asi que los
    embeddings siguen siendo comparables con un indice armado en CPU. CPU queda
    siempre detras: onnxruntime le asigna los nodos que CoreML no soporte.
    El detector SCRFD sigue en CPU: con su entrada dinamica CoreML no lo acelera.
    ``LIFIBA_ADAFACE_PROVIDER=cpu`` fuerza CPU (diagnostico).
    """
    forced = os.environ.get("LIFIBA_ADAFACE_PROVIDER", "").strip().lower()
    if forced != "cpu" and sys.platform == "darwin" and "CoreMLExecutionProvider" in available:
        return [("CoreMLExecutionProvider", {"MLComputeUnits": "ALL"}), "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def _get_session():
    global _session, _session_failed, _session_error
    if _session is not None or _session_failed:
        return _session

    from app.services.face_index_service import redirect_stdout_to_stderr

    model_path = _resolve_model_path()
    try:
        import onnxruntime

        providers = _requested_providers(onnxruntime.get_available_providers())
        with redirect_stdout_to_stderr():
            try:
                _session = onnxruntime.InferenceSession(model_path, providers=providers)
            except Exception as accel_error:
                if providers == ["CPUExecutionProvider"]:
                    raise
                # CoreML no compilo el modelo: se sigue en CPU en vez de perder AdaFace.
                sys.stderr.write(f"AdaFace: CoreML no disponible ({accel_error}); se usa CPU.\n")
                _session = onnxruntime.InferenceSession(
                    model_path, providers=["CPUExecutionProvider"]
                )
    except Exception as error:
        _session_failed = True
        _session_error = f"{type(error).__name__}: {error}"
        sys.stderr.write(f"AdaFace session failed to load ({model_path}): {error}\n")
    return _session


def _quality_from_outputs(outputs):
    """Calidad = promedio de la norma del feature crudo de los dos crops.

    La salida "norm" del ONNX (scripts/convert_adaface_to_onnx.py) es la norma
    antes de normalizar: AdaFace la usa como proxy de calidad de imagen. Un
    modelo sin esa salida (export viejo) da None: calidad desconocida.
    """
    if len(outputs) < 2:
        return None
    norms = np.asarray(outputs[1], dtype=np.float64).reshape(-1)[:2]
    if norms.size == 0 or not np.all(np.isfinite(norms)):
        return None
    return float(norms.mean())


def compute_embedding_with_quality(image_bgr, face):
    """Devuelve ``(embedding, quality)`` para una cara detectada.

    ``embedding`` es el AdaFace L2-normalizado; ``quality`` la norma promedio
    del feature (ver ``_quality_from_outputs``), o None si el modelo no la trae.

    ``face`` es un objeto de insightface con ``kps`` (5 landmarks). Se promedia
    el embedding del crop con el de su espejo horizontal (flip TTA): mas estable
    con caras de perfil o borrosas. Ambos crops van en un solo batch.

    Devuelve ``(None, None)`` si la cara no trae landmarks o el embedding es
    invalido. Si la sesion ONNX no cargo LANZA: devolver None hacia que la foto
    quedara marcada como "sin caras" y nunca se reintentara.
    """
    from app.services.face_index_service import normalize_embedding

    landmarks = getattr(face, "kps", None)
    if landmarks is None:
        return None, None

    session = _get_session()
    if session is None:
        raise RuntimeError(
            "No se pudo cargar el modelo AdaFace ({path}): {error}".format(
                path=_resolve_model_path(), error=_session_error or "error desconocido"
            )
        )

    aligned = face_align.norm_crop(image_bgr, landmark=landmarks, image_size=112)
    crops = np.stack([aligned, aligned[:, ::-1, :]]).astype(np.float32)
    blob = np.ascontiguousarray(np.transpose((crops / 255.0 - 0.5) / 0.5, (0, 3, 1, 2)))

    outputs = session.run(None, {"input": blob})
    embedding = normalize_embedding(outputs[0][0] + outputs[0][1])
    if embedding is None:
        return None, None
    return embedding, _quality_from_outputs(outputs)


def compute_embedding(image_bgr, face):
    """Devuelve solo el embedding AdaFace L2-normalizado (ver compute_embedding_with_quality)."""
    embedding, _quality = compute_embedding_with_quality(image_bgr, face)
    return embedding


def session_ok():
    """True cuando la sesion ONNX de AdaFace carga realmente.

    ``is_available()`` solo mira que el archivo exista; esto ejercita la carga,
    que es lo que hay que verificar sobre un binario ya empaquetado.
    """
    return _get_session() is not None


def session_providers():
    """Proveedores ONNX activos en la sesion de AdaFace ([] si no cargo)."""
    session = _get_session()
    return list(session.get_providers()) if session is not None else []


def session_error():
    """Motivo por el que la sesion no cargo (None si no hubo error o no se intento)."""
    return _session_error
