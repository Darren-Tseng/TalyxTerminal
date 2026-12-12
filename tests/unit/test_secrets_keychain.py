"""macOS Keychain secrets: store wiring, target namespaces, OSStatus mapping, and a real Keychain roundtrip."""

from __future__ import annotations

import sys
import uuid

import pytest
from talyx_sdk.errors import ContractError

import host.secrets as secrets_module
from host.secrets import MAX_BYTES, KeychainSecrets, MemorySecrets, Secrets

# The only OSStatus results that mean "the OS denies this process the Keychain", so the real roundtrip cannot run.
DENIED = {-25308, -25243, -34018}  # errSecInteractionNotAllowed, errSecNoAccessForItem, errSecMissingEntitlement


class RecordingStore:
    """Stands in for a native secret store and remembers what Secrets passed to it."""

    def __init__(self):
        self.reads = []
        self.writes = []

    def read(self, target):
        self.reads.append(target)
        return f"read:{target}"

    def write(self, target, value):
        self.writes.append((target, value))


class FakeSecurity:
    """The PyObjC Security entry points KeychainSecrets uses, with scripted OSStatus results."""

    def __init__(self):
        self.add_status = 0
        self.update_status = -25300
        self.copy_status = -25300
        self.delete_status = 0
        self.copy_data = b""
        self.fail_with = None
        self.calls = []
        self.kSecClass = "class"
        self.kSecClassGenericPassword = "genp"
        self.kSecAttrService = "svce"
        self.kSecAttrAccount = "acct"
        self.kSecValueData = "v_Data"
        self.kSecReturnData = "r_Data"
        self.kSecMatchLimit = "m_Limit"
        self.kSecMatchLimitOne = "m_LimitOne"

    @staticmethod
    def _next(status):
        return status.pop(0) if isinstance(status, list) else status

    def _record(self, kind, query, attributes=None):
        self.calls.append({"kind": kind, "query": dict(query),
                           "attributes": dict(attributes) if attributes is not None else None})
        if self.fail_with == kind:
            raise RuntimeError("the native call failed")

    def last(self, kind):
        return [call for call in self.calls if call["kind"] == kind][-1]

    def kinds(self):
        return [call["kind"] for call in self.calls]

    def SecItemAdd(self, attributes, result):
        self._record("add", attributes)
        return self._next(self.add_status), object()

    def SecItemUpdate(self, query, attributes):
        self._record("update", query, attributes)
        return self._next(self.update_status)

    def SecItemCopyMatching(self, query, result):
        self._record("copy", query)
        status = self._next(self.copy_status)
        return status, self.copy_data if status == 0 else None

    def SecItemDelete(self, query):
        self._record("delete", query)
        return self._next(self.delete_status)


@pytest.fixture
def fake_security(monkeypatch):
    security = FakeSecurity()
    monkeypatch.setattr(secrets_module, "_security_module", lambda: security)
    return security


# --- The store interface Secrets writes and reads through (every platform) -----------------------------------------


def test_secrets_passes_the_same_namespaced_target_to_its_store(tmp_path):
    store = RecordingStore()
    secrets = Secrets(tmp_path / "root", store)
    target = secrets.target("agent", "api_key")

    assert target.startswith("TALYX/")
    assert target == f"{secrets.prefix}/agent/api_key"
    assert secrets.read("agent", "api_key") == f"read:{target}"
    assert store.reads == [target]

    secrets.write("agent", "api_key", "sk-value")
    secrets.write("agent", "api_key", None)
    assert store.writes == [(target, "sk-value"), (target, None)]


def test_data_roots_and_keys_never_share_a_target(tmp_path):
    one = Secrets(tmp_path / "one", RecordingStore())
    two = Secrets(tmp_path / "two", RecordingStore())

    assert one.target("agent", "api_key") != two.target("agent", "api_key")
    assert one.target("agent", "api_key") != one.target("agent", "other_key")
    assert one.target("agent", "api_key") != one.target("market", "api_key")
    assert one.target("agent", "api_key") == one.target("agent", "api_key")


def test_darwin_defaults_to_the_keychain_after_checking_access(monkeypatch, tmp_path):
    made = []

    class FakeKeychainSecrets:
        def __init__(self):
            self.checked = False
            made.append(self)

        def check_access(self):
            self.checked = True

        def read(self, target):
            return None

        def write(self, target, value):
            pass

    monkeypatch.setattr(secrets_module, "KeychainSecrets", FakeKeychainSecrets)
    monkeypatch.setattr(sys, "platform", "darwin")

    store = Secrets(tmp_path).store
    assert len(made) == 1
    assert store is made[0]
    assert store.checked


def test_windows_defaults_to_credential_manager(monkeypatch, tmp_path):
    made = []

    class FakeCredentialSecrets:
        def __init__(self):
            made.append(self)

        def read(self, target):
            return None

        def write(self, target, value):
            pass

    monkeypatch.setattr(secrets_module, "CredentialSecrets", FakeCredentialSecrets)
    monkeypatch.setattr(sys, "platform", "win32")

    store = Secrets(tmp_path).store
    assert len(made) == 1
    assert store is made[0]


