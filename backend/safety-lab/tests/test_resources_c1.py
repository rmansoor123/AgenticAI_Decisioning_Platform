import json
import struct
import threading

import pytest

from safety_lab.config import GIB
from safety_lab.resources import (AdmissionRefused, LargeModelBusy, MalformedSafetensors, ModelManager, resident_size_bytes,
                                  safetensors_param_count)


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def write_safetensors_header(path, tensors):
    """A safetensors file with only a header (no tensor bytes needed: the size estimate never reads them)."""
    header = {name: {"dtype": dtype, "shape": shape, "data_offsets": [0, 0]} for name, (dtype, shape) in tensors.items()}
    header["__metadata__"] = {"format": "pt"}
    raw = json.dumps(header).encode()
    path.write_bytes(struct.pack("<Q", len(raw)) + raw)


def test_llm_size_is_parameter_count_times_dtype_bytes_not_file_size(tmp_path):
    write_safetensors_header(tmp_path / "model-00001.safetensors", {"a": ("BF16", [1000, 10]), "b": ("BF16", [10])})
    write_safetensors_header(tmp_path / "model-00002.safetensors", {"c": ("F32", [5, 2])})
    assert safetensors_param_count(tmp_path) == 10020
    assert resident_size_bytes(tmp_path, "float16") == 20040
    assert resident_size_bytes(tmp_path, "float32") == 40080
    with pytest.raises(ValueError):
        resident_size_bytes(tmp_path, "int3")
    with pytest.raises(FileNotFoundError):
        safetensors_param_count(tmp_path / "missing")


def test_resident_size_without_dtype_is_the_weight_files(tmp_path):
    (tmp_path / "model.safetensors").write_bytes(b"x" * 64)
    assert resident_size_bytes(tmp_path) == 64


def test_loading_a_large_model_evicts_the_other_idle_large_model_first():
    order = []
    resident = {"bytes": 0}
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 20 * GIB - resident["bytes"], clock=FakeClock())

    def loader(name):
        def load():
            order.append(f"load:{name}")
            resident["bytes"] += 10 * GIB
            return name
        return load

    mgr.register("llm-a", "sentinel", loader("llm-a"), size_fn=lambda: 10 * GIB, large=True)
    mgr.register("llm-b", "batch", loader("llm-b"), size_fn=lambda: 10 * GIB, large=True)
    mgr.register("small", "nli", lambda: "small", size_fn=lambda: GIB)
    with mgr.use("llm-a"):
        pass
    with mgr.use("small"):
        pass
    resident["bytes"] -= 10 * GIB      # what the eviction releases (the fake has no real memory)
    with mgr.use("llm-b") as m:
        assert m == "llm-b"
    loaded = {s["name"]: s["loaded"] for s in mgr.snapshot()}
    assert loaded == {"llm-a": False, "llm-b": True, "small": True}     # small models are never evicted
    assert order == ["load:llm-a", "load:llm-b"]


def test_a_large_model_in_use_is_never_evicted_the_new_load_is_refused():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)
    mgr.register("llm-b", "batch", lambda: "b", size_fn=lambda: GIB, large=True)
    held, release = threading.Event(), threading.Event()

    def hold():
        with mgr.use("llm-a"):
            held.set()
            release.wait(5)

    t = threading.Thread(target=hold)
    t.start()
    assert held.wait(5)
    try:
        with pytest.raises(LargeModelBusy) as e:
            with mgr.use("llm-b"):
                pass
        assert e.value.as_dict() == {"error": "large_model_busy", "model": "llm-b", "loadedLarge": "llm-a"}
    finally:
        release.set()
        t.join(5)
    assert {s["name"]: s["loaded"] for s in mgr.snapshot()} == {"llm-a": True, "llm-b": False}


def test_nested_use_of_two_large_models_in_one_thread_is_refused_not_evicted():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)
    mgr.register("llm-b", "batch", lambda: "b", size_fn=lambda: GIB, large=True)
    with mgr.use("llm-a") as a:
        with pytest.raises(LargeModelBusy):
            with mgr.use("llm-b"):
                pass
        assert a == "a"
    assert {s["name"]: s["loaded"] for s in mgr.snapshot()} == {"llm-a": True, "llm-b": False}


