import base64
import os
import sys
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CONTEXT = b"ACC photo one-time key"
def derive(salt):
    token = os.environ["AWS_SECRET_ACCESS_KEY"].encode()
    assert len(token) >= 32
    return HKDF(algorithm=hashes.SHA256(),length=32,salt=salt,info=CONTEXT).derive(token)

if sys.argv[1] == "create":
    key = rsa.generate_private_key(public_exponent=65537,key_size=3072)
    private = key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption())
    public = key.public_key().public_bytes(serialization.Encoding.PEM,serialization.PublicFormat.SubjectPublicKeyInfo)
    salt, nonce = os.urandom(32), os.urandom(12)
    sealed = salt+nonce+AESGCM(derive(salt)).encrypt(nonce,private,CONTEXT)
    path = Path(os.environ["GITHUB_OUTPUT"])
    with path.open("a") as output:
        output.write("sealed="+base64.b64encode(sealed).decode()+"\n")
    print("EPHEMERAL_PUBLIC_KEY",base64.b64encode(public).decode())
else:
    sealed = base64.b64decode(os.environ["SEALED_PRIVATE_KEY"])
    private = AESGCM(derive(sealed[:32])).decrypt(sealed[32:44],sealed[44:],CONTEXT)
    path = Path(os.environ["RUNNER_TEMP"])/"photo-transfer-key.pem"
    path.write_bytes(private)
    path.chmod(0o600)
