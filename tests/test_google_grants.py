"""Google credential protections. The platform tests supply fake OS services."""

from __future__ import annotations

import ctypes
import json
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from coworker import google_grants as grants
from coworker.connectors import accounts, gmail_accounts
from coworker.secrets import SecretStore

_EMAIL = "reader@example.org"
_KEY = f"gmail:account:{_EMAIL}"
_GRANT = {
    "type": "oauth",
    "account": _EMAIL,
    "mode": "browser",
    "enabled": True,
    "access_token": "private-access",
    "refresh_token": "private-refresh",
}


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
@pytest.mark.parametrize("browser", [False, True])
def test_saved_grants_are_private_and_can_be_refreshed_after_restart(tmp_path, connector, browser):
    path = tmp_path / "secrets.json"
    key = f"{connector}:account:{_EMAIL}"
    profile = _GRANT if browser else {"access_token": "manual-private"}
    SecretStore(path).put(key, profile)

    store = SecretStore(path)
    assert store.get(key) == profile
    assert "private" not in path.read_text()
    assert "private" not in str(store.status())
    assert "access_token" not in json.loads(path.read_text())[key]
    assert "refresh_token" not in json.loads(path.read_text())[key]
    refreshed = {**profile, "access_token": "renewed-private"}
    assert store.replace_if_unchanged(key, profile, refreshed)
    assert not store.replace_if_unchanged(key, profile, profile)
    assert store.get(key) == refreshed
    assert "private" not in path.read_text()
    assert store.delete(key)
    assert not store.replace_if_unchanged(key, refreshed, profile)
    assert store.get(key) is None


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
def test_legacy_defaults_are_rebound_without_expanding_environment_refs(
    monkeypatch, tmp_path, connector
):
    path = tmp_path / "secrets.json"
    default = connector + ":default"
    key = f"{connector}:account:{_EMAIL}"
    filters = {"senders": ["hidden@example.org"]}
    previous = {**_GRANT, "access_token": "${LEGACY_ACCESS}"}
    if connector == "gmail":
        previous["filters"] = filters
    path.write_text(json.dumps({default: previous}))
    monkeypatch.setenv("LEGACY_ACCESS", "original-private")
    store = SecretStore(path)
    if connector == "gmail":
        gmail_accounts.migrate_legacy_default(store)
        assert store.get(default)["filters"] == filters
        assert "filters" not in store.get(key)
    else:
        accounts.migrate_legacy_default(store, connector)
    assert store.get(default)["default_account"] == _EMAIL
    assert "access_token" not in store.get(default)
    assert store.get(key)["access_token"] == "original-private"
    monkeypatch.setenv("LEGACY_ACCESS", "changed-private")
    assert store.get(key)["access_token"] == "changed-private"
    assert store.get(key)["refresh_token"] == _GRANT["refresh_token"]
    assert "private" not in path.read_text()


def test_only_the_requested_grant_is_upgraded(tmp_path):
    path = tmp_path / "secrets.json"
    other_key = f"google_drive:account:{_EMAIL}"
    path.write_text(json.dumps({_KEY: _GRANT, other_key: _GRANT}))
    store = SecretStore(path)
    store.put("slack:default", {"access_token": "unchanged"})
    store.put("gmail:default", {"default_account": _EMAIL})
    store.status()
    assert json.loads(path.read_text())[_KEY] == _GRANT
    assert store.get(_KEY) == _GRANT
    saved = json.loads(path.read_text())
    assert saved[other_key] == _GRANT
    assert saved["slack:default"] == {"access_token": "unchanged"}
    assert saved["gmail:default"] == {"default_account": _EMAIL}
    assert "private" not in str(saved[_KEY])


def test_a_locked_vault_neither_loses_tokens_nor_falls_back_to_plaintext(tmp_path, monkeypatch):
    path = tmp_path / "secrets.json"
    store = SecretStore(path)
    store.put(_KEY, _GRANT)
    before = path.read_bytes()
    with monkeypatch.context() as patch:
        unavailable = Mock(side_effect=RuntimeError("sensitive provider diagnostics"))
        patch.setattr(grants, "_key", unavailable)
        locked = store.get(_KEY)
        unavailable.assert_called_once_with(create=False)
        assert locked["needs_reauth"] and not locked["enabled"]
        assert locked["account"] == _EMAIL
        assert "access_token" not in locked and "refresh_token" not in locked
        assert not store.replace_if_unchanged(_KEY, _GRANT, _GRANT)
        with pytest.raises(grants.VaultUnavailable) as failure:
            store.put(_KEY, _GRANT)
        assert "sensitive" not in str(failure.value)
    with pytest.raises(grants.VaultUnavailable):
        store.put(_KEY, locked)
    assert path.read_bytes() == before
    assert store.get(_KEY) == _GRANT


