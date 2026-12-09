from safety_lab.__main__ import is_loopback, main


def test_is_loopback():
    assert all(is_loopback(h) for h in ("127.0.0.1", "127.0.0.2", "::1", "localhost"))
    assert not any(is_loopback(h) for h in ("0.0.0.0", "::", "192.168.1.5", "example.com", ""))


def test_refuses_a_non_loopback_host_without_starting():
    calls = []
    assert main(["--host", "0.0.0.0"], run=lambda **kw: calls.append(kw)) == 2
    assert main(["--host", "10.0.0.4"], run=lambda **kw: calls.append(kw)) == 2
    assert calls == []


def test_starts_uvicorn_on_loopback_8300_by_default():
    calls = []
    assert main([], run=lambda **kw: calls.append(kw)) == 0
    assert calls == [{"app": "safety_lab.app:create_app", "factory": True, "host": "127.0.0.1", "port": 8300}]
    calls.clear()
    assert main(["--port", "8301"], run=lambda **kw: calls.append(kw)) == 0
    assert calls[0]["port"] == 8301

