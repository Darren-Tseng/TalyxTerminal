"""macOS system-proxy reading and route observation, without real proxy/network state."""

from __future__ import annotations

import subprocess
import sys
import time

import pytest
from talyx_sdk import network, network_changes
from talyx_sdk.network import (
    NetworkConfigurationError,
    ProxyPolicy,
    UnsupportedProxyScript,
    resolve_proxy_policy,
)

SCUTIL_MANUAL = """<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : *.corp.example.com
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 6152
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 443
  HTTPSProxy : proxy.example.com
  ProxyAutoConfigEnable : 0
  ProxyAutoConfigURLString : http://wpad.example.com/proxy.pac
  ProxyAutoDiscoveryEnable : 0
  SOCKSEnable : 0
  SOCKSProxy : socks.example.com
  SOCKSPort : 1080
}"""

SCUTIL_MANUAL_PROXY = "http=127.0.0.1:6152;https=proxy.example.com:443"
SCUTIL_EXCEPTIONS = "*.local;169.254/16;*.corp.example.com"


@pytest.fixture(autouse=True)
def _clear_scutil_cache(monkeypatch):
    # The reader caches briefly; never let one test observe another test's settings.
    monkeypatch.setattr(network, "_scutil_cache", None)


class _Completed:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


# --- scutil parser (pure, platform independent) ---------------------------------


def test_parse_manual_http_and_https():
    settings = network._parse_scutil_proxy(SCUTIL_MANUAL)
    assert settings["ProxyEnable"] is True
    assert settings["ProxyServer"] == SCUTIL_MANUAL_PROXY
    assert settings["ProxyOverride"] == SCUTIL_EXCEPTIONS
    assert "AutoConfigURL" not in settings
    assert "AutoDetect" not in settings


def test_parse_socks_only():
    text = """<dictionary> {
  SOCKSEnable : 1
  SOCKSProxy : socks.example.com
  SOCKSPort : 1080
}"""
    settings = network._parse_scutil_proxy(text)
    assert settings == {"ProxyEnable": True, "ProxyServer": "socks=socks.example.com:1080"}


def test_parse_socks_ipv6_host_is_bracketed():
    text = """<dictionary> {
  SOCKSEnable : 1
  SOCKSProxy : ::1
  SOCKSPort : 1080
}"""
    assert network._parse_scutil_proxy(text) == {
        "ProxyEnable": True,
        "ProxyServer": "socks=[::1]:1080",
    }


def test_parse_disabled_entries_are_ignored():
    text = """<dictionary> {
  HTTPEnable : 0
  HTTPPort : 6152
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  HTTPSPort : 443
  HTTPSProxy : proxy.example.com
}"""
    assert network._parse_scutil_proxy(text) == {}


def test_parse_exceptions_without_a_manual_proxy():
    text = """<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
}"""
    assert network._parse_scutil_proxy(text) == {"ProxyOverride": "*.local;169.254/16"}


def test_parse_pac_enabled():
    text = SCUTIL_MANUAL.replace("ProxyAutoConfigEnable : 0", "ProxyAutoConfigEnable : 1")
    settings = network._parse_scutil_proxy(text)
    assert settings["AutoConfigURL"] == "http://wpad.example.com/proxy.pac"
    assert settings["ProxyServer"] == SCUTIL_MANUAL_PROXY


def test_parse_pac_url_is_ignored_while_disabled():
    settings = network._parse_scutil_proxy(SCUTIL_MANUAL)
    assert "AutoConfigURL" not in settings


def test_parse_auto_discovery():
    text = """<dictionary> {
  ProxyAutoDiscoveryEnable : 1
}"""
    assert network._parse_scutil_proxy(text) == {"AutoDetect": True}


@pytest.mark.parametrize(
    "text",
    [
        "",
        "garbage",
        "<dictionary> {",
        "<dictionary> {\n  HTTPEnable : 1\n  HTTPProxy : 127.0.0.1\n}",
        "<dictionary> {\n  HTTPEnable : 1\n  HTTPProxy : \n  HTTPPort : 6152\n}",
        "<dictionary> {\n  ProxyAutoConfigEnable : 1\n}",
    ],
)
def test_parse_malformed_output_fails_closed(text):
    with pytest.raises(NetworkConfigurationError) as error:
        network._parse_scutil_proxy(text)
    assert "Cannot read system proxy settings" in str(error.value)


# --- scutil reader -----------------------------------------------------------------


