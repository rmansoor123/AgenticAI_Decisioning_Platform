import logging

from fastapi.testclient import TestClient

from safety_lab.app import create_app
from safety_lab.config import GIB


def client(tmp_path, available=64 * GIB):
    app = create_app(models_root=tmp_path, device="cpu", available_fn=lambda: available, warm=False, background=False)
    return TestClient(app)


def test_health_reports_device_memory_and_no_models(tmp_path):
    body = client(tmp_path).get("/health").json()
    assert body["status"] == "ok" and body["service"] == "safety-lab"
    assert body["device"] == "cpu" and body["mpsMemoryFraction"] is None
    assert body["memory"]["availableBytes"] == 64 * GIB
    assert body["idleUnloadSeconds"] >= 30


def test_admission_check_dry_run(tmp_path):
    c = client(tmp_path, available=6 * GIB)
    assert c.post("/admission/check", json={"sizeBytes": GIB}).json()["admitted"] is True
    refused = c.post("/admission/check", json={"sizeBytes": 10 ** 15}).json()
    assert refused["admitted"] is False and refused["error"] == "admission_refused"
    assert c.post("/admission/check", json={"sizeBytes": 0}).status_code == 422


def test_sweep_survives_an_unload_idle_failure():
    import asyncio

    from safety_lab.app import sweep_forever

    class Flaky:
        calls = 0

        def unload_idle(self):
            Flaky.calls += 1
            if Flaky.calls == 1:
                raise RuntimeError("boom")
            return ["m"] if Flaky.calls == 2 else []

    async def run():
        task = asyncio.create_task(sweep_forever(Flaky(), 0.01))
        await asyncio.sleep(0.2)
        alive = not task.done()
        task.cancel()
        return alive

    assert asyncio.run(run()) is True
    assert Flaky.calls >= 3


def test_create_app_warns_when_the_admin_token_is_unset(tmp_path, caplog):
    from safety_lab.app import create_app
    with caplog.at_level(logging.WARNING, logger="safety-lab"):
        create_app(models_root=tmp_path, device="cpu", available_fn=lambda: 64 * GIB, warm=False, background=False, admin_token="")
    assert any("SAFETY_ADMIN_TOKEN" in r.getMessage() for r in caplog.records)
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="safety-lab"):
        create_app(models_root=tmp_path, device="cpu", available_fn=lambda: 64 * GIB, warm=False, background=False, admin_token="secret-x")
    assert not any("SAFETY_ADMIN_TOKEN" in r.getMessage() for r in caplog.records)
    assert not any("secret-x" in r.getMessage() for r in caplog.records)
