import base64, datetime, io, json
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from routers.forensics import router

app = FastAPI(); app.include_router(router)
client = TestClient(app)

def b64(raw): return base64.b64encode(raw).decode()
def jpeg(img, q=90, **kw):
    buf = io.BytesIO(); img.save(buf, "JPEG", quality=q, **kw); return buf.getvalue()
def gradient():
    x = np.linspace(0, 255, 256)
    arr = np.stack([np.tile(x, (256, 1)), np.tile(x[:, None], (1, 256)), np.full((256, 256), 128)], -1).astype(np.uint8)
    return Image.fromarray(arr)
def post(raw, mime="image/jpeg"):
    return client.post("/forensics/analyze", json={"dataBase64": b64(raw), "mimeType": mime})

def test_clean_jpeg_without_exif():
    raw = jpeg(Image.open(io.BytesIO(jpeg(gradient(), 75))), 75)
    r = post(raw); assert r.status_code == 200
    body = r.json()
    assert body["format"] == "JPEG" and body["width"] == 256
    assert "no_exif" in body["exif"]["anomalies"]
    assert body["ela"]["computed"] is True and body["ela"]["suspicious"] is False
    assert len(body["hashes"]["phash"]) == 16 and len(body["hashes"]["dhash"]) == 16
    assert body["c2pa"]["present"] is False

def test_spliced_jpeg_is_ela_suspicious():
    img = Image.open(io.BytesIO(jpeg(gradient(), 75))).convert("RGB")
    patch = Image.fromarray(np.random.default_rng(7).integers(0, 256, (64, 64, 3), dtype=np.uint8))
    img.paste(patch, (96, 96))
    body = post(jpeg(img, 95)).json()
    assert body["ela"]["suspicious"] is True
    assert body["ela"]["blockRatio"] >= 3.0

def test_editing_software_and_timestamp_anomalies():
    exif = Image.Exif()
    exif[0x010F] = "Canon"; exif[0x0110] = "EOS R5"
    exif[0x0131] = "Adobe Photoshop 25.0"; exif[0x0132] = "2024:12:31 09:00:00"
    exif.get_ifd(0x8769)[0x9003] = "2025:01:01 10:00:00"
    body = post(jpeg(gradient(), 90, exif=exif)).json()
    assert body["exif"]["make"] == "Canon"
    assert "editing_software" in body["exif"]["anomalies"]
    assert "timestamp_inconsistent" in body["exif"]["anomalies"]

def test_ai_software_tag():
    exif = Image.Exif(); exif[0x0131] = "Midjourney v6"
    body = post(jpeg(gradient(), 90, exif=exif)).json()
    assert "ai_software" in body["exif"]["anomalies"]

def test_png_skips_ela():
    buf = io.BytesIO(); gradient().save(buf, "PNG")
    body = post(buf.getvalue(), "image/png").json()
    assert body["ela"] == {"computed": False, "reason": "not_jpeg"}

def shapes():
    # structured image: a smooth gradient has almost no DCT energy, so its pHash bits are noise
    from PIL import ImageDraw, ImageFilter
    im = Image.new("RGB", (256, 256), (40, 60, 90)); d = ImageDraw.Draw(im)
    d.ellipse((30, 40, 150, 170), fill=(220, 180, 40)); d.rectangle((140, 120, 240, 230), fill=(30, 160, 90))
    d.polygon([(10, 240), (90, 140), (120, 250)], fill=(200, 50, 50))
    return im.filter(ImageFilter.GaussianBlur(1.5))

def test_identical_images_share_phash_and_resave_is_close():
    import imagehash
    a = post(jpeg(shapes(), 90)).json()["hashes"]["phash"]
    b = post(jpeg(shapes(), 60)).json()["hashes"]["phash"]
    assert imagehash.hex_to_hash(a) - imagehash.hex_to_hash(b) <= 4

def test_rejects_bad_input():
    assert client.post("/forensics/analyze", json={"dataBase64": "!!!", "mimeType": "image/jpeg"}).status_code == 400
    assert client.post("/forensics/analyze", json={"dataBase64": b64(b"GIF89a"), "mimeType": "image/gif"}).status_code == 415
    assert post(b"not an image").status_code == 400

