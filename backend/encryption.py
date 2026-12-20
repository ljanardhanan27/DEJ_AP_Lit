"""
Encryption utilities for student data at rest.
Uses Fernet (symmetric encryption) from the cryptography library.
The encryption key is stored in the environment variable ENCRYPTION_KEY.
"""
import logging
import os
from typing import Optional

from cryptography.fernet import Fernet, InvalidToken

logger = logging.getLogger(__name__)


class DecryptionError(Exception):
    """Raised when encrypted data cannot be decrypted. Never contains ciphertext or keys."""


_RAW_ENCRYPTION_KEY = (os.getenv("ENCRYPTION_KEY") or "").strip()
if _RAW_ENCRYPTION_KEY:
    try:
        fernet = Fernet(_RAW_ENCRYPTION_KEY.encode("utf-8"))
    except Exception as exc:
        raise ValueError(
            "Invalid ENCRYPTION_KEY format; expected a valid Fernet key."
        ) from None
else:
    logger.warning(
        "ENCRYPTION_KEY is not set; using an ephemeral key for this process."
    )
    fernet = Fernet(Fernet.generate_key())


def encrypt_value(plaintext: Optional[str]) -> Optional[str]:
    """Encrypt a string value. Returns encrypted string."""
    if plaintext is None:
        return None
    if not isinstance(plaintext, str):
        raise TypeError("encrypt_value expects a string or None")
    return fernet.encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_value(ciphertext: Optional[str]) -> Optional[str]:
    """Decrypt an encrypted string value. Returns plaintext or raises DecryptionError."""
    if ciphertext is None:
        return None
    if not isinstance(ciphertext, str):
        raise DecryptionError("Stored value could not be decrypted.")
    try:
        return fernet.decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except (InvalidToken, UnicodeDecodeError, ValueError, TypeError):
        logger.error("Decryption failed due to invalid token or corrupted data.")
        raise DecryptionError("Stored value could not be decrypted.") from None