def test_other_systems_default_to_memory(monkeypatch, tmp_path):
    def native_store_not_used(*args, **kwargs):
        raise AssertionError("only macOS and Windows have a native secret store")

    monkeypatch.setattr(secrets_module, "KeychainSecrets", native_store_not_used)
    monkeypatch.setattr(secrets_module, "CredentialSecrets", native_store_not_used)
    monkeypatch.setattr(sys, "platform", "linux")

    assert isinstance(Secrets(tmp_path).store, MemorySecrets)


def test_a_missing_security_framework_falls_back_to_memory_with_a_warning(monkeypatch, tmp_path):
    class MissingSecurity:
        def __init__(self):
            raise ImportError("No module named 'Security'")

    monkeypatch.setattr(secrets_module, "KeychainSecrets", MissingSecurity)
    monkeypatch.setattr(sys, "platform", "darwin")

    with pytest.warns(RuntimeWarning, match="macOS Keychain is unavailable"):
        secrets = Secrets(tmp_path)
    assert isinstance(secrets.store, MemorySecrets)
    assert secrets.read("agent", "api_key") is None
    secrets.write("agent", "api_key", "sk-memory")
    assert secrets.read("agent", "api_key") == "sk-memory"


def test_denied_keychain_access_falls_back_to_memory_with_a_warning(monkeypatch, tmp_path):
    class DeniedKeychain:
        def check_access(self):
            raise secrets_module._KeychainUnavailable(
                "the Keychain refused access with OSStatus -25308", -25308)

    monkeypatch.setattr(secrets_module, "KeychainSecrets", DeniedKeychain)
    monkeypatch.setattr(sys, "platform", "darwin")

    with pytest.warns(RuntimeWarning, match="OSStatus -25308"):
        secrets = Secrets(tmp_path)
    assert isinstance(secrets.store, MemorySecrets)
    secrets.write("agent", "api_key", "sk-memory")
    assert secrets.read("agent", "api_key") == "sk-memory"


# --- KeychainSecrets through a fake Security framework (every platform) -------------------------------------------


def test_write_creates_a_service_talyx_generic_password_item_for_the_target(fake_security, tmp_path):
    store = KeychainSecrets()
    secrets = Secrets(tmp_path, store)
    target = secrets.target("agent", "api_key")

    secrets.write("agent", "api_key", "sk-round-trip")

    query = {"class": "genp", "svce": "TALYX", "acct": target}
    assert fake_security.last("update")["query"] == query
    assert fake_security.last("add")["query"] == {**query, "v_Data": b"sk-round-trip"}


def test_different_data_roots_and_keys_reach_different_keychain_accounts(fake_security, tmp_path):
    one = Secrets(tmp_path / "one", KeychainSecrets())
    two = Secrets(tmp_path / "two", KeychainSecrets())

    one.write("agent", "api_key", "one-value")
    two.write("agent", "api_key", "two-value")
    one.write("agent", "other_key", "one-other")

    accounts = [call["query"]["acct"] for call in fake_security.calls if call["kind"] == "add"]
    assert accounts == [one.target("agent", "api_key"), two.target("agent", "api_key"),
                        one.target("agent", "other_key")]
    assert len(set(accounts)) == 3
    assert all(call["query"]["svce"] == "TALYX" for call in fake_security.calls)


def test_read_returns_none_when_the_item_is_absent(fake_security):
    store = KeychainSecrets()
    assert store.read("TALYX/root/agent/api_key") is None
    query = fake_security.last("copy")["query"]
    assert query == {"class": "genp", "svce": "TALYX", "acct": "TALYX/root/agent/api_key",
                     "r_Data": True, "m_Limit": "m_LimitOne"}


def test_read_returns_the_utf8_value(fake_security):
    store = KeychainSecrets()
    value = "sk-live-秘密-🔑-spaced value"
    fake_security.copy_status = 0
    fake_security.copy_data = value.encode("utf-8")
    assert store.read("TALYX/root/agent/api_key") == value


def test_read_maps_a_nonzero_osstatus_to_a_contract_error(fake_security):
    store = KeychainSecrets()
    fake_security.copy_status = -25308
    with pytest.raises(ContractError) as info:
        store.read("TALYX/root/agent/api_key")
    assert info.value.code == "secret_store_failed"
    assert info.value.message == "The macOS Keychain could not read the key"


def test_write_updates_an_existing_item_without_adding_a_second(fake_security):
    store = KeychainSecrets()
    fake_security.update_status = 0
    store.write("TALYX/root/agent/api_key", "sk-updated")
    assert fake_security.kinds() == ["update"]
    assert fake_security.last("update")["attributes"] == {"v_Data": b"sk-updated"}