def test_read_scutil_proxy_invokes_scutil_with_a_short_timeout(monkeypatch):
    seen = {}

    def fake_run(command, **kwargs):
        seen["command"] = command
        seen["timeout"] = kwargs.get("timeout")
        return _Completed(stdout=SCUTIL_MANUAL)

    monkeypatch.setattr(network.subprocess, "run", fake_run)
    settings = network._read_scutil_proxy()
    assert settings["ProxyServer"] == SCUTIL_MANUAL_PROXY
    assert seen["command"] == ["/usr/sbin/scutil", "--proxy"]
    assert seen["timeout"] is not None and 0 < seen["timeout"] <= 3


@pytest.mark.parametrize(
    "error",
    [
        FileNotFoundError("/usr/sbin/scutil"),
        OSError("permission denied"),
        subprocess.TimeoutExpired(["/usr/sbin/scutil", "--proxy"], 2.0),
        subprocess.SubprocessError("boom"),
    ],
)
def test_read_scutil_proxy_failure_fails_closed(monkeypatch, error):
    def fail(*args, **kwargs):
        raise error

    monkeypatch.setattr(network.subprocess, "run", fail)
    with pytest.raises(NetworkConfigurationError) as caught:
        network._read_scutil_proxy()
    assert "Cannot read system proxy settings" in str(caught.value)


def test_read_scutil_proxy_rejects_a_failed_command(monkeypatch):
    monkeypatch.setattr(
        network.subprocess, "run", lambda *args, **kwargs: _Completed(returncode=1)
    )
    with pytest.raises(NetworkConfigurationError):
        network._read_scutil_proxy()


