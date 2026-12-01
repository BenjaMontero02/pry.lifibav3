from app.services import adaface_service, face_index_service


def _reset_backend(monkeypatch):
    monkeypatch.setattr(face_index_service, "EMBEDDING_BACKEND", None)
    monkeypatch.setattr(face_index_service, "_embedding_backend_fallback", None)
    monkeypatch.delenv("LIFIBA_EMBEDDING_BACKEND", raising=False)


def test_adaface_falls_back_when_session_does_not_load(monkeypatch, capsys):
    _reset_backend(monkeypatch)
    monkeypatch.setattr(adaface_service, "is_available", lambda: True)
    monkeypatch.setattr(adaface_service, "session_ok", lambda: False)
    monkeypatch.setattr(adaface_service, "session_error", lambda: "onnx roto")

    assert face_index_service.get_embedding_backend() == "insightface"
    assert face_index_service.get_embedding_backend_fallback() == "onnx roto"
    assert face_index_service.get_face_model_name() == "antelopev2+flip"
    assert "AVISO: AdaFace no disponible (onnx roto)" in capsys.readouterr().err


def test_adaface_is_used_when_session_loads(monkeypatch):
    _reset_backend(monkeypatch)
    monkeypatch.setattr(adaface_service, "is_available", lambda: True)
    monkeypatch.setattr(adaface_service, "session_ok", lambda: True)

    assert face_index_service.get_embedding_backend() == "adaface"
    assert face_index_service.get_embedding_backend_fallback() is None


def test_adaface_prefers_coreml_on_macos(monkeypatch):
    monkeypatch.delenv("LIFIBA_ADAFACE_PROVIDER", raising=False)
    monkeypatch.setattr(adaface_service.sys, "platform", "darwin")
    providers = adaface_service._requested_providers(
        ["CoreMLExecutionProvider", "CPUExecutionProvider"]
    )
    assert providers[0][0] == "CoreMLExecutionProvider"
    assert providers[-1] == "CPUExecutionProvider"


def test_adaface_uses_cpu_off_macos_or_when_forced(monkeypatch):
    available = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
    monkeypatch.setattr(adaface_service.sys, "platform", "win32")
    assert adaface_service._requested_providers(available) == ["CPUExecutionProvider"]

    monkeypatch.setattr(adaface_service.sys, "platform", "darwin")
    monkeypatch.setenv("LIFIBA_ADAFACE_PROVIDER", "cpu")
    assert adaface_service._requested_providers(available) == ["CPUExecutionProvider"]
    monkeypatch.delenv("LIFIBA_ADAFACE_PROVIDER")
    assert adaface_service._requested_providers(["CPUExecutionProvider"]) == ["CPUExecutionProvider"]
