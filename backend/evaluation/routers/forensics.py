"""
Media forensics for trust & safety (spec §5.5): EXIF/metadata anomalies, error-level analysis,
perceptual hashes and C2PA content credentials. Deterministic signals only; fusion happens in Node.

  POST /forensics/analyze  {dataBase64, mimeType} -> signals (no bytes echoed back)
"""
import base64
import binascii
import hashlib
import io
import json
import math
import os
from datetime import datetime, timedelta

import imagehash
import numpy as np
from fastapi import APIRouter, HTTPException
from PIL import ExifTags, Image, ImageChops, UnidentifiedImageError
from pydantic import BaseModel

router = APIRouter(prefix="/forensics", tags=["forensics"])



def _env_number(name, default, cast):
    """A positive, finite number from the environment; a bad value falls back to the default with a warning."""
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = cast(raw)
        if not math.isfinite(value) or value <= 0:
            raise ValueError("must be a positive finite number")
        return value
    except (TypeError, ValueError) as e:
        print(f"[forensics] WARNING: invalid {name}={raw[:40]!r} ({e}); using default {default}")
        return default


MAX_BYTES = _env_number("FORENSICS_MAX_BYTES", 8 * 1024 * 1024, int)
Image.MAX_IMAGE_PIXELS = 40_000_000
ALLOWED_MIME = {"image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WEBP"}
AI_SOURCE_SUFFIXES = ("trainedAlgorithmicMedia", "compositeWithTrainedAlgorithmicMedia", "algorithmicMedia", "compositeSynthetic")
EDITORS = ("photoshop", "gimp", "lightroom", "affinity", "pixelmator", "snapseed", "canva", "picsart", "facetune", "paint.net")
GENERATORS = ("midjourney", "dall-e", "dall·e", "stable diffusion", "firefly", "imagen", "flux", "leonardo", "novelai")
ELA_QUALITY = 90
ELA_BLOCK = 16
ELA_RATIO = _env_number("FORENSICS_ELA_RATIO", 3.0, float)
ELA_MIN_BLOCK = _env_number("FORENSICS_ELA_MIN_BLOCK", 4.0, float)
EXIF_TS = "%Y:%m:%d %H:%M:%S"


class AnalyzeRequest(BaseModel):
    dataBase64: str
    mimeType: str


def _decode(req: AnalyzeRequest) -> bytes:
    if req.mimeType not in ALLOWED_MIME:
        raise HTTPException(status_code=415, detail="unsupported mimeType")
    if len(req.dataBase64) > (MAX_BYTES * 4) // 3 + 8:
        raise HTTPException(status_code=413, detail="image too large")
    try:
        raw = base64.b64decode(req.dataBase64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="invalid base64")
    if len(raw) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="image too large")
    return raw


def _ts(value):
    try:
        return datetime.strptime(str(value).strip(), EXIF_TS)
    except (TypeError, ValueError):
        return None


def exif_signals(img: Image.Image, fmt: str) -> dict:
    exif = img.getexif()
    tags = {ExifTags.TAGS.get(k, str(k)): v for k, v in exif.items()}
    try:
        tags.update({ExifTags.TAGS.get(k, str(k)): v for k, v in exif.get_ifd(0x8769).items()})
    except Exception:
        pass
    make = str(tags.get("Make") or "").strip()[:100]
    model = str(tags.get("Model") or "").strip()[:100]
    software = str(tags.get("Software") or "").strip()[:200]
    dto, dt = tags.get("DateTimeOriginal"), tags.get("DateTime")
    anomalies = []
    present = len(tags) > 0
    if not present and fmt == "JPEG":
        anomalies.append("no_exif")
    if present and not make:
        anomalies.append("no_camera_make")
    sw = software.lower()
    if any(g in sw for g in GENERATORS):
        anomalies.append("ai_software")
    elif any(e in sw for e in EDITORS):
        anomalies.append("editing_software")
    original, modified = _ts(dto), _ts(dt)
    if original and modified and modified < original:
        anomalies.append("timestamp_inconsistent")
    if original and original > datetime.now() + timedelta(days=1):
        anomalies.append("timestamp_future")
    return {"present": present, "make": make or None, "model": model or None, "software": software or None,
            "dateTimeOriginal": str(dto)[:32] if dto else None, "dateTime": str(dt)[:32] if dt else None,
            "anomalies": anomalies}


