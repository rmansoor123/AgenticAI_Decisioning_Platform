"""Launcher: `python -m safety_lab [--host 127.0.0.1] [--port 8300]` (run from backend/safety-lab).
The lab has no auth on /classify and /nli (and /classifier/reload only with SAFETY_ADMIN_TOKEN), so it must never
listen beyond the loopback interface: a non-loopback --host is refused (exit 2) before anything starts."""
import argparse
import ipaddress
import sys

APP = "safety_lab.app:create_app"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8300


def is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _uvicorn_run(**kw):
    import uvicorn
    uvicorn.run(**kw)


def main(argv=None, *, run=_uvicorn_run):
    p = argparse.ArgumentParser(prog="python -m safety_lab", description=__doc__)
    p.add_argument("--host", default=DEFAULT_HOST)
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    a = p.parse_args(argv)
    if not is_loopback(a.host):
        print(f"[safety-lab] refusing to listen on {a.host!r}: loopback only (127.0.0.1, ::1 or localhost)", file=sys.stderr)
        return 2
    run(app=APP, factory=True, host=a.host, port=a.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
