"""Before the held-out run counts as an attempt (plan K5 Task 7): is there memory for every batch that will be scored, and with what is it scored?
Asks as score_page_probe.py does, with the same prompts and the same guard; tokenizer and file headers are read, no weight is loaded.
Usage (from backend/safety-lab, by held-out.js): python <this file> --input IN.jsonl --output OUT.json
Input rows {batch, text}, may be none; the output, a new file, names the versions. Exit 3: admission refused. No text is printed."""
import argparse
import json
import os
import platform
import sys
from importlib.metadata import version

sys.path.insert(0, os.getcwd())          # safety_lab: a script finds its own folder only


def required_bytes(extractor, texts):
    from safety_lab.page_probe import page_layouts, page_windows
    windows = [w for t in texts for w in page_windows(t)[0]]
    return extractor.layouts_admission_bytes(page_layouts(extractor.tokenizer, windows))


def main(argv=None, *, available_fn=None, open_fn=None):
    from safety_lab.page_probe import open_extractor
    from safety_lab.resources import AdmissionRefused, admit, available_memory_bytes, pick_device
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    args = p.parse_args(argv)
    batches = {}
    with open(args.input, encoding="utf-8", newline="\n") as f:
        for line in f:
            row = json.loads(line)
            batches.setdefault(row["batch"], []).append(row["text"])
    if batches:
        extractor = (open_fn or open_extractor)(pick_device())
        try:
            admit("held-out", max(required_bytes(extractor, texts) for texts in batches.values()), available_fn=available_fn or available_memory_bytes)
        except AdmissionRefused as e:
            print(json.dumps(e.as_dict()), flush=True)
            return 3
    with open(args.output, "x", encoding="utf-8") as f:
        json.dump({"python": platform.python_version(), "torch": version("torch"), "transformers": version("transformers")}, f)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
