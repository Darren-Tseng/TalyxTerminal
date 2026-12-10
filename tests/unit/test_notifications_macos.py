"""Unit tests for the macOS UserNotifications backend; every framework object here is a fake.

The real notification service is never reached: the tests inject a fake UserNotifications module and a fake
notification center, and an autouse fixture makes the module-level framework loaders fail loudly if a test forgets
to inject one.
"""

from __future__ import annotations

import asyncio
import logging
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from talyx_sdk.errors import ContractError

from host.notifications import macos as macos_mod
from host.notifications.macos import MacToasts

ROOT = Path(__file__).resolve().parents[2]
STATUS_NOT_DETERMINED = 0
STATUS_DENIED = 1
STATUS_AUTHORIZED = 2
OPTION_ALERT = 4
OPTION_SOUND = 2


class FakeError:
    """An NSError stand-in: pyobjc exposes domain/code/localizedDescription as methods."""

    def __init__(self, code: int = 1, description: str = "Notifications are not allowed for this application"):
        self._code, self._description = code, description

    def domain(self) -> str:
        return "UNErrorDomain"

    def code(self) -> int:
        return self._code

    def localizedDescription(self) -> str:
        return self._description


class FakeSettings:
    def __init__(self, status: int) -> None:
        self._status = status

    def authorizationStatus(self) -> int:
        return self._status


class FakeContent:
    def __init__(self) -> None:
        self.title = None
        self.body = None
        self.sound = None

    def setTitle_(self, value: str) -> None:
        self.title = value

    def setBody_(self, value: str) -> None:
        self.body = value

    def setSound_(self, value: object) -> None:
        self.sound = value

    def init(self):
        return self


class FakeContentFactory:
    @staticmethod
    def alloc() -> FakeContent:
        return FakeContent()


class FakeSound:
    @staticmethod
    def defaultSound() -> str:
        return "default"


class FakeRequest:
    def __init__(self, identifier: str, content: FakeContent, trigger: object) -> None:
        self.identifier, self.content, self.trigger = identifier, content, trigger

    @classmethod
    def requestWithIdentifier_content_trigger_(cls, identifier, content, trigger):
        return cls(identifier, content, trigger)


def fake_user_notifications() -> SimpleNamespace:
    return SimpleNamespace(
        UNAuthorizationStatusNotDetermined=STATUS_NOT_DETERMINED,
        UNAuthorizationStatusDenied=STATUS_DENIED,
        UNAuthorizationStatusAuthorized=STATUS_AUTHORIZED,
        UNAuthorizationStatusProvisional=3,
        UNAuthorizationStatusEphemeral=4,
        UNAuthorizationOptionAlert=OPTION_ALERT,
        UNAuthorizationOptionSound=OPTION_SOUND,
        UNNotificationPresentationOptionBanner=16,
        UNNotificationPresentationOptionList=8,
        UNNotificationPresentationOptionSound=2,
        UNMutableNotificationContent=FakeContentFactory,
        UNNotificationRequest=FakeRequest,
        UNNotificationSound=FakeSound,
    )


class FakeCenter:
    """A UNUserNotificationCenter stand-in; completion handlers answer synchronously unless told not to."""

    def __init__(
        self,
        *,
        status: int = STATUS_AUTHORIZED,
        grant: bool = True,
        settings_exception: Exception | None = None,
        answer_settings: bool = True,
        request_exception: Exception | None = None,
        request_error: FakeError | None = None,
        add_exception: Exception | None = None,
        add_error: FakeError | None = None,
        confirm: bool = True,
    ) -> None:
        self.status = status
        self.grant = grant
        self.settings_exception = settings_exception
        self.answer_settings = answer_settings
        self.request_exception = request_exception
        self.request_error = request_error
        self.add_exception = add_exception
        self.add_error = add_error
        self.confirm = confirm
        self.requests: list[FakeRequest] = []
        self.authorization_requests: list[int] = []
        self.delegate = None

    def setDelegate_(self, delegate: object) -> None:
        self.delegate = delegate

    def getNotificationSettingsWithCompletionHandler_(self, callback) -> None:
        if self.settings_exception is not None:
            raise self.settings_exception
        if self.answer_settings:
            callback(FakeSettings(self.status))

    def requestAuthorizationWithOptions_completionHandler_(self, options: int, callback) -> None:
        self.authorization_requests.append(options)
        if self.request_exception is not None:
            raise self.request_exception
        callback(self.grant, self.request_error)

    def addNotificationRequest_withCompletionHandler_(self, request: FakeRequest, callback) -> None:
        self.requests.append(request)
        if self.add_exception is not None:
            raise self.add_exception
        if self.confirm:
            callback(self.add_error)


