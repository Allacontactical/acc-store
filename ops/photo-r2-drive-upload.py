import base64
import hashlib
import io
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from botocore.exceptions import ClientError
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from PIL import Image, ImageOps
from photo_r2_inventory import BUCKET, PUBLIC, KEY, client

EXPECTED = "dbbf7753b809783ed9d72511b0c1ee3e7e55e35571482f851fd7a1585fcb4b0f"
SOURCE = "https://images.prom.ua/7261805536_mislivskij-komplekt-ris.jpg"
CONTEXT = b"ACC verified Drive banner upload 20261211"

def fingerprint(data):
    with Image.open(io.BytesIO(data)) as image:
        pic = ImageOps.exif_transpose(image).convert("RGB")
        return np.asarray(pic.resize((64,64),Image.Resampling.LANCZOS),dtype=np.int16)

def main():
    work = Path(os.environ["RUNNER_TEMP"])
    private = serialization.load_pem_private_key((work/"photo-transfer-key.pem").read_bytes(),password=None)
    encrypted = (work/"photo-transfer.enc").read_bytes()
    length = private.key_size//8
    session = private.decrypt(encrypted[:length],padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()),algorithm=hashes.SHA256(),label=None))
    data = AESGCM(session).decrypt(encrypted[length:length+12],encrypted[length+12:],CONTEXT)
    del private, session
    (work/"photo-transfer-key.pem").unlink()
    assert hashlib.sha256(data).hexdigest() == EXPECTED
    with Image.open(io.BytesIO(data)) as image:
        assert image.format == "JPEG" and image.size == (648,243)
        picture = ImageOps.exif_transpose(image).convert("RGB")
        out = io.BytesIO()
        picture.save(out,"WEBP",lossless=True,method=4,icc_profile=image.info.get("icc_profile"))
        payload = out.getvalue()
    sha = hashlib.sha256(payload).hexdigest()
    pixels = fingerprint(payload)
    assert np.array_equal(pixels,fingerprint(data))
    s3 = client()
    # The successful comparison already covered all older photos. Check copies added since it began.
    cutoff = datetime(2026,12,11,22,26,35,tzinfo=timezone.utc)
    name = "sha256-" + sha + ".webp"
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        for obj in page.get("Contents", []):
            key=obj["Key"]
            if not KEY.fullmatch(key) or obj["LastModified"] < cutoff or not obj["Size"] > 0:
                continue
            with s3.get_object(Bucket=BUCKET,Key=key,IfMatch=obj["ETag"])["Body"] as body:
                existing=body.read()
            if hashlib.sha256(existing).hexdigest() == sha or np.abs(fingerprint(existing)-pixels).mean() < 2.1:
                print("DRIVE_MATCH",json.dumps([SOURCE,PUBLIC+key,"existing_r2"]))
                return
    try:
        s3.put_object(Bucket=BUCKET,Key=name,Body=payload,ContentType="image/webp",
                      CacheControl="public, max-age=31536000, immutable",IfNoneMatch="*",
                      Metadata={"sourceurl":SOURCE,"sha256":sha,"originalsha256":EXPECTED,"origin":"drive"})
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
    with s3.get_object(Bucket=BUCKET,Key=name)["Body"] as body:
        assert hashlib.sha256(body.read()).hexdigest() == sha
    print("DRIVE_MATCH",json.dumps([SOURCE,PUBLIC+name,"drive_lossless"]))
if __name__=="__main__":
    try:
        main()
    except ClientError as error:
        raise SystemExit("Cloudflare R2 " + error.operation_name + ": " + error.response["Error"]["Code"]) from None
