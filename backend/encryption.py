"""
Encryption utilities for student data at rest.
Uses Fernet (symmetric encryption) from the cryptography library.
The encryption key is stored in the environment variable ENCRYPTION_KEY.
"""
import os
from cryptography.fernet import Fernet

_ENCRYPTION_KEY = os.getenv("ENCRYPTION_KEY")
if not _ENCRYPTION_KEY:
    # Generate a key if none provided — in production, set this in .env
    _ENCRYPTION_KEY = Fernet.generate_key().decode()

fernet = Fernet(_ENCRYPTION_KEY.encode() if isinstance(_ENCRYPTION_KEY, str) else _ENCRYPTION_KEY)


def encrypt_value(plaintext: str) -> str:
    """Encrypt a string value. Returns encrypted string."""
    if plaintext is None:
        return None
    return fernet.encrypt(plaintext.encode()).decode()


def decrypt_value(ciphertext: str) -> str:
    """Decrypt an encrypted string value. Returns plaintext."""
    if ciphertext is None:
        return None
    return fernet.decrypt(ciphertext.encode()).decode()