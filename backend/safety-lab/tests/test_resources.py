import pytest

from safety_lab.config import ADMISSION_HEADROOM_BYTES, GIB, env_number
from safety_lab.resources import AdmissionRefused, ModelManager, admit, weights_size_bytes


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_admission_requires_model_size_plus_4_gib():
    assert ADMISSION_HEADROOM_BYTES == 4 * GIB
    ok = admit("m", 1 * GIB, available_fn=lambda: 5 * GIB)
    assert ok["requiredBytes"] == 5 * GIB
    with pytest.raises(AdmissionRefused) as e:
        admit("m", 1 * GIB, available_fn=lambda: 5 * GIB - 1)
    body = e.value.as_dict()
    assert body["error"] == "admission_refused" and body["model"] == "m"
    assert body["requiredBytes"] == 5 * GIB and body["availableBytes"] == 5 * GIB - 1


def test_refuses_an_oversized_load_and_never_calls_the_loader():
    calls = []
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 8 * GIB, clock=FakeClock())
    mgr.register("huge", "test", loader=lambda: calls.append(1) or object(), size_fn=lambda: 16 * GIB)
    with pytest.raises(AdmissionRefused):
        with mgr.use("huge"):
            pass
    assert calls == []
    assert mgr.snapshot()[0]["loaded"] is False


def test_lazy_load_reuse_and_idle_unload():
    clock = FakeClock()
    loads = []
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=clock)
    mgr.register("m", "test", loader=lambda: loads.append(1) or {"model": len(loads)}, size_fn=lambda: GIB)
    with mgr.use("m") as m1:
        assert m1 == {"model": 1}
    with mgr.use("m") as m2:
        assert m2 is m1
    assert loads == [1]
    clock.t += 599
    assert mgr.unload_idle() == []
    clock.t += 2
    assert mgr.unload_idle() == ["m"]
    assert mgr.snapshot()[0]["loaded"] is False
    with mgr.use("m") as m3:            # reload goes through admission again
        assert m3 == {"model": 2}


def test_unregister_unloads():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("m", "test", loader=lambda: object(), size_fn=lambda: 1)
    with mgr.use("m"):
        pass
    mgr.unregister("m")
    assert mgr.snapshot() == []
    with pytest.raises(KeyError):
        with mgr.use("m"):
            pass


def test_weights_size_counts_weight_files_only(tmp_path):
    (tmp_path / "model.safetensors").write_bytes(b"x" * 100)
    (tmp_path / "config.json").write_text("{}")
    assert weights_size_bytes(tmp_path) == 100
    with pytest.raises(FileNotFoundError):
        weights_size_bytes(tmp_path / "missing")


def test_env_number_falls_back_on_bad_values(monkeypatch):
    monkeypatch.setenv("X_FRACTION", "abc")
    with pytest.warns(UserWarning):
        assert env_number("X_FRACTION", 0.45, float, minimum=0.05, maximum=1.0) == 0.45
    monkeypatch.setenv("X_FRACTION", "1.5")
    with pytest.warns(UserWarning):
        assert env_number("X_FRACTION", 0.45, float, minimum=0.05, maximum=1.0) == 0.45
    monkeypatch.setenv("X_FRACTION", "0.3")
    assert env_number("X_FRACTION", 0.45, float, minimum=0.05, maximum=1.0) == 0.3


def test_concurrent_cold_loads_cannot_both_pass_admission_against_the_same_free_memory():
    import threading
    state = {"resident": 0, "peak_overlap": 0}
    in_load = threading.Event()
    release = threading.Event()
    free = 9 * GIB
    b_sized = threading.Event()

    def available():
        return free - state["resident"]

    def make_loader():
        def load():
            in_load.set()
            release.wait(2)
            state["resident"] += 3 * GIB       # memory is consumed only once the load completes
            return object()
        return load

    mgr = ModelManager(idle_seconds=600, available_fn=available, clock=FakeClock())
    mgr.register("a", "test", loader=make_loader(), size_fn=lambda: 3 * GIB)
    mgr.register("b", "test", loader=make_loader(), size_fn=lambda: b_sized.set() or 3 * GIB)   # each needs 7 GiB; free is 9
    results = {}

    def run(name):
        try:
            with mgr.use(name):
                results[name] = "loaded"
        except AdmissionRefused:
            results[name] = "refused"

    ta, tb = threading.Thread(target=run, args=("a",)), threading.Thread(target=run, args=("b",))
    ta.start()
    assert in_load.wait(2)
    tb.start()
    b_sized.wait(0.5)          # without the manager-wide lock b reaches admission here, while a is still loading
    release.set()
    ta.join(5)
    tb.join(5)
    assert sorted(results.values()) == ["loaded", "refused"]



def test_use_after_unregister_raises_instead_of_loading_into_an_orphaned_slot():
    loads = []
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("m", "test", loader=lambda: loads.append(1) or object(), size_fn=lambda: 1)
    stale = mgr._slots["m"]
    mgr.unregister("m")
    # simulate a use() that fetched its slot before the unregister and only now takes the slot lock
    mgr._slots["m"] = stale
    stale_use = mgr.use("m")
    with pytest.raises(KeyError):
        with stale_use:
            pass
    assert loads == []
    assert stale.model is None


def test_unload_idle_skips_a_slot_held_by_another_thread():
    import threading
    clock = FakeClock()
    mgr = ModelManager(idle_seconds=10, available_fn=lambda: 64 * GIB, clock=clock)
    mgr.register("m", "test", loader=lambda: object(), size_fn=lambda: 1)
    with mgr.use("m"):
        pass
    clock.t += 100
    held, done = threading.Event(), threading.Event()

    def hold():
        with mgr._slots["m"].lock:
            held.set()
            done.wait(5)

    t = threading.Thread(target=hold)
    t.start()
    assert held.wait(2)
    try:
        assert mgr.unload_idle() == []
        assert mgr.snapshot()[0]["loaded"] is True
    finally:
        done.set()
        t.join(5)
    assert mgr.unload_idle() == ["m"]
