"""El aviso de progreso del indexado no puede quedar mudo por minutos."""

import pytest

from app.actions import index_photos


@pytest.fixture
def emitted(monkeypatch):
    events = []
    clock = {"now": 1000.0}
    monkeypatch.setattr(index_photos, "write_progress_event", lambda _id, payload: events.append(payload))
    monkeypatch.setattr(index_photos.time, "monotonic", lambda: clock["now"])
    monkeypatch.setattr(index_photos, "_last_progress_emit_at", None)
    return events, clock


def _process(processed, total, status="indexed"):
    index_photos._write_photo_progress("req", processed, total, f"/fotos/{processed}.jpg", status)


def test_fotos_lentas_avisan_cada_foto(emitted):
    events, clock = emitted
    # 5 segundos por foto (24 MP con deteccion precisa): antes solo avisaba la 1 y la 25.
    for processed in range(1, 11):
        _process(processed, 274)
        clock["now"] += 5.0

    assert [event["processed"] for event in events] == list(range(1, 11))


def test_fotos_rapidas_no_inundan_de_avisos(emitted):
    events, clock = emitted
    # 10 ms por foto: 300 fotos en 3 segundos.
    for processed in range(1, 301):
        _process(processed, 300)
        clock["now"] += 0.01

    processed_seen = [event["processed"] for event in events]
    assert processed_seen[0] == 1
    assert processed_seen[-1] == 300
    assert len(processed_seen) < 30


def test_los_errores_se_avisan_siempre(emitted):
    events, _clock = emitted
    _process(1, 274)
    _process(2, 274, status="error")
    _process(3, 274, status="unreadable")

    assert [event["processed"] for event in events] == [1, 2, 3]