def test_system_settings_dispatch_uses_scutil_on_darwin(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    settings = {"ProxyEnable": True, "ProxyServer": "http=scutil.test:8080"}
    monkeypatch.setattr(network, "_read_scutil_proxy", lambda: settings)
    assert network._windows_proxy_settings() == settings


def test_system_settings_dispatch_ignores_scutil_elsewhere(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")

    def must_not_run():
        raise AssertionError("scutil must only be read on macOS")

    monkeypatch.setattr(network, "_read_scutil_proxy", must_not_run)
    assert network._windows_proxy_settings() == {}


def test_macos_settings_are_cached_briefly(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    reads = []

    def read():
        reads.append(True)
        return {"ProxyEnable": True, "ProxyServer": "http=scutil.test:8080"}

    monkeypatch.setattr(network, "_read_scutil_proxy", read)
    assert network._windows_proxy_settings()["ProxyServer"] == "http=scutil.test:8080"
    assert network._windows_proxy_settings()["ProxyServer"] == "http=scutil.test:8080"
    assert len(reads) == 1
    monkeypatch.setattr(network, "_scutil_cache", (time.monotonic() - 10.0, {"stale": True}))
    assert network._windows_proxy_settings()["ProxyServer"] == "http=scutil.test:8080"
    assert len(reads) == 2


# --- system route resolution with monkeypatched settings ---------------------------


@pytest.fixture
def system_settings(monkeypatch):
    values = {}
    monkeypatch.setattr(network, "_windows_proxy_settings", lambda: values)
    monkeypatch.setattr(network.request, "getproxies_environment", lambda: {})
    return values


def _system_route(url):
    return resolve_proxy_policy(ProxyPolicy(mode="system"), url)


def test_system_route_uses_manual_http_and_https_proxies(system_settings):
    system_settings.update(ProxyEnable=True, ProxyServer=SCUTIL_MANUAL_PROXY)
    assert _system_route("https://quotes.example/").proxy == "http://proxy.example.com:443"
    assert _system_route("wss://quotes.example/").proxy == "http://proxy.example.com:443"
    assert _system_route("http://quotes.example/").proxy == "http://127.0.0.1:6152"


def test_system_route_uses_socks_as_a_fallback(system_settings):
    system_settings.update(ProxyEnable=True, ProxyServer="socks=proxy.example:1080")
    assert _system_route("https://quotes.example/").proxy == "socks5://proxy.example:1080"


@pytest.mark.parametrize(
    "target",
    ["https://api.corp.example.com", "https://node", "https://10.2.3.4"],
)
def test_system_route_honours_scutil_exceptions(system_settings, target):
    system_settings.update(
        ProxyEnable=True,
        ProxyServer="http=127.0.0.1:6152;https=proxy.example.com:443",
        ProxyOverride="<local>;" + SCUTIL_EXCEPTIONS + ";10.0.0.0/8",
    )
    assert _system_route(target).proxy is None


def test_system_route_still_proxies_non_excepted_hosts(system_settings):
    system_settings.update(
        ProxyEnable=True,
        ProxyServer="http=127.0.0.1:6152",
        ProxyOverride=SCUTIL_EXCEPTIONS,
    )
    assert _system_route("http://quotes.example/").proxy == "http://127.0.0.1:6152"


def test_system_route_without_a_proxy_goes_direct(system_settings):
    system_settings.update(ProxyOverride="*.local;169.254/16")
    assert _system_route("https://quotes.example/").proxy is None


def _missing_macos_resolver(*args, **kwargs):
    # macOS has no WinHTTP: importing proxy_windows raises AttributeError there.
    raise AttributeError("module 'ctypes' has no attribute 'WINFUNCTYPE'")


@pytest.mark.parametrize(
    "settings",
    [
        {"AutoConfigURL": "http://wpad.example.com/proxy.pac"},
        {"AutoDetect": True},
    ],
)
def test_system_pac_is_unsupported_on_macos(system_settings, monkeypatch, settings):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(network, "_pac_route", _missing_macos_resolver)
    system_settings.update(settings)
    origin = "https://quotes.example/"
    try:
        with pytest.raises(UnsupportedProxyScript) as error:
            _system_route(origin)
        assert error.value.code == "network_pac_unsupported"
        assert "macOS" in str(error.value)
        assert origin in network_changes.pac_failures
        assert network.has_unsupported_pac() is True
    finally:
        network_changes.pac_failures.discard(origin)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS PAC deferral only")
def test_pac_settings_fail_closed_without_a_macos_resolver(system_settings):
    # Exercises the real _pac_route -> proxy_windows import failure on macOS.
    system_settings.update(AutoConfigURL="http://wpad.example.com/proxy.pac")
    origin = "https://quotes.example/"
    try:
        with pytest.raises(UnsupportedProxyScript) as error:
            _system_route(origin)
        assert error.value.code == "network_pac_unsupported"
        assert origin in network_changes.pac_failures
    finally:
        network_changes.pac_failures.discard(origin)


# --- macOS route-change polling -----------------------------------------------------


def _wait_for_epoch(changes, expected, timeout=3.0):
    deadline = time.monotonic() + timeout
    while changes.epoch < expected and time.monotonic() < deadline:
        time.sleep(0.005)
    return changes.epoch


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS polling only")
def test_macos_poll_bumps_epoch_only_on_change(monkeypatch):
    signature = ["baseline"]
    monkeypatch.setattr(network_changes, "_macos_network_signature", lambda: tuple(signature))
    changes = network_changes.NetworkChanges(poll_interval=0.01)
    try:
        assert changes.observation == "macos_network_poll"
        assert changes.epoch == 0
        signature.append("changed")
        assert _wait_for_epoch(changes, 1) == 1
        time.sleep(0.05)
        assert changes.epoch == 1
        signature.append("again")
        assert _wait_for_epoch(changes, 2) == 2
    finally:
        changes.close()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS polling only")
def test_macos_close_stops_the_polling_thread(monkeypatch):
    signature = ["stable"]
    monkeypatch.setattr(network_changes, "_macos_network_signature", lambda: tuple(signature))
    changes = network_changes.NetworkChanges(poll_interval=0.01)
    thread = changes._thread
    assert thread is not None and thread.is_alive()
    changes.close()
    assert not thread.is_alive()
    assert changes._closed is True
    changes.close()  # idempotent and atexit-safe
    signature.append("after-close")
    time.sleep(0.05)
    assert changes.epoch == 0


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS polling only")
def test_macos_poll_never_raises_from_the_thread(monkeypatch):
    calls = []

    def flaky():
        calls.append(True)
        if len(calls) < 3:
            raise OSError("temporarily unreadable")
        return ("ok",)

    monkeypatch.setattr(network_changes, "_macos_network_signature", flaky)
    changes = network_changes.NetworkChanges(poll_interval=0.01)
    try:
        deadline = time.monotonic() + 2.0
        while len(calls) < 3 and time.monotonic() < deadline:
            time.sleep(0.005)
        time.sleep(0.05)
        assert changes._thread is not None and changes._thread.is_alive()
        assert changes.epoch == 0  # the first readable signature is only a baseline
    finally:
        changes.close()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS polling only")
def test_macos_route_observation_contract(monkeypatch):
    monkeypatch.setattr(network_changes, "_macos_network_signature", lambda: ("sig",))
    changes = network_changes.NetworkChanges(poll_interval=0.01)
    monkeypatch.setattr(network_changes, "_changes", changes)
    try:
        assert network_changes.route_observation() == {
            "routeEpoch": 0,
            "routeObservation": "macos_network_poll",
        }
        assert network_changes.system_route_epoch() == 0
    finally:
        changes.close()


@pytest.mark.skipif(
    sys.platform in ("darwin", "win32"), reason="platforms without a route observer"
)
def test_other_platforms_keep_observation_unavailable():
    changes = network_changes.NetworkChanges()
    try:
        assert changes.observation == "unavailable"
        assert changes.epoch == 0
    finally:
        changes.close()
