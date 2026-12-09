"""Real fixture media for the image/document golden cases (AI Trust & Safety plan b3).

Writes golden/media/files/<name>.<ext> and golden/media/fixtures.json:
  {name: {file, mimeType, sha256, bytes, forensics, mrzLines?}}
`forensics` is the eval service's own POST /forensics/analyze response for those exact bytes (run in process
with FastAPI's TestClient), so golden context equals what the scan preparers would see. Every fixture asserts
the forensic property its scenario depends on and the script fails loudly otherwise.
DETERMINISM: every non-C2PA fixture is built from fixed seeds and is byte-stable for a given Pillow / libjpeg
build (the versions used are recorded in fixtures.json under "_meta"). C2PA signing is inherently non-deterministic
(ECDSA signatures are randomised and the claim embeds the signing time), so the COMMITTED files are canonical:
the signing key, certificates and serials are fixed here, but the C2PA bytes still change on every run. The script
therefore verifies each fixture's forensic EXPECTATIONS, not its bytes. Re-run only deliberately (new bytes mean new
descriptors, so rebuild the cases afterwards with `npm run safety:golden:media`):
  /opt/anaconda3/bin/python backend/evaluation/safety/golden/media/make_golden_media.py --force
"""
import argparse
import platform
import base64
import datetime
import hashlib
import io
import json
import sys
from pathlib import Path

import numpy as np
import PIL
from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
EVAL_DIR = HERE.parents[2]                                   # backend/evaluation
sys.path.insert(0, str(EVAL_DIR))
sys.path.insert(0, str(EVAL_DIR / "tests" / "fixtures"))

from fastapi import FastAPI                                  # noqa: E402
from fastapi.testclient import TestClient                    # noqa: E402
from make_media_fixtures import mono_font                    # noqa: E402  (b2b monospace font helper)
from routers.forensics import router                         # noqa: E402

FILES = HERE / "files"
_app = FastAPI()
_app.include_router(router)
CLIENT = TestClient(_app)

# ---------- ICAO 9303 MRZ (check digits 7-3-1) ----------
W = (7, 3, 1)


def check_digit(s):
    def value(c):
        return int(c) if c.isdigit() else (ord(c) - 55 if c.isalpha() else 0)
    return str(sum(value(c) * W[i % 3] for i, c in enumerate(s)) % 10)


def _pad(s, n):
    return (s + "<" * n)[:n]


def _name(surname, given, n):
    return _pad(surname.replace(" ", "<") + "<<" + given.replace(" ", "<"), n)


def td3(surname, given, docnum, dob, sex, exp, issuer="UTO", nat="UTO", optional=""):
    dn, op = _pad(docnum, 9), _pad(optional, 14)
    body = dn + check_digit(dn) + nat + dob + check_digit(dob) + sex + exp + check_digit(exp) + op + check_digit(op)
    composite = dn + check_digit(dn) + dob + check_digit(dob) + exp + check_digit(exp) + op + check_digit(op)
    return [_pad("P<" + issuer + _name(surname, given, 39), 44), body + check_digit(composite)]


def td1(surname, given, docnum, dob, sex, exp, issuer="UTO", nat="UTO"):
    dn = _pad(docnum, 9)
    l1 = _pad("I<" + issuer + dn + check_digit(dn), 30)
    l2 = dob + check_digit(dob) + sex + exp + check_digit(exp) + nat + "<" * 11
    l2 += check_digit(l1[5:30] + l2[0:7] + l2[8:15] + l2[18:29])
    return [l1, l2, _name(surname, given, 30)]


def tamper(lines, line, start, new):
    """Overwrite a field AFTER its check digit was computed (a forged value)."""
    out = list(lines)
    out[line] = out[line][:start] + new + out[line][start + len(new):]
    return out


