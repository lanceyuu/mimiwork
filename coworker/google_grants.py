"""Protect Gmail and Google Drive grants without storing keys beside secrets.json.

Windows DPAPI binds each encrypted grant to the signed-in user. On macOS and
Linux, a random AES key lives in the user's login keychain or Secret Service.
Background account checks must never unlock a vault or prompt the user.
"""

from __future__ import annotations

import base64
import json
import os
import sys
from contextlib import closing
from typing import Any

_SERVICE = "com.mimiwork.desktop.google-grants.v1"
_ENVELOPE = "_google_grant_v1"
_FIELDS = frozenset({"access_token", "refresh_token"})
_WINDOWS = sys.platform == "win32"
UNLOCK_MESSAGE = "Unlock your computer’s secure storage and try again."


class VaultUnavailable(RuntimeError):
    def __init__(self) -> None:
        super().__init__(UNLOCK_MESSAGE)


def _mac_key(create: bool) -> bytes:
    import Security as sec
    from Foundation import NSData

    query = {
        sec.kSecClass: sec.kSecClassGenericPassword,
        sec.kSecAttrService: _SERVICE,
        sec.kSecAttrAccount: "MimiWork",
        sec.kSecUseAuthenticationUI: sec.kSecUseAuthenticationUIFail,
    }
    lookup = {**query, sec.kSecReturnData: True}
    status, data = sec.SecItemCopyMatching(lookup, None)
    if status == sec.errSecItemNotFound and create:
        # With no default keychain, SecItemAdd can open macOS's keychain
        # setup dialog even when authentication prompts are disabled.
        status, keychain = sec.SecKeychainCopyDefault(None)
        if status != sec.errSecSuccess or keychain is None:
            raise VaultUnavailable()
        key = os.urandom(32)
        status, _ = sec.SecItemAdd(
            {**query, sec.kSecValueData: NSData.dataWithBytes_length_(key, len(key))}, None
        )
        # A concurrent launch may have created the key. Never replace it.
        if status in (sec.errSecSuccess, sec.errSecDuplicateItem):
            status, data = sec.SecItemCopyMatching(lookup, None)
    if status != sec.errSecSuccess:
        raise VaultUnavailable()
    return bytes(data)


def _linux_key(create: bool) -> bytes:
    from secretstorage import dbus_init
    from secretstorage.collection import get_collection_by_alias
    from secretstorage.defines import SS_PREFIX
    from secretstorage.util import format_secret, open_session

    with closing(dbus_init()) as bus:
        # get_default_collection() may prompt to create a missing keyring.
        collection = get_collection_by_alias(bus, "default")
        collection.ensure_not_locked()
        attributes = {"application": _SERVICE}
        items = list(collection.search_items(attributes))
        if not items and create:
            # Collection.create_item() would execute an interactive prompt if
            # one is returned. Issue the same D-Bus request and decline it.
            properties = {
                SS_PREFIX + "Item.Label": ("s", "MimiWork Google connections"),
                SS_PREFIX + "Item.Attributes": ("a{ss}", attributes),
            }
            secret = format_secret(open_session(bus), os.urandom(32), "application/octet-stream")
            path, prompt = collection._collection.call(
                "CreateItem", "a{sv}(oayays)b", properties, secret, False
            )
            if path == "/" or prompt != "/":
                raise VaultUnavailable()
            items = list(collection.search_items(attributes))
        if len(items) != 1:
            raise VaultUnavailable()
        return items[0].get_secret()


def _key(create: bool) -> bytes:
    if sys.platform == "darwin":
        key = _mac_key(create)
    elif sys.platform == "linux":
        key = _linux_key(create)
    else:
        raise VaultUnavailable()
    if len(key) != 32:
        raise VaultUnavailable()
    return key


def _dpapi(data: bytes, context: bytes, encrypt: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]

    source = ctypes.create_string_buffer(data)
    entropy = ctypes.create_string_buffer(context)
    payload = Blob(len(data), ctypes.addressof(source))
    extra = Blob(len(context), ctypes.addressof(entropy))
    result = Blob()
    api = ctypes.windll.crypt32
    operation = api.CryptProtectData if encrypt else api.CryptUnprotectData
    # CRYPTPROTECT_UI_FORBIDDEN only. Do not allow machine-wide decryption.
    if not operation(
        ctypes.byref(payload), None, ctypes.byref(extra), None, None, 1, ctypes.byref(result)
    ):
        raise VaultUnavailable()
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(result.data))


def _crypt(profile: str, data: bytes, *, encrypt: bool) -> bytes:
    # Binding the ciphertext to the account also prevents swapping grants
    # between connectors. A profile rename must decrypt and re-seal.
    context = f"{_SERVICE}:{profile}".encode()
    if _WINDOWS:
        return _dpapi(data, context, encrypt)

    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    cipher = AESGCM(_key(create=encrypt))
    if encrypt:
        nonce = os.urandom(12)
        return nonce + cipher.encrypt(nonce, data, context)
    return cipher.decrypt(data[:12], data[12:], context)


def _google(profile: str) -> bool:
    connector, _, account = profile.partition(":")
    return connector in {"gmail", "google_drive"} and (
        account == "default" or account.startswith("account:")
    )


def legacy(profile: str, data: dict[str, Any]) -> bool:
    return _google(profile) and _ENVELOPE not in data and not _FIELDS.isdisjoint(data)


def has_grant(data: dict[str, Any]) -> bool:
    return _ENVELOPE in data or not _FIELDS.isdisjoint(data)


def seal(profile: str, data: dict[str, Any]) -> dict[str, Any]:
    if not _google(profile):
        return data
    # Never write an incomplete view over credentials that are temporarily locked.
    if data.get("vault_locked") or _ENVELOPE in data:
        raise VaultUnavailable()
    if _FIELDS.isdisjoint(data):
        return data
    metadata = dict(data)
    grant = {name: metadata.pop(name) for name in _FIELDS if name in metadata}
    try:
        protected = _crypt(profile, json.dumps(grant).encode(), encrypt=True)
        metadata[_ENVELOPE] = base64.b64encode(protected).decode("ascii")
    except Exception:
        # OS diagnostics may include request data. Keep it out of logs and UI.
        raise VaultUnavailable() from None
    return metadata


def unseal(profile: str, data: dict[str, Any]) -> dict[str, Any]:
    if not _google(profile) or _ENVELOPE not in data:
        return data
    metadata = dict(data)
    try:
        protected = base64.b64decode(metadata.pop(_ENVELOPE), validate=True)
        grant = json.loads(_crypt(profile, protected, encrypt=False))
        if not _FIELDS.isdisjoint(metadata) or not grant or not _FIELDS.issuperset(grant):
            raise VaultUnavailable()
        return {**metadata, **grant}
    except Exception:
        raise VaultUnavailable() from None


def locked_view(data: dict[str, Any]) -> dict[str, Any]:
    """Keep the account visible, including its privacy settings, until unlocked."""
    metadata = {k: v for k, v in data.items() if k != _ENVELOPE and k not in _FIELDS}
    return {**metadata, "enabled": False, "needs_reauth": True, "vault_locked": True}