def _signed_ai_jpeg():
    import c2pa
    from cryptography import x509
    from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    def name(cn): return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn), x509.NameAttribute(NameOID.ORGANIZATION_NAME, "TestOrg")])
    now = datetime.datetime.now(datetime.timezone.utc)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca = (x509.CertificateBuilder().subject_name(name("Test CA")).issuer_name(name("Test CA")).public_key(ca_key.public_key())
          .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
          .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), True)
          .sign(ca_key, hashes.SHA256()))
    key = ec.generate_private_key(ec.SECP256R1())
    leaf = (x509.CertificateBuilder().subject_name(name("Test Signer")).issuer_name(ca.subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]), False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), False)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
            .sign(ca_key, hashes.SHA256()))
    chain = leaf.public_bytes(serialization.Encoding.PEM) + ca.public_bytes(serialization.Encoding.PEM)
    pk = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    signer = c2pa.Signer.from_info(c2pa.C2paSignerInfo(c2pa.C2paSigningAlg.ES256, chain, pk, None))
    manifest = {"claim_generator_info": [{"name": "b2b-test", "version": "1"}], "title": "gen.jpg", "format": "image/jpeg",
                "assertions": [{"label": "c2pa.actions", "data": {"actions": [{"action": "c2pa.created",
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"}]}}]}
    src = io.BytesIO(jpeg(gradient(), 90)); dst = io.BytesIO()
    c2pa.Builder(manifest).sign(signer, "image/jpeg", src, dst)
    return dst.getvalue()

def test_c2pa_ai_generated_manifest():
    body = post(_signed_ai_jpeg()).json()
    assert body["c2pa"]["present"] is True
    assert body["c2pa"]["aiGenerated"] is True
    assert body["c2pa"]["validationState"] in ("Valid", "Trusted")
    assert "signingCredential.untrusted" in body["c2pa"]["issues"]

def test_rejects_oversized_pixel_count():
    buf = io.BytesIO(); Image.new("1", (6500, 6400)).save(buf, "PNG")
    assert post(buf.getvalue(), "image/png").status_code == 413

def test_rejects_decoded_format_mismatch():
    buf = io.BytesIO(); gradient().save(buf, "GIF")
    assert post(buf.getvalue(), "image/jpeg").status_code == 415
    buf = io.BytesIO(); gradient().save(buf, "PNG")
    assert post(buf.getvalue(), "image/jpeg").status_code == 415

def test_mpo_jpeg_is_treated_as_jpeg():
    buf = io.BytesIO(); gradient().save(buf, "MPO", save_all=True, append_images=[gradient()])
    assert Image.open(io.BytesIO(buf.getvalue())).format == "MPO"
    body = post(buf.getvalue()).json()
    assert body["format"] == "JPEG" and body["ela"]["computed"] is True
    assert len(body["hashes"]["phash"]) == 16 and "no_exif" in body["exif"]["anomalies"]


def test_bad_env_values_fall_back_to_defaults(monkeypatch, capsys):
    import importlib
    import routers.forensics as forensics
    monkeypatch.setenv("FORENSICS_ELA_RATIO", "three")
    monkeypatch.setenv("FORENSICS_ELA_MIN_BLOCK", "nan")
    monkeypatch.setenv("FORENSICS_MAX_BYTES", "8MB")
    try:
        importlib.reload(forensics)
        assert forensics.ELA_RATIO == 3.0
        assert forensics.ELA_MIN_BLOCK == 4.0
        assert forensics.MAX_BYTES == 8 * 1024 * 1024
        out = capsys.readouterr().out
        for name in ("FORENSICS_ELA_RATIO", "FORENSICS_ELA_MIN_BLOCK", "FORENSICS_MAX_BYTES"):
            assert f"invalid {name}" in out
        monkeypatch.setenv("FORENSICS_ELA_RATIO", "2.5")
        importlib.reload(forensics)
        assert forensics.ELA_RATIO == 2.5
    finally:
        monkeypatch.undo()
        importlib.reload(forensics)