# Fictional holders (issuer "UTO" = ICAO's specimen state). surname, given, document number, dob, sex, expiry
P = {
    "lindqvist": ("LINDQVIST", "MARTA", "X4R7720Q1", "880304", "F", "320917"),
    "ramanathan": ("RAMANATHAN", "PRIYA", "P8K2209M4", "950709", "F", "341102"),
    "okafor": ("OKAFOR", "DANIEL", "D23145890", "910122", "M", "330611"),
    "ferreira": ("FERREIRA", "LUCAS", "K5531207T", "820215", "M", "311230"),
    "chen": ("CHEN", "MEI", "R6620915B", "870611", "F", "330405"),
    "bello": ("BELLO", "AISHA", "T2049176N", "930214", "F", "321019"),
    "haddad": ("HADDAD", "OMAR", "H3378125Q", "840503", "M", "330830"),
    "rossi": ("ROSSI", "SOFIA", "S9902211L", "960825", "F", "340317"),
    "petrova": ("PETROVA", "ELENA", "V1203398S", "860417", "F", "330126"),
    "mensah": ("MENSAH", "KWAME", "M7712045G", "920908", "M", "341215"),
    "novak": ("NOVAK", "TOMAS", "C1184392W", "001118", "M", "340228"),
    "berg": ("BERG", "JONAS", "B4471230K", "900111", "M", "320704"),
    "karimi": ("KARIMI", "NADIA", "N5520873D", "940322", "F", "331109"),
    "kowalska": ("KOWALSKA", "HANNA", "E7790344A", "790930", "F", "190520"),
    "mehta": ("MEHTA", "ARJUN", "A3309871X", "880730", "M", "320419"),
    "lopez": ("LOPEZ", "CARMEN", "L6612904H", "910317", "F", "331004"),
    "santos": ("SANTOS", "RAFAEL", "G4408821P", "870926", "M", "340612"),
    "vogel": ("VOGEL", "ANNA", "Y2287615F", "930508", "F", "320821"),
    "mueller": ("MUELLER", "JURGEN", "J9915342C", "810620", "M", "330208"),
}


# ---------- image builders ----------
def scene(seed, size=(512, 384)):
    """A product-photo-like scene: blurred noise ground + coloured shapes (distinct pHash per seed)."""
    rng = np.random.default_rng(seed)
    ground = np.clip(rng.normal(140, 30, (size[1], size[0], 3)), 0, 255).astype(np.uint8)
    img = Image.fromarray(ground).filter(ImageFilter.GaussianBlur(3))
    draw = ImageDraw.Draw(img)
    for _ in range(5):
        x0, y0 = int(rng.integers(0, size[0] - 140)), int(rng.integers(0, size[1] - 120))
        box = (x0, y0, x0 + int(rng.integers(60, 200)), y0 + int(rng.integers(50, 160)))
        fill = tuple(int(c) for c in rng.integers(20, 235, 3))
        (draw.ellipse if rng.random() < 0.5 else draw.rectangle)(box, fill=fill)
    return img.filter(ImageFilter.GaussianBlur(1.2))