def test_a_failed_upgrade_preserves_the_old_profile_for_a_later_attempt(tmp_path, monkeypatch):
    path = tmp_path / "secrets.json"
    before = json.dumps({_KEY: _GRANT})
    path.write_text(before)
    store = SecretStore(path)
    with monkeypatch.context() as patch:
        patch.setattr(store, "_write", Mock(side_effect=OSError("disk full")))
        locked = store.get(_KEY)
        assert locked["vault_locked"] and "private" not in str(locked)
        assert path.read_text() == before
    assert store.get(_KEY) == _GRANT
    assert "private" not in path.read_text()


def test_a_swapped_or_tampered_grant_is_never_used(tmp_path):
    path = tmp_path / "secrets.json"
    store = SecretStore(path)
    store.put(_KEY, _GRANT)
    original = json.loads(path.read_text())[_KEY]
    for key in ("gmail:account:other@example.org", f"google_drive:account:{_EMAIL}"):
        path.write_text(json.dumps({key: original}))
        assert store.get(key)["vault_locked"]
    path.write_text(json.dumps({_KEY: {**original, "access_token": "injected"}}))
    assert store.get(_KEY)["vault_locked"]
    path.write_text(json.dumps({_KEY: {**original, grants._ENVELOPE: "broken!"}}))
    assert store.get(_KEY)["vault_locked"]


@pytest.fixture
def mac_security(monkeypatch):
    sec = SimpleNamespace(
        kSecClass="class",
        kSecClassGenericPassword="password",
        kSecAttrService="service",
        kSecAttrAccount="account",
        kSecUseAuthenticationUI="ui",
        kSecUseAuthenticationUIFail="fail",
        kSecReturnData="return",
        kSecValueData="value",
        errSecSuccess=0,
        errSecItemNotFound=-1,
        errSecDuplicateItem=-2,
        SecItemCopyMatching=Mock(return_value=(-1, None)),
        SecKeychainCopyDefault=Mock(return_value=(0, object())),
        SecItemAdd=Mock(return_value=(-2, None)),
    )
    monkeypatch.setitem(sys.modules, "Security", sec)
    data = SimpleNamespace(dataWithBytes_length_=lambda key, size: key)
    monkeypatch.setitem(sys.modules, "Foundation", SimpleNamespace(NSData=data))
    return sec


@pytest.mark.parametrize("status", [-25307, 0])
def test_mac_never_starts_keychain_setup_without_a_default_keychain(mac_security, status):
    mac_security.SecKeychainCopyDefault.return_value = (status, None)
    with pytest.raises(grants.VaultUnavailable, match=grants.UNLOCK_MESSAGE):
        grants._mac_key(create=True)
    mac_security.SecKeychainCopyDefault.assert_called_once_with(None)
    mac_security.SecItemAdd.assert_not_called()


def test_mac_keychain_declines_ui_and_never_replaces_a_missing_or_locked_key(mac_security):
    sec = mac_security
    sec.SecItemCopyMatching.side_effect = [(-1, None), (-3, None), (-1, None), (0, b"a" * 32)]
    with pytest.raises(grants.VaultUnavailable):
        grants._mac_key(create=False)
    with pytest.raises(grants.VaultUnavailable):
        grants._mac_key(create=True)
    sec.SecItemAdd.assert_not_called()
    sec.SecKeychainCopyDefault.assert_not_called()
    assert grants._mac_key(create=True) == b"a" * 32
    sec.SecKeychainCopyDefault.assert_called_once_with(None)
    assert all(call.args[0]["ui"] == "fail" for call in sec.SecItemCopyMatching.call_args_list)
    sec.SecItemAdd.assert_called_once()
    assert sec.SecItemAdd.call_args.args[0]["ui"] == "fail"


def test_linux_declines_prompts_and_does_not_replace_a_key(monkeypatch):
    bus = Mock()
    item = Mock()
    item.get_secret.return_value = b"b" * 32
    collection = Mock()
    collection.search_items.side_effect = [[], [], [], [item]]
    collection._collection.call.side_effect = [("/", "/prompt"), ("/item", "/")]
    monkeypatch.setitem(sys.modules, "secretstorage", SimpleNamespace(dbus_init=lambda: bus))
    monkeypatch.setitem(
        sys.modules,
        "secretstorage.collection",
        SimpleNamespace(get_collection_by_alias=lambda conn, alias: collection),
    )
    monkeypatch.setitem(sys.modules, "secretstorage.defines", SimpleNamespace(SS_PREFIX="test."))
    monkeypatch.setitem(
        sys.modules,
        "secretstorage.util",
        SimpleNamespace(format_secret=Mock(), open_session=Mock()),
    )
    with pytest.raises(grants.VaultUnavailable):
        grants._linux_key(create=False)
    collection._collection.call.assert_not_called()
    with pytest.raises(grants.VaultUnavailable):
        grants._linux_key(create=True)
    assert grants._linux_key(create=True) == b"b" * 32
    collection.unlock.assert_not_called()
    collection.create_item.assert_not_called()
    assert all(call.args[-1] is False for call in collection._collection.call.call_args_list)
    assert bus.close.call_count == 3