def test_write_adds_when_the_item_is_absent(fake_security):
    store = KeychainSecrets()
    store.write("TALYX/root/agent/api_key", "sk-added")
    assert fake_security.kinds() == ["update", "add"]
    assert fake_security.last("add")["query"]["v_Data"] == b"sk-added"


def test_write_updates_again_after_losing_a_race_to_another_writer(fake_security):
    store = KeychainSecrets()
    fake_security.update_status = [-25300, 0]
    fake_security.add_status = -25299
    store.write("TALYX/root/agent/api_key", "sk-race")
    assert fake_security.kinds() == ["update", "add", "update"]


def test_write_maps_a_nonzero_osstatus_to_a_contract_error_without_the_value(fake_security):
    store = KeychainSecrets()
    fake_security.add_status = -25308
    value = "sk-do-not-print-me"
    with pytest.raises(ContractError) as info:
        store.write("TALYX/root/agent/api_key", value)
    assert info.value.code == "secret_store_failed"
    assert info.value.message == "The macOS Keychain could not store the key"
    assert value not in str(info.value)
    assert info.value.__cause__ is None


def test_a_native_exception_becomes_a_contract_error_without_the_value(fake_security):
    store = KeychainSecrets()
    fake_security.fail_with = "add"
    value = "sk-do-not-print-me"
    with pytest.raises(ContractError) as info:
        store.write("TALYX/root/agent/api_key", value)
    assert info.value.code == "secret_store_failed"
    assert value not in str(info.value)
    assert info.value.__cause__ is None


def test_deleting_is_idempotent_and_maps_errors(fake_security):
    store = KeychainSecrets()
    store.write("TALYX/root/agent/api_key", None)
    fake_security.delete_status = -25300
    store.write("TALYX/root/agent/api_key", None)
    assert fake_security.last("delete")["query"] == {
        "class": "genp", "svce": "TALYX", "acct": "TALYX/root/agent/api_key"}

    fake_security.delete_status = -25308
    with pytest.raises(ContractError) as info:
        store.write("TALYX/root/agent/api_key", None)
    assert info.value.code == "secret_store_failed"
    assert info.value.message == "The macOS Keychain could not delete the key"


def test_write_keeps_the_byte_limit(fake_security):
    store = KeychainSecrets()

    with pytest.raises(ContractError) as empty:
        store.write("TALYX/root/agent/api_key", "")
    assert empty.value.code == "invalid_input"

    with pytest.raises(ContractError) as too_long:
        store.write("TALYX/root/agent/api_key", "a" * (MAX_BYTES + 1))
    assert too_long.value.code == "invalid_input"

    # The limit is bytes, not characters: 854 three-byte characters are over it, 853 are not.
    with pytest.raises(ContractError) as multibyte:
        store.write("TALYX/root/agent/api_key", "中" * 854)
    assert multibyte.value.code == "invalid_input"
    assert fake_security.calls == []

    fake_security.update_status = 0
    store.write("TALYX/root/agent/api_key", "中" * 853)
    assert fake_security.last("update")["attributes"]["v_Data"] == ("中" * 853).encode("utf-8")


def test_check_access_passes_on_success_and_absent_items(fake_security):
    store = KeychainSecrets()
    fake_security.copy_status = 0
    store.check_access()
    fake_security.copy_status = -25300
    store.check_access()
    query = fake_security.last("copy")["query"]
    assert "v_Data" not in query


def test_check_access_raises_with_the_denied_osstatus(fake_security):
    store = KeychainSecrets()
    fake_security.copy_status = -25308
    with pytest.raises(secrets_module._KeychainUnavailable) as info:
        store.check_access()
    assert info.value.status == -25308
    assert "-25308" in str(info.value)


# --- The real macOS Keychain (skipped only when the OS denies access) ---------------------------------------------


@pytest.mark.skipif(sys.platform != "darwin", reason="the macOS Keychain is macOS-only")
def test_real_keychain_roundtrip_survives_a_new_store_instance(tmp_path):
    writer_store = KeychainSecrets()
    try:
        writer_store.check_access()
    except secrets_module._KeychainUnavailable as exc:
        if exc.status in DENIED:
            pytest.skip(f"macOS denied Keychain access (OSStatus {exc.status})")
        raise

    module = f"keychain-test-{uuid.uuid4().hex}"
    value = "sk-live-秘密-🔑-spaced value"
    writer = Secrets(tmp_path, writer_store)
    target = writer.target(module, "api_key")
    try:
        assert writer.read(module, "api_key") is None
        writer.write(module, "api_key", value)
        assert writer.read(module, "api_key") == value

        # A brand-new store and a brand-new Secrets read the value back from the Keychain, not from memory.
        reader = Secrets(tmp_path, KeychainSecrets())
        assert reader.read(module, "api_key") == value
        assert KeychainSecrets().read(target) == value

        writer.write(module, "api_key", None)
        assert KeychainSecrets().read(target) is None
        assert reader.read(module, "api_key") is None
    finally:
        try:
            KeychainSecrets().write(target, None)
        except Exception:
            pass