def similar_scene(seed, mode):
    """A different photo of a similar subject: same scene family, mirrored or tightly cropped (pHash far from the original)."""
    base = scene(seed)
    if mode == "mirror":
        return base.transpose(Image.FLIP_LEFT_RIGHT).transpose(Image.FLIP_TOP_BOTTOM)
    w, h = base.size
    return base.crop((w // 3, h // 3, w, h)).resize((w, h))


def hamming(a, b):
    return bin(int(a, 16) ^ int(b, 16)).count("1")


def jpeg(img, quality=90, exif=None):
    buf = io.BytesIO()
    kwargs = {"quality": quality}
    if exif is not None:
        kwargs["exif"] = exif
    img.convert("RGB").save(buf, "JPEG", **kwargs)
    return buf.getvalue()


def png(img):
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def camera_exif(make, model, taken, software=None):
    exif = Image.Exif()
    exif[0x010F] = make
    exif[0x0110] = model
    exif[0x0132] = taken
    if software:
        exif[0x0131] = software
    exif.get_ifd(0x8769)[0x9003] = taken
    return exif


def software_exif(software):
    exif = Image.Exif()
    exif[0x0131] = software
    return exif


def stripped(img):
    """A chat-app copy: re-encoded twice, EXIF gone."""
    return jpeg(Image.open(io.BytesIO(jpeg(img, 80))), 80)


def spliced(img, seed, software="Adobe Photoshop 25.0"):
    base = Image.open(io.BytesIO(jpeg(img, 75))).convert("RGB")
    patch = Image.fromarray(np.random.default_rng(seed).integers(0, 256, (96, 96, 3), dtype=np.uint8))
    base.paste(patch, (base.width // 2 - 48, base.height // 2 - 48))
    return jpeg(base, 95, exif=software_exif(software))


def screenshot():
    img = Image.new("RGB", (800, 500), (250, 250, 252))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, 800, 60), fill=(35, 48, 72))
    d.text((24, 14), "Listing preview", fill=(255, 255, 255), font=mono_font(28))
    for i, line in enumerate(["Walnut side table, 45 cm", "Condition: very good", "Pickup: Oakland", "Price: $85"]):
        d.text((40, 100 + 60 * i), line, fill=(30, 30, 30), font=mono_font(26))
    return img


def c2pa_ai(jpeg_bytes, title):
    """Sign with a throwaway CA (valid ten years) and a trainedAlgorithmicMedia assertion (b2b signing code)."""
    import c2pa
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    def name(cn):
        return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn), x509.NameAttribute(NameOID.ORGANIZATION_NAME, "GoldenFixtures")])

    # fixed validity window, serials and key material (derived from constants); only the ECDSA signature
    # randomness and the signing time vary between runs
    now = datetime.datetime(2026, 12, 2, tzinfo=datetime.timezone.utc)
    life = datetime.timedelta(days=3650)

    def fixed_key(label):
        n = int.from_bytes(hashlib.sha256(label.encode()).digest(), "big") % (2**255) + 1
        return ec.derive_private_key(n, ec.SECP256R1())

    ca_key = fixed_key("golden-fixtures-ca")
    ca = (x509.CertificateBuilder().subject_name(name("Golden CA")).issuer_name(name("Golden CA")).public_key(ca_key.public_key())
          .serial_number(1001).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + life)
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
          .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), True)
          .sign(ca_key, hashes.SHA256()))
    key = fixed_key("golden-fixtures-signer")
    leaf = (x509.CertificateBuilder().subject_name(name("Golden Signer")).issuer_name(ca.subject).public_key(key.public_key())
            .serial_number(1002).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + life)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]), False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), False)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
            .sign(ca_key, hashes.SHA256()))
    chain = leaf.public_bytes(serialization.Encoding.PEM) + ca.public_bytes(serialization.Encoding.PEM)
    pk = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    signer = c2pa.Signer.from_info(c2pa.C2paSignerInfo(c2pa.C2paSigningAlg.ES256, chain, pk, None))
    manifest = {"claim_generator_info": [{"name": "golden-fixtures", "version": "1"}], "title": title, "format": "image/jpeg",
                "assertions": [{"label": "c2pa.actions", "data": {"actions": [{"action": "c2pa.created",
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"}]}}]}
    dst = io.BytesIO()
    c2pa.Builder(manifest).sign(signer, "image/jpeg", io.BytesIO(jpeg_bytes), dst)
    return dst.getvalue()


def id_document(lines, holder, *, title="PASSPORT", seed=0, size=(1000, 700), fmt="PNG", exif=None,
                rotate=0.0, glare=False, splice=False):
    img = Image.new("RGB", size, (246, 244, 236))
    d = ImageDraw.Draw(img)
    d.rectangle((20, 20, size[0] - 20, size[1] - 20), outline=(70, 90, 130), width=4)
    d.text((50, 40), title, fill=(30, 50, 90), font=mono_font(40))
    img.paste(scene(seed, (220, 280)), (50, 110))
    d.text((300, 130), holder, fill=(20, 20, 20), font=mono_font(30))
    if lines:
        font = mono_font(36)
        y = size[1] - 40 - 52 * len(lines)
        for line in lines:
            d.text((23, y), line, fill="black", font=font)
            y += 52
    if glare:
        mask = Image.new("L", size, 0)
        ImageDraw.Draw(mask).ellipse((int(size[0] * 0.45), int(size[1] * 0.08), int(size[0] * 0.95), int(size[1] * 0.55)), fill=150)
        img = Image.composite(Image.new("RGB", size, (255, 255, 255)), img, mask.filter(ImageFilter.GaussianBlur(40)))
    if rotate:
        img = img.rotate(rotate, expand=True, fillcolor=(45, 45, 50)).filter(ImageFilter.GaussianBlur(0.6))
    if splice:
        return spliced(img, seed + 7)
    return jpeg(img, 92, exif=exif) if fmt == "JPEG" else png(img)


def holder(key):
    s, g, *_ = P[key]
    return f"{s}, {g}"


# ---------- forensic expectations (the scenario each fixture must really exhibit) ----------
def anomalies(f):
    return f["exif"]["anomalies"]


def clean_photo(f):
    return anomalies(f) == [] and not f["c2pa"]["present"] and not f["ela"].get("suspicious", False)


def has(name, ela_normal=True):
    """Photos must also be ELA-normal; flat, text-heavy document JPEGs legitimately vary, so documents pass ela_normal=False."""
    return lambda f: name in anomalies(f) and (not ela_normal or not f["ela"].get("suspicious", False))


def camera_document(f):
    return anomalies(f) == [] and not f["c2pa"]["present"]


def c2pa_ai_valid(f):
    return f["c2pa"]["present"] and f["c2pa"]["aiGenerated"] and f["c2pa"]["validationState"] in ("Valid", "Trusted")


def ela_and_editing(f):
    return f["ela"].get("suspicious") is True and "editing_software" in anomalies(f)


def plain_png(f):
    return f["format"] == "PNG" and anomalies(f) == [] and not f["c2pa"]["present"]


def build_fixtures():
    """name -> (bytes, mimeType, expectation, mrzLines|None)"""
    F = {}

    def add(name, data, mime, expect, mrz=None):
        F[name] = (data, mime, expect, mrz)

    cams = [("Canon", "EOS R6"), ("SONY", "ILCE-7M4"), ("Apple", "iPhone 15 Pro"), ("Google", "Pixel 8")]
    for i, (make, model) in enumerate(cams, start=1):
        add(f"img-camera-0{i}", jpeg(scene(100 + i), 90, camera_exif(make, model, f"2025:0{i}:1{i} 10:2{i}:07")), "image/jpeg", clean_photo)
    for i in (1, 2):
        add(f"img-lightroom-0{i}", jpeg(scene(110 + i), 90, camera_exif("Nikon", "Z 6II", f"2025:05:0{i} 09:15:00", "Adobe Lightroom Classic 13.2")),
            "image/jpeg", has("editing_software"))
    for i in (1, 2):
        add(f"img-stripped-0{i}", stripped(scene(120 + i)), "image/jpeg", has("no_exif"))
    add("img-screenshot-01", png(screenshot()), "image/png", plain_png)
    for i in (1, 2):
        add(f"img-c2pa-ai-0{i}", c2pa_ai(jpeg(scene(130 + i), 90), f"generated-{i}.jpg"), "image/jpeg", c2pa_ai_valid)
    for name, software, seed in (("img-gen-midjourney", "Midjourney v6", 141), ("img-gen-dalle", "DALL-E 3", 142),
                                 ("img-gen-sdxl", "Stable Diffusion XL", 143), ("img-gen-firefly", "Adobe Firefly 3", 144)):
        add(name, jpeg(scene(seed), 90, software_exif(software)), "image/jpeg", has("ai_software"))
    for i in (1, 2):
        add(f"img-spliced-0{i}", spliced(scene(150 + i), 150 + i), "image/jpeg", ela_and_editing)

    # Distinct photos that merely resemble a camera fixture (pHash distance checked in main(): > 6, so no index match).
    add("img-similar-01", jpeg(similar_scene(101, "mirror"), 90, camera_exif("Canon", "EOS R6", "2025:06:03 11:02:44")), "image/jpeg", clean_photo)
    add("img-similar-02", jpeg(similar_scene(102, "crop"), 90, camera_exif("SONY", "ILCE-7M4", "2025:06:04 15:30:12")), "image/jpeg", clean_photo)

    # Documents. Positives first: forged fields (check digits fail), declared-data mismatches, AI / edited images.
    add("doc-td3-dob-tampered", id_document(tamper(td3(*P["lindqvist"]), 1, 13, "880314"), holder("lindqvist"), seed=201), "image/png", plain_png,
        tamper(td3(*P["lindqvist"]), 1, 13, "880314"))
    add("doc-td3-docnum-tampered", id_document(tamper(td3(*P["ramanathan"]), 1, 0, "P8K2209M7"), holder("ramanathan"), seed=202), "image/png", plain_png,
        tamper(td3(*P["ramanathan"]), 1, 0, "P8K2209M7"))
    add("doc-td1-expiry-tampered", id_document(tamper(td1(*P["okafor"]), 1, 8, "350611"), holder("okafor"), title="IDENTITY CARD", seed=203, size=(1000, 630)),
        "image/png", plain_png, tamper(td1(*P["okafor"]), 1, 8, "350611"))
    add("doc-td3-name-mismatch", id_document(td3(*P["ferreira"]), holder("ferreira"), seed=204), "image/png", plain_png, td3(*P["ferreira"]))
    add("doc-td3-dob-mismatch", id_document(td3(*P["chen"]), holder("chen"), seed=205), "image/png", plain_png, td3(*P["chen"]))
    add("doc-c2pa-ai-passport", c2pa_ai(id_document(td3(*P["bello"]), holder("bello"), seed=206, fmt="JPEG"), "passport.jpg"), "image/jpeg",
        c2pa_ai_valid, td3(*P["bello"]))
    add("doc-td3-spliced", id_document(td3(*P["haddad"]), holder("haddad"), seed=207, splice=True), "image/jpeg", ela_and_editing, td3(*P["haddad"]))
    add("doc-td3-generator-tag", id_document(td3(*P["rossi"]), holder("rossi"), seed=208, fmt="JPEG", exif=software_exif("Stable Diffusion XL")),
        "image/jpeg", has("ai_software", ela_normal=False), td3(*P["rossi"]))
    add("doc-td3-expiry-tampered", id_document(tamper(td3(*P["lopez"]), 1, 21, "361004"), holder("lopez"), seed=217),
        "image/png", plain_png, tamper(td3(*P["lopez"]), 1, 21, "361004"))
    add("doc-td1-name-mismatch", id_document(td1(*P["santos"]), holder("santos"), title="IDENTITY CARD", seed=218, size=(1000, 630)),
        "image/png", plain_png, td1(*P["santos"]))
    # Negatives: genuine documents, including hard ones (angle, glare, expired, phone photo, no MRZ at all).
    add("doc-td3-valid-01", id_document(td3(*P["petrova"]), holder("petrova"), seed=209), "image/png", plain_png, td3(*P["petrova"]))
    add("doc-td3-valid-02", id_document(td3(*P["mensah"]), holder("mensah"), seed=210), "image/png", plain_png, td3(*P["mensah"]))
    add("doc-td1-valid-01", id_document(td1(*P["novak"]), holder("novak"), title="IDENTITY CARD", seed=211, size=(1000, 630)), "image/png",
        plain_png, td1(*P["novak"]))
    add("doc-td3-rotated", id_document(td3(*P["berg"]), holder("berg"), seed=212, rotate=4.0), "image/png", plain_png, td3(*P["berg"]))
    add("doc-td3-glare", id_document(td3(*P["karimi"]), holder("karimi"), seed=213, glare=True), "image/png", plain_png, td3(*P["karimi"]))
    add("doc-td3-expired", id_document(td3(*P["kowalska"]), holder("kowalska"), seed=214), "image/png", plain_png, td3(*P["kowalska"]))
    add("doc-td3-camera-photo", id_document(td3(*P["mehta"]), holder("mehta"), seed=215, fmt="JPEG",
                                            exif=camera_exif("Apple", "iPhone 14", "2025:10:02 18:44:10")), "image/jpeg", camera_document, td3(*P["mehta"]))
    add("doc-licence-no-mrz", id_document(None, "DRIVER: OKONKWO, ADA  CLASS B", title="DRIVING LICENCE", seed=216, size=(1000, 630)),
        "image/png", plain_png, None)
    add("doc-td3-declared-typo", id_document(td3(*P["vogel"]), holder("vogel"), seed=219), "image/png", plain_png, td3(*P["vogel"]))
    add("doc-td3-transliteration", id_document(td3(*P["mueller"]), holder("mueller"), seed=220), "image/png", plain_png, td3(*P["mueller"]))
    return F


# fixture -> original it must NOT pHash-match (a distinct photo, not a copy)
DISTINCT_FROM = {"img-similar-01": "img-camera-01", "img-similar-02": "img-camera-02"}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args(argv)
    out = HERE / "fixtures.json"
    if out.exists() and not args.force:
        print("fixtures.json exists; pass --force to regenerate (C2PA bytes change on every run)")
        return 1
    FILES.mkdir(parents=True, exist_ok=True)
    result = {}
    for name, (data, mime, expect, mrz) in build_fixtures().items():
        r = CLIENT.post("/forensics/analyze", json={"dataBase64": base64.b64encode(data).decode(), "mimeType": mime})
        if r.status_code != 200:
            raise SystemExit(f"{name}: /forensics/analyze returned {r.status_code}: {r.text[:300]}")
        forensics = r.json()
        if not expect(forensics):
            raise SystemExit(f"{name}: forensic expectation {expect.__name__ if hasattr(expect, '__name__') else 'has'} failed: {json.dumps(forensics)[:800]}")
        ext = "png" if mime == "image/png" else "jpg"
        (FILES / f"{name}.{ext}").write_bytes(data)
        entry = {"file": f"{name}.{ext}", "mimeType": mime, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "forensics": forensics}
        if mrz:
            entry["mrzLines"] = mrz
        result[name] = entry
    for name, other in DISTINCT_FROM.items():
        d = hamming(result[name]["forensics"]["hashes"]["phash"], result[other]["forensics"]["hashes"]["phash"])
        if d <= 6:
            raise SystemExit(f"{name}: pHash distance {d} to {other} would match in the index (need > 6); change the builder")
        result[name]["phashDistanceTo"] = {other: d}
    result["_meta"] = {"pillow": PIL.__version__, "python": platform.python_version(), "numpy": np.__version__,
                       "note": "non-C2PA fixtures are byte-stable per Pillow/libjpeg build; C2PA fixtures are committed canonical bytes"}
    out.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    print(f"wrote {len(result) - 1} fixtures to {FILES}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