def ela_signals(img: Image.Image, fmt: str) -> dict:
    if fmt != "JPEG":
        return {"computed": False, "reason": "not_jpeg"}
    rgb = img.convert("RGB")
    buf = io.BytesIO()
    rgb.save(buf, "JPEG", quality=ELA_QUALITY)
    buf.seek(0)
    diff = ImageChops.difference(rgb, Image.open(buf).convert("RGB"))
    arr = np.asarray(diff.convert("L"), dtype=np.float32)
    h, w = arr.shape
    hb, wb = h // ELA_BLOCK, w // ELA_BLOCK
    if hb == 0 or wb == 0:
        return {"computed": False, "reason": "too_small"}
    blocks = arr[: hb * ELA_BLOCK, : wb * ELA_BLOCK].reshape(hb, ELA_BLOCK, wb, ELA_BLOCK).mean(axis=(1, 3))
    mean, mx = float(blocks.mean()), float(blocks.max())
    ratio = mx / (mean + 1.0)
    return {"computed": True, "meanDiff": round(mean, 3), "maxBlockDiff": round(mx, 3), "blockRatio": round(ratio, 3),
            "suspicious": bool(ratio >= ELA_RATIO and mx >= ELA_MIN_BLOCK)}


def c2pa_signals(raw: bytes, mime: str) -> tuple[dict, list]:
    empty = {"present": False, "validationState": None, "aiGenerated": False, "digitalSourceType": None, "claimGenerator": None, "issues": []}
    try:
        import c2pa
        reader = c2pa.Reader(mime, io.BytesIO(raw))
        data = json.loads(reader.json())
    except Exception as err:  # ManifestNotFound is the common, expected case
        name = type(err).__name__
        return empty, ([] if "ManifestNotFound" in name or "NotFound" in name else [f"c2pa:{name}"])
    active = (data.get("manifests") or {}).get(data.get("active_manifest") or "", {})
    source = None
    for assertion in active.get("assertions") or []:
        if not str(assertion.get("label", "")).startswith("c2pa.actions"):
            continue
        for action in (assertion.get("data") or {}).get("actions") or []:
            dst = str(action.get("digitalSourceType") or "")
            if dst.endswith(AI_SOURCE_SUFFIXES):
                source = dst
    gen_info = active.get("claim_generator_info") or []
    generator = (f"{gen_info[0].get('name', '')}/{gen_info[0].get('version', '')}" if gen_info else active.get("claim_generator")) or None
    issues = [str(s.get("code")) for s in (data.get("validation_status") or []) if s.get("code")][:20]
    return ({"present": True, "validationState": data.get("validation_state"), "aiGenerated": source is not None,
             "digitalSourceType": source, "claimGenerator": str(generator)[:120] if generator else None, "issues": issues}, [])


@router.post("/analyze")
def analyze(req: AnalyzeRequest):
    raw = _decode(req)
    try:
        img = Image.open(io.BytesIO(raw))  # header only; pixels decode at load()
        fmt = "JPEG" if img.format == "MPO" else img.format  # MPO = JPEG with an MPF segment
        if fmt not in ALLOWED_MIME.values() or fmt != ALLOWED_MIME[req.mimeType]:
            raise HTTPException(status_code=415, detail="image format does not match mimeType")
        if img.width * img.height > Image.MAX_IMAGE_PIXELS:
            raise HTTPException(status_code=413, detail="image too large")
        img.load()
    except HTTPException:
        raise
    except Image.DecompressionBombError:
        raise HTTPException(status_code=413, detail="image too large")
    except Exception:
        raise HTTPException(status_code=400, detail="undecodable image")
    c2pa_result, errors = c2pa_signals(raw, req.mimeType)
    return {
        "format": fmt, "width": img.width, "height": img.height, "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "exif": exif_signals(img, fmt),
        "ela": ela_signals(img, fmt),
        "hashes": {"phash": str(imagehash.phash(img.convert("RGB"))), "dhash": str(imagehash.dhash(img.convert("RGB")))},
        "c2pa": c2pa_result,
        "errors": errors,
    }