def make_toasts(
    center: FakeCenter,
    *,
    un: object = None,
    auth_timeout: float = 1.0,
    delivery_timeout: float = 1.0,
) -> MacToasts:
    return MacToasts(
        user_notifications=fake_user_notifications() if un is None else un,
        center=center,
        delegate=object(),
        auth_timeout=auth_timeout,
        delivery_timeout=delivery_timeout,
        pump=lambda seconds: time.sleep(min(seconds, 0.005)),
    )


def _forbidden(name: str):
    def fail(*_args, **_kwargs):
        raise AssertionError(name + "() must not be called: the test injects fakes")

    return fail


@pytest.fixture(autouse=True)
def _no_real_framework(monkeypatch):
    """Fail loudly if a test ever reaches the real UserNotifications/Foundation/AppKit path."""
    for name in (
        "_user_notifications",
        "_foundation",
        "_notification_center",
        "_install_delegate",
        "_pump_run_loop",
    ):
        monkeypatch.setattr(macos_mod, name, _forbidden(name))
    macos_mod._CLICKS.clear()
    yield
    macos_mod._CLICKS.clear()


def test_show_posts_request_with_title_body_and_sound():
    async def scenario():
        center = FakeCenter()
        toasts = make_toasts(center)
        await toasts.show("Alert", "Crossed 100")

        assert len(center.requests) == 1
        request = center.requests[0]
        assert request.identifier
        assert request.trigger is None
        assert request.content.title == "Alert"
        assert request.content.body == "Crossed 100"
        assert request.content.sound == "default"
        assert center.authorization_requests == []
        assert toasts._authorized is True
        assert toasts.error_type == ""

    asyncio.run(scenario())


def test_silent_notification_has_no_sound():
    async def scenario():
        center = FakeCenter()
        toasts = make_toasts(center)
        await toasts.show("Quiet", "Silent toast", silent=True)

        request = center.requests[0]
        assert request.content.title == "Quiet"
        assert request.content.body == "Silent toast"
        assert request.content.sound is None

    asyncio.run(scenario())


def test_denied_permission_raises_unavailable_naming_macos_permission():
    async def scenario():
        center = FakeCenter(status=STATUS_DENIED)
        toasts = make_toasts(center)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")

        assert info.value.code == "unavailable"
        message = info.value.message
        assert "macOS" in message
        assert "permission" in message
        assert "Notifications" in message
        assert center.requests == []
        assert center.authorization_requests == []

    asyncio.run(scenario())


def test_not_determined_requests_authorization_once_then_posts():
    async def scenario():
        center = FakeCenter(status=STATUS_NOT_DETERMINED, grant=True)
        toasts = make_toasts(center)
        await toasts.show("First", "One")
        await toasts.show("Second", "Two")

        assert len(center.authorization_requests) == 1
        options = center.authorization_requests[0]
        assert options & OPTION_ALERT
        assert options & OPTION_SOUND
        assert [request.content.title for request in center.requests] == ["First", "Second"]
        assert toasts._authorized is True

    asyncio.run(scenario())


def test_authorization_denied_raises_unavailable_with_permission_message():
    async def scenario():
        center = FakeCenter(status=STATUS_NOT_DETERMINED, grant=False)
        toasts = make_toasts(center)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")

        assert info.value.code == "unavailable"
        message = info.value.message
        assert "macOS" in message
        assert "permission" in message
        assert "System Settings" in message
        assert center.requests == []

    asyncio.run(scenario())