def test_windows_dpapi_is_user_scoped_noninteractive_and_account_bound(monkeypatch):
    buffers = []

    def operation(source, description, entropy, reserved, prompt, flags, result):
        assert description is None and reserved is None and prompt is None
        assert flags == 1
        context = ctypes.string_at(entropy._obj.data, entropy._obj.size)
        assert context.endswith(_KEY.encode())
        value = ctypes.string_at(source._obj.data, source._obj.size)
        buffers.append(ctypes.create_string_buffer(value[::-1]))
        result._obj.data = ctypes.addressof(buffers[-1])
        result._obj.size = len(value)
        return True

    api = SimpleNamespace(CryptProtectData=operation, CryptUnprotectData=operation)
    kernel = Mock()
    monkeypatch.setattr(
        ctypes, "windll", SimpleNamespace(crypt32=api, kernel32=kernel), raising=False
    )
    monkeypatch.setattr(grants, "_WINDOWS", True)
    assert grants.unseal(_KEY, grants.seal(_KEY, _GRANT)) == _GRANT
    assert kernel.LocalFree.call_count == 2


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
def test_locked_manual_connection_returns_an_actionable_error_without_saving(
    tmp_path, monkeypatch, connector
):
    from coworker.connectors import setup

    store = SecretStore(tmp_path / "secrets.json")
    monkeypatch.setattr(grants, "_key", Mock(side_effect=RuntimeError("private diagnostic")))
    result = setup.connect_connector(store, connector, {"access_token": "private"}, validate=False)
    assert result == {"ok": False, "error": "Unlock your computer’s secure storage and try again."}
    assert not store.path.exists()


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
def test_an_unreadable_default_cannot_leave_behind_a_partially_connected_account(
    tmp_path, connector
):
    from coworker.connectors import setup

    store = SecretStore(tmp_path / "secrets.json")
    default = connector + ":default"
    filters = {"senders": ["hidden@example.org"]}
    store.put(default, {**_GRANT, "filters": filters})
    raw = json.loads(store.path.read_text())
    raw[default][grants._ENVELOPE] = "damaged!"
    before = json.dumps(raw)
    store.path.write_text(before)
    result = setup.connect_connector(store, connector, {"access_token": "private"}, validate=False)
    assert result == {"ok": False, "error": str(grants.VaultUnavailable())}
    assert store.path.read_text() == before
    row = next(c for c in setup.connector_list(store) if c["name"] == connector)
    assert row["vault_locked"] and not row["connected"] and not row["enabled"]
    assert row["accounts"] == []
    if connector == "gmail":
        assert row["filters"]["senders"] == filters["senders"]


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
def test_locked_accounts_remain_visible_without_disabling_other_accounts(tmp_path, connector):
    from coworker.connectors import setup

    store = SecretStore(tmp_path / "secrets.json")
    key = f"{connector}:account:default"
    store.put_google_account(connector, "default", _GRANT)
    raw = json.loads(store.path.read_text())
    raw[key][grants._ENVELOPE] = "damaged!"
    before = json.dumps(raw)
    store.path.write_text(before)
    result = setup.connect_connector(store, connector, {"access_token": "private"}, validate=False)
    assert result == {"ok": False, "error": str(grants.VaultUnavailable())}
    assert store.path.read_text() == before
    row = next(c for c in setup.connector_list(store) if c["name"] == connector)
    assert row["vault_locked"] and not row["connected"] and not row["enabled"]
    assert row["accounts"][0]["vault_locked"]
    store.put_google_account(connector, "second", {"access_token": "usable"})
    row = next(c for c in setup.connector_list(store) if c["name"] == connector)
    assert not row.get("vault_locked") and row["connected"] and row["enabled"]
    assert [a.get("vault_locked", False) for a in row["accounts"]] == [True, False]
    assert json.loads(store.path.read_text())[key] == raw[key]


@pytest.mark.parametrize("connector", ["gmail", "google_drive"])
def test_a_locked_legacy_default_survives_removal_of_a_coexisting_account(tmp_path, connector):
    store = SecretStore(tmp_path / "secrets.json")
    default = connector + ":default"
    store.put(default, {**_GRANT, "filters": {"senders": ["hidden@example.org"]}})
    store.put(f"{connector}:account:second", {"access_token": "private"})
    raw = json.loads(store.path.read_text())
    raw[default][grants._ENVELOPE] = "damaged!"
    before = json.dumps(raw)
    store.path.write_text(before)
    if connector == "gmail":
        result = gmail_accounts.disconnect_account(store, "second")
    else:
        result = accounts.disconnect_account(store, connector, "second")
    assert result == {"ok": False, "error": grants.UNLOCK_MESSAGE}
    assert store.path.read_text() == before
