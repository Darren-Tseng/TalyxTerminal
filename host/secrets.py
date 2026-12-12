"""Modules' secrets (API keys) in the macOS Keychain or Windows Credential Manager, one namespace per data root and
module.

Values never reach logs, errors or files. The same key name under another data root is another secret.
"""

from __future__ import annotations

import ctypes
import hashlib
import sys
import uuid
import warnings
from pathlib import Path

from talyx_sdk.errors import ContractError
from talyx_sdk.i18n import t

MAX_BYTES = 2560
NOT_FOUND = 1168
SERVICE = "TALYX"
KEYCHAIN_NOT_FOUND = -25300
KEYCHAIN_DUPLICATE = -25299


class MemorySecrets:
    """For tests and machines without Credential Manager: kept in memory only."""

    def __init__(self):
        self.values: dict[str, str] = {}

    def read(self, target: str) -> str | None:
        return self.values.get(target)

    def write(self, target: str, value: str | None) -> None:
        if value is None:
            self.values.pop(target, None)
        else:
            self.values[target] = value


class CredentialSecrets:
    def __init__(self):
        from ctypes import wintypes

        class Credential(ctypes.Structure):
            _fields_ = [("Flags", wintypes.DWORD), ("Type", wintypes.DWORD), ("TargetName", wintypes.LPWSTR),
                        ("Comment", wintypes.LPWSTR), ("LastWritten", wintypes.FILETIME),
                        ("CredentialBlobSize", wintypes.DWORD), ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                        ("Persist", wintypes.DWORD), ("AttributeCount", wintypes.DWORD),
                        ("Attributes", ctypes.c_void_p), ("TargetAlias", wintypes.LPWSTR),
                        ("UserName", wintypes.LPWSTR)]

        self.Credential = Credential
        self.api = ctypes.WinDLL("Advapi32.dll", use_last_error=True)
        self.api.CredWriteW.argtypes = (ctypes.POINTER(Credential), wintypes.DWORD)
        self.api.CredReadW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                       ctypes.POINTER(ctypes.POINTER(Credential)))
        self.api.CredDeleteW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD)
        self.api.CredFree.argtypes = (ctypes.c_void_p,)

    def read(self, target: str) -> str | None:
        pointer = ctypes.POINTER(self.Credential)()
        if not self.api.CredReadW(target, 1, 0, ctypes.byref(pointer)):
            if ctypes.get_last_error() == NOT_FOUND:
                return None
            raise ContractError("secret_store_failed", t("Windows Credential Manager could not be read"))
        try:
            item = pointer.contents
            return ctypes.string_at(item.CredentialBlob, item.CredentialBlobSize).decode("utf-8")
        finally:
            self.api.CredFree(pointer)

    def write(self, target: str, value: str | None) -> None:
        if value is None:
            if not self.api.CredDeleteW(target, 1, 0) and ctypes.get_last_error() != NOT_FOUND:
                raise ContractError("secret_store_failed", t("Windows Credential Manager could not delete the key"))
            return
        blob = value.encode("utf-8")
        if not blob or len(blob) > MAX_BYTES:
            raise ContractError("invalid_input", t("A secret is 1 to {MAX_BYTES} bytes", MAX_BYTES=MAX_BYTES))
        buffer = ctypes.create_string_buffer(blob)
        item = self.Credential()
        item.Type, item.TargetName, item.Persist, item.UserName = 1, target, 2, "TALYX"
        item.CredentialBlobSize = len(blob)
        item.CredentialBlob = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte))
        if not self.api.CredWriteW(ctypes.byref(item), 0):
            raise ContractError("secret_store_failed", t("Windows Credential Manager could not store the key"))


class _KeychainUnavailable(Exception):
    """The macOS Keychain cannot be reached from this process (no PyObjC, or the OS denies access)."""

    def __init__(self, reason: str, status: int | None = None):
        super().__init__(reason)
        self.status = status


def _security_module():
    """The PyObjC Security framework; ImportError when this Python has no PyObjC."""
    import Security

    return Security


class KeychainSecrets:
    """macOS Keychain generic-password items: service TALYX, the target as the login (one item per target)."""

    def __init__(self):
        security = _security_module()
        self._add = security.SecItemAdd
        self._copy = security.SecItemCopyMatching
        self._delete = security.SecItemDelete
        self._update = security.SecItemUpdate
        self._class = security.kSecClass
        self._generic_password = security.kSecClassGenericPassword
        self._service = security.kSecAttrService
        self._login = security.kSecAttrAccount
        self._value_data = security.kSecValueData
        self._return_data = security.kSecReturnData
        self._match_limit = security.kSecMatchLimit
        self._match_limit_one = security.kSecMatchLimitOne

    def _query(self, target: str) -> dict:
        return {self._class: self._generic_password, self._service: SERVICE, self._login: target}

    @staticmethod
    def _blob(value: str) -> bytes:
        blob = value.encode("utf-8")
        if not blob or len(blob) > MAX_BYTES:
            raise ContractError("invalid_input", t("A secret is 1 to {MAX_BYTES} bytes", MAX_BYTES=MAX_BYTES))
        return blob

    def check_access(self) -> None:
        """Raise _KeychainUnavailable when reading a definitely absent item is refused (no value is involved)."""
        query = self._query(f"__availability-check__/{uuid.uuid4().hex}")
        query[self._return_data] = True
        query[self._match_limit] = self._match_limit_one
        try:
            status, _ = self._copy(query, None)
        except Exception:
            raise _KeychainUnavailable("the Security framework could not search the Keychain") from None
        if status not in (0, KEYCHAIN_NOT_FOUND):
            raise _KeychainUnavailable(f"the Keychain refused access with OSStatus {status}", status)

    def read(self, target: str) -> str | None:
        query = self._query(target)
        query[self._return_data] = True
        query[self._match_limit] = self._match_limit_one
        try:
            status, data = self._copy(query, None)
        except Exception:
            raise ContractError("secret_store_failed", t("The macOS Keychain could not read the key")) from None
        if status == KEYCHAIN_NOT_FOUND:
            return None
        if status != 0:
            raise ContractError("secret_store_failed", t("The macOS Keychain could not read the key")) from None
        try:
            return bytes(data).decode("utf-8")
        except (TypeError, UnicodeDecodeError):
            raise ContractError("secret_store_failed",
                                t("The macOS Keychain item does not hold UTF-8 text")) from None

    def write(self, target: str, value: str | None) -> None:
        query = self._query(target)
        if value is None:
            try:
                status = self._delete(query)
            except Exception:
                raise ContractError("secret_store_failed",
                                    t("The macOS Keychain could not delete the key")) from None
            if status not in (0, KEYCHAIN_NOT_FOUND):
                raise ContractError("secret_store_failed",
                                    t("The macOS Keychain could not delete the key")) from None
            return
        attributes = {self._value_data: self._blob(value)}
        try:
            status = self._update(query, attributes)
        except Exception:
            raise ContractError("secret_store_failed", t("The macOS Keychain could not store the key")) from None
        if status == KEYCHAIN_NOT_FOUND:
            try:
                status, _ = self._add({**query, **attributes}, None)
            except Exception:
                raise ContractError("secret_store_failed",
                                    t("The macOS Keychain could not store the key")) from None
            if status == KEYCHAIN_DUPLICATE:
                # Another writer added the same target between the update and the add: update it again.
                try:
                    status = self._update(query, attributes)
                except Exception:
                    raise ContractError("secret_store_failed",
                                        t("The macOS Keychain could not store the key")) from None
        if status != 0:
            raise ContractError("secret_store_failed", t("The macOS Keychain could not store the key")) from None


def _default_store():
    """The platform's store: the macOS Keychain when this process can reach it, memory otherwise."""
    if sys.platform == "win32":
        return CredentialSecrets()
    if sys.platform == "darwin":
        try:
            store = KeychainSecrets()
            store.check_access()
            return store
        except (ImportError, OSError, _KeychainUnavailable) as exc:
            warnings.warn(
                f"The macOS Keychain is unavailable ({exc}); secrets are kept in memory only until TALYX restarts",
                RuntimeWarning, stacklevel=3)
            return MemorySecrets()
    return MemorySecrets()


class Secrets:
    def __init__(self, data_root: Path, store=None):
        self.prefix = "TALYX/" + hashlib.sha256(str(data_root.resolve()).lower().encode()).hexdigest()[:12]
        self.store = store if store is not None else _default_store()

    def target(self, module: str, key: str) -> str:
        return f"{self.prefix}/{module}/{key}"

    def read(self, module: str, key: str) -> str | None:
        return self.store.read(self.target(module, key))

    def write(self, module: str, key: str, value: str | None) -> None:
        self.store.write(self.target(module, key), value)