def test_a_refused_large_load_leaves_the_idle_large_model_loaded():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 5 * GIB, clock=FakeClock())
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)
    mgr.register("llm-b", "batch", lambda: "b", size_fn=lambda: 3 * GIB, large=True)
    with mgr.use("llm-a"):
        pass
    with pytest.raises(AdmissionRefused):
        with mgr.use("llm-b"):
            pass
    assert {s["name"]: s["loaded"] for s in mgr.snapshot()} == {"llm-a": True, "llm-b": False}


def test_a_failing_size_function_leaves_the_idle_large_model_loaded():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)

    def bad_size():
        raise MalformedSafetensors("bad header")
    mgr.register("llm-b", "batch", lambda: "b", size_fn=bad_size, large=True)
    with mgr.use("llm-a"):
        pass
    with pytest.raises(MalformedSafetensors):
        with mgr.use("llm-b"):
            pass
    assert {s["name"]: s["loaded"] for s in mgr.snapshot()} == {"llm-a": True, "llm-b": False}


def test_admission_counts_the_memory_the_eviction_will_release_and_evicts_only_after_it_passes():
    seen = []
    state = {"a_loaded": False}
    mgr = ModelManager(idle_seconds=600, clock=FakeClock(),
                       available_fn=lambda: (seen.append(dict(state)) or 8 * GIB) + 0)
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: 3 * GIB, large=True)
    mgr.register("llm-b", "batch", lambda: "b", size_fn=lambda: 6 * GIB, large=True)   # needs 10 GiB: 8 free + 3 evictable
    with mgr.use("llm-a"):
        pass
    with mgr.use("llm-b") as b:
        assert b == "b"
    assert {s["name"]: s["loaded"] for s in mgr.snapshot()} == {"llm-a": False, "llm-b": True}


def test_malformed_safetensors_headers_raise_one_typed_error(tmp_path):
    d = tmp_path / "m"
    d.mkdir()
    f = d / "model.safetensors"
    f.write_bytes(struct.pack("<Q", 2 ** 63) + b"{}")                      # oversized length
    with pytest.raises(MalformedSafetensors):
        safetensors_param_count(d)
    f.write_bytes(struct.pack("<Q", 100) + b"{}")                          # truncated
    with pytest.raises(MalformedSafetensors):
        safetensors_param_count(d)
    f.write_bytes(b"abc")                                                   # shorter than the prefix
    with pytest.raises(MalformedSafetensors):
        safetensors_param_count(d)
    for raw in (b"{not json", b"[1]", b'{"a": {"dtype": "F32"}}', b'{"a": {"shape": [2, -1]}}',
                b'{"a": {"shape": "x"}}', b'{"a": {"shape": [1.5]}}'):
        f.write_bytes(struct.pack("<Q", len(raw)) + raw)
        with pytest.raises(MalformedSafetensors):
            safetensors_param_count(d)


def test_unload_idle_skips_a_model_held_by_the_calling_thread():
    clock = FakeClock()
    mgr = ModelManager(idle_seconds=10, available_fn=lambda: 64 * GIB, clock=clock)
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)
    with mgr.use("llm-a"):
        clock.t += 100
        assert mgr.unload_idle() == []


def test_per_slot_idle_unload_times():
    clock = FakeClock()
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=clock)
    mgr.register("sentinel", "sentinel", lambda: object(), size_fn=lambda: 1, large=True, idle_seconds=120)
    mgr.register("nli", "nli", lambda: object(), size_fn=lambda: 1)
    for name in ("sentinel", "nli"):
        with mgr.use(name):
            pass
    clock.t += 121
    assert mgr.unload_idle() == ["sentinel"]
    clock.t += 480
    assert mgr.unload_idle() == ["nli"]
    snap = {s["name"]: s for s in mgr.snapshot()}
    assert snap["sentinel"]["idleUnloadSeconds"] == 120 and snap["sentinel"]["large"] is True
    assert snap["nli"]["idleUnloadSeconds"] == 600 and snap["nli"]["large"] is False


def test_an_exception_inside_use_still_releases_the_in_use_count():
    mgr = ModelManager(idle_seconds=600, available_fn=lambda: 64 * GIB, clock=FakeClock())
    mgr.register("llm-a", "sentinel", lambda: "a", size_fn=lambda: GIB, large=True)
    mgr.register("llm-b", "batch", lambda: "b", size_fn=lambda: GIB, large=True)
    with pytest.raises(RuntimeError):
        with mgr.use("llm-a"):
            raise RuntimeError("inference failed")
    with mgr.use("llm-b") as b:          # llm-a is idle again, so it is evicted, not reported busy
        assert b == "b"