def test_not_allowed_for_application_error_raises_unavailable_with_reason():
    async def scenario():
        center = FakeCenter(status=STATUS_NOT_DETERMINED, request_error=FakeError())
        toasts = make_toasts(center)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")

        assert info.value.code == "unavailable"
        message = info.value.message
        assert "macOS" in message
        assert "permission" in message
        assert "UNErrorDomain" in message
        assert "code 1" in message
        assert "Notifications are not allowed for this application" in message
        assert center.requests == []

    asyncio.run(scenario())


def test_delivery_error_from_completion_handler_raises_unavailable_and_drops_click():
    async def scenario():
        center = FakeCenter(add_error=FakeError(code=2, description="The request was invalid"))
        toasts = make_toasts(center)
        clicked: list[str] = []
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body", activate=lambda: clicked.append("hit"))

        assert info.value.code == "unavailable"
        assert "macOS" in info.value.message
        assert "code 2" in info.value.message
        identifier = center.requests[0].identifier
        assert identifier not in macos_mod._CLICKS
        macos_mod._dispatch_click(identifier)
        assert clicked == []

    asyncio.run(scenario())


def test_delivery_exception_raises_unavailable():
    async def scenario():
        center = FakeCenter(add_exception=RuntimeError("The notification service is gone"))
        toasts = make_toasts(center)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")

        assert info.value.code == "unavailable"
        assert "macOS" in info.value.message
        assert "RuntimeError" in info.value.message

    asyncio.run(scenario())


def test_click_maps_request_identifier_to_activate_callback():
    async def scenario():
        center = FakeCenter()
        toasts = make_toasts(center)
        clicked: list[str] = []
        await toasts.show("Alert", "Body", activate=lambda: clicked.append("hit"))

        identifier = center.requests[0].identifier
        assert identifier in macos_mod._CLICKS
        macos_mod._dispatch_click(identifier)
        assert clicked == ["hit"]
        # A callback runs once: a second delivery of the same click has nothing left to call.
        macos_mod._dispatch_click(identifier)
        assert clicked == ["hit"]
        # An unknown identifier (another app's notification, or a click after delivery failed) is ignored.
        macos_mod._dispatch_click("no-such-identifier")
        assert clicked == ["hit"]

    asyncio.run(scenario())


def test_pending_click_handlers_are_capped():
    async def scenario():
        center = FakeCenter()
        toasts = make_toasts(center)
        for index in range(macos_mod.MAX_PENDING_CLICKS + 20):
            await toasts.show("Alert", str(index), activate=lambda: None)

        assert len(macos_mod._CLICKS) == macos_mod.MAX_PENDING_CLICKS
        newest = center.requests[-1].identifier
        assert newest in macos_mod._CLICKS
        assert center.requests[0].identifier not in macos_mod._CLICKS

    asyncio.run(scenario())


def test_failing_click_handler_is_swallowed(caplog):
    async def scenario():
        center = FakeCenter()
        toasts = make_toasts(center)

        def explode():
            raise RuntimeError("handler broke")

        await toasts.show("Alert", "Body", activate=explode)
        identifier = center.requests[0].identifier
        with caplog.at_level(logging.WARNING, logger="talyx.notifications.macos"):
            macos_mod._dispatch_click(identifier)
        assert "click handler failed" in caplog.text

    asyncio.run(scenario())


def test_permission_check_timeout_is_unavailable_and_bounded():
    async def scenario():
        center = FakeCenter(answer_settings=False)
        toasts = make_toasts(center, auth_timeout=0.02)
        started = time.monotonic()
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")
        assert time.monotonic() - started < 2.0
        assert info.value.code == "unavailable"
        assert "in time" in info.value.message
        assert center.requests == []

    asyncio.run(scenario())


def test_delivery_confirmation_timeout_is_unavailable_and_drops_click():
    async def scenario():
        center = FakeCenter(confirm=False)
        toasts = make_toasts(center, delivery_timeout=0.02)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body", activate=lambda: None)

        assert info.value.code == "unavailable"
        assert "in time" in info.value.message
        identifier = center.requests[0].identifier
        assert identifier not in macos_mod._CLICKS

    asyncio.run(scenario())


def test_permission_request_timeout_is_unavailable_and_bounded():
    class _SilentRequestCenter(FakeCenter):
        def requestAuthorizationWithOptions_completionHandler_(self, options, callback):
            self.authorization_requests.append(options)  # never answers

    async def scenario():
        center = _SilentRequestCenter(status=STATUS_NOT_DETERMINED)
        toasts = make_toasts(center, auth_timeout=0.02)
        with pytest.raises(ContractError) as info:
            await toasts.show("Alert", "Body")
        assert info.value.code == "unavailable"
        assert "in time" in info.value.message

    asyncio.run(scenario())


class _FakeNSObject:
    """The smallest NSObject stand-in: the delegate only needs alloc().init()."""

    @classmethod
    def alloc(cls):
        return cls()

    def init(self):
        return self


class _FakeResponse:
    def __init__(self, identifier: str) -> None:
        self._identifier = identifier

    def notification(self) -> SimpleNamespace:
        return SimpleNamespace(request=lambda: SimpleNamespace(identifier=lambda: self._identifier))


def _fake_foundation() -> SimpleNamespace:
    return SimpleNamespace(NSObject=_FakeNSObject)


def test_delegate_routes_notification_response_to_activate(monkeypatch):
    monkeypatch.setattr(macos_mod, "_user_notifications", lambda: fake_user_notifications())
    monkeypatch.setattr(macos_mod, "_foundation", _fake_foundation)
    delegate = macos_mod._build_delegate()
    clicked: list[str] = []
    completions: list[bool] = []
    macos_mod._CLICKS["request-1"] = lambda: clicked.append("hit")

    delegate.userNotificationCenter_didReceiveNotificationResponse_withCompletionHandler_(
        None, _FakeResponse("request-1"), lambda: completions.append(True)
    )

    assert clicked == ["hit"]
    assert completions == [True]
    assert "request-1" not in macos_mod._CLICKS


def test_delegate_presents_banner_list_and_sound(monkeypatch):
    monkeypatch.setattr(macos_mod, "_user_notifications", lambda: fake_user_notifications())
    monkeypatch.setattr(macos_mod, "_foundation", _fake_foundation)
    delegate = macos_mod._build_delegate()
    presented: list[int] = []

    delegate.userNotificationCenter_willPresentNotification_withCompletionHandler_(
        None, None, presented.append
    )

    assert presented == [16 | 8 | 2]


def test_missing_framework_is_unavailable_with_macos_message():
    toasts = MacToasts()
    assert "macOS" in toasts.reason
    assert toasts.error_type == ""
    with pytest.raises(ContractError) as info:
        asyncio.run(toasts.show("Alert", "Body"))
    assert info.value.code == "unavailable"
    assert "macOS" in info.value.message


def test_darwin_picks_the_native_backend_without_windows_toaster(monkeypatch):
    from host.notifications import toast as toast_mod

    monkeypatch.setattr(toast_mod.sys, "platform", "darwin")
    toasts = toast_mod.Toasts(register_aumid=False)
    assert isinstance(toasts.backend, MacToasts)
    assert toasts.toaster is None


def test_non_darwin_keeps_the_windows_implementation(monkeypatch):
    from host.notifications import toast as toast_mod

    monkeypatch.setattr(toast_mod.sys, "platform", "win32")
    toasts = toast_mod.Toasts()
    assert toasts.backend is None


def test_package_imports_without_macos_frameworks():
    """host.notifications must import (and stay importable on Windows/Linux) without UserNotifications or AppKit."""
    blocker_code = """
import sys

class _BlockFrameworks:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in {"UserNotifications", "AppKit"}:
            raise ImportError(name + " must be imported lazily")
        return None

sys.meta_path.insert(0, _BlockFrameworks())
import host.notifications
assert "UserNotifications" not in sys.modules
assert "AppKit" not in sys.modules
print("ok")
"""
    result = subprocess.run(
        [sys.executable, "-c", blocker_code], cwd=ROOT, capture_output=True, text=True, timeout=120
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ok" in result.stdout


def test_windows_toast_test_module_still_collects():
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "tests/unit/test_notifications_toast.py", "--collect-only", "-q"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    summary = result.stdout.strip()
    assert summary.startswith("tests/unit/test_notifications_toast.py: ")
    assert int(summary.rsplit(":", 1)[1]) >= 10
