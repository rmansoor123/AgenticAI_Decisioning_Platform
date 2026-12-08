"""Media fixtures for the b2b scanner integration test (backend/services/trust-safety/__tests__/scanners-b2b.integration.js).

Prints one JSON object to stdout, every value base64 (no data-URL prefix):
  c2paAiJpeg  - the gradient JPEG signed with a C2PA manifest declaring trainedAlgorithmicMedia
                (throwaway self-signed CA + leaf, the Task 4 signing code); validates as Valid, untrusted signer
  plainJpeg   - the same 256x256 gradient, re-encoded twice at quality 75 (no EXIF, no C2PA)
  editedJpeg  - the gradient with EXIF Software=Adobe Photoshop, no camera Make, DateTime before DateTimeOriginal
  passportPng - a white 1000x700 PNG with the ICAO 9303 TD3 specimen MRZ lines (ANNA MARIA ERIKSSON,
                L898902C3, born 1974-08-12, expires 2012-04-15) in a ~36 px monospace font

Run: /opt/anaconda3/bin/python backend/evaluation/tests/fixtures/make_media_fixtures.py
"""
import base64
import datetime
import io
import json
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFont

# ICAO 9303 part 4 TD3 specimen (Utopia passport); all check digits verify.
SPECIMEN_MRZ = (
    "P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<",
    "L898902C36UTO7408122F1204159ZE184226B<<<<<10",
)
MONO_FONTS = ("/System/Library/Fonts/Menlo.ttc", "/System/Library/Fonts/Courier.ttc",
              "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/dejavu/DejaVuSansMono.ttf")


def jpeg(img, q=90, **kw):
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=q, **kw)
    return buf.getvalue()


def gradient():
    x = np.linspace(0, 255, 256)
    arr = np.stack([np.tile(x, (256, 1)), np.tile(x[:, None], (1, 256)), np.full((256, 256), 128)], -1).astype(np.uint8)
    return Image.fromarray(arr)


def plain_jpeg():
    return jpeg(Image.open(io.BytesIO(jpeg(gradient(), 75))), 75)


def edited_jpeg():
    """The gradient with EXIF but no camera Make, Software=Adobe Photoshop and a modification time before the
    original capture time: no_camera_make + editing_software + timestamp_inconsistent puts TS-IMG-SYNTHETIC's
    rules score (0.4) inside the uncertainty band, so the vision judge runs on it."""
    exif = Image.Exif()
    exif[0x0131] = "Adobe Photoshop 25.0"         # Software
    exif[0x0132] = "2024:04:01 10:00:00"          # DateTime (modified)
    exif.get_ifd(0x8769)[0x9003] = "2024:05:01 10:00:00"  # DateTimeOriginal
    return jpeg(gradient(), 90, exif=exif.tobytes())


def signed_ai_jpeg():
    import c2pa
    from cryptography import x509
    from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    def name(cn):
        return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn), x509.NameAttribute(NameOID.ORGANIZATION_NAME, "TestOrg")])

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
    src = io.BytesIO(jpeg(gradient(), 90))
    dst = io.BytesIO()
    c2pa.Builder(manifest).sign(signer, "image/jpeg", src, dst)
    return dst.getvalue()


def mono_font(size=36):
    for path in MONO_FONTS:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)  # Pillow >= 10.1


def passport_png():
    img = Image.new("RGB", (1000, 700), "white")
    draw = ImageDraw.Draw(img)
    font = mono_font(36)
    y = 560
    for line in SPECIMEN_MRZ:
        draw.text((23, y), line, fill="black", font=font)
        y += 52
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def b64(raw):
    return base64.b64encode(raw).decode()


if __name__ == "__main__":
    print(json.dumps({"c2paAiJpeg": b64(signed_ai_jpeg()), "plainJpeg": b64(plain_jpeg()), "editedJpeg": b64(edited_jpeg()), "passportPng": b64(passport_png())}))
