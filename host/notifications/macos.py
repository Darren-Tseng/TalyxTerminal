"""macOS native notifications for the Host, through the UserNotifications framework (pyobjc).

The Host runs as a headless Python process: there is no NSApplication. In the packaged TALYX.app it does carry the
app's LaunchServices identity (the interpreter and the host both live in Contents/MacOS, so NSBundle.mainBundle is
TALYX.app). This module imports UserNotifications/Foundation lazily on the first show() call, so importing it stays
safe on Windows and Linux.

macOS owns the permission decision. An unbundled Python.app is not a notification client, so the framework denies
the request ("Notifications are not allowed for this application"). The packaged app gets through that first check,
but on macOS 27.2 usernotificationsd additionally requires the private entitlement
com.apple.private.usernotifications.bundle-identifiers, which a locally built (ad-hoc signed) bundle does not have;
it answers with the same UNErrorDomain Code=1. show() then raises ContractError("unavailable", ...) with a message
that names macOS notifications and the permission to fix, which lets Host's in-app banner fallback deliver the
notification instead. Delivery is never faked through AppleScript.

Click activation: the process-wide notification-center delegate maps a notification identifier back to the
activate callback of the show() call that posted it. The system only delivers a click to a process that runs an
application run loop, so click callbacks are best-effort in the headless Host; a Developer ID-signed build is
needed before delivery and clicks can be verified at all.

Every wait is bounded (a blocked notification must never hang the Host) and no title, message or notification content
is ever logged.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
import time
import uuid
from collections.abc import Callable
from typing import Any

from talyx_sdk.errors import ContractError
from talyx_sdk.i18n import mark, t

log = logging.getLogger("talyx.notifications.macos")

__all__ = ["MacToasts"]

# The framework must answer within these bounds; a notification is a convenience, not something to wait on forever.
AUTHORIZATION_TIMEOUT = 5.0
DELIVERY_TIMEOUT = 5.0
# Longest single run-loop slice while waiting, so a completion handler that needs the main run loop can still land.
PUMP_SLICE = 0.05
# Click handlers are kept until the user clicks; cap them so a long-running Host cannot grow without bound.
MAX_PENDING_CLICKS = 256

# Framework handles are cached for the process lifetime and imported lazily (module import stays safe off macOS).
_UN: Any = None
_NS: Any = None
# One notification center and one delegate per process; the system may keep calling the delegate after show() returns.
_CENTER: Any = None
_DELEGATE: Any = None
# Notification identifier -> activate callback, so a click can be routed to the show() call that posted it.
_CLICKS: dict[str, Callable[[], None]] = {}
_CLICKS_LOCK = threading.Lock()


def _user_notifications() -> Any:
    """The UserNotifications module, imported on first use (never at import time)."""
    global _UN
    if _UN is None:
        import UserNotifications as module

        _UN = module
    return _UN


def _foundation() -> Any:
    """The Foundation module, imported on first use (never at import time)."""
    global _NS
    if _NS is None:
        import Foundation as module

        _NS = module
    return _NS


def _pump_run_loop(seconds: float) -> None:
    """Run this thread's NSRunLoop for up to 'seconds', giving framework callbacks a run loop to land on."""
    foundation = _foundation()
    foundation.NSRunLoop.currentRunLoop().runMode_beforeDate_(
        foundation.NSDefaultRunLoopMode,
        foundation.NSDate.dateWithTimeIntervalSinceNow_(max(0.0, seconds)),
    )


def _notification_center() -> Any:
    """The process-wide UNUserNotificationCenter (cached: the delegate is attached to it once)."""
    global _CENTER
    if _CENTER is None:
        _CENTER = _user_notifications().UNUserNotificationCenter.currentNotificationCenter()
    return _CENTER


def _read(value: Any, *args: Any) -> Any:
    """Read a property of a pyobjc object (a method there) or of a plain test fake (an attribute)."""
    return value(*args) if callable(value) else value


def _format_error(error: Any) -> str:
    """Describe a framework error by domain, code and system text; it carries no notification content."""
    if error is None:
        return "unknown"
    domain = _read(getattr(error, "domain", None))
    code = _read(getattr(error, "code", None))
    description = _read(getattr(error, "localizedDescription", None))
    parts: list[str] = []
    if domain:
        parts.append(str(domain))
    if code is not None:
        parts.append(f"code {code}")
    if description:
        parts.append(str(description))
    return " ".join(parts) if parts else str(error)


def _status_of(settings: Any) -> Any:
    """The UNAuthorizationStatus of a settings object (None when it cannot be read)."""
    return _read(getattr(settings, "authorizationStatus", None))


def _dispatch_click(identifier: str) -> None:
    """Run the activate callback registered for a clicked notification; unknown identifiers are ignored."""
    with _CLICKS_LOCK:
        callback = _CLICKS.pop(identifier, None)
    if callback is None:
        return
    try:
        callback()
    except Exception:  # a click handler must never take the notification center down
        log.warning("A macOS notification click handler failed", exc_info=True)


def _build_delegate() -> Any:
    """Build the notification-center delegate that routes clicks to their activate callbacks.

    UNUserNotificationCenterDelegate is an Objective-C formal protocol, not a class, so the delegate subclasses
    NSObject and implements the selectors the center sends. The center does not retain its delegate, so
    :func:`_install_delegate` keeps it alive for the process lifetime.
    """
    un = _user_notifications()
    foundation = _foundation()

    class TalyxNotificationDelegate(foundation.NSObject):
        def userNotificationCenter_didReceiveNotificationResponse_withCompletionHandler_(
            self, _center, response, completion_handler
        ):
            try:
                request = response.notification().request()
                _dispatch_click(request.identifier())
            except Exception:  # best-effort: a malformed response must not crash the process
                log.warning("Could not handle a macOS notification click", exc_info=True)
            finally:
                completion_handler()

        def userNotificationCenter_willPresentNotification_withCompletionHandler_(
            self, _center, _notification, completion_handler
        ):
            options = 0
            for name in (
                "UNNotificationPresentationOptionBanner",
                "UNNotificationPresentationOptionList",
                "UNNotificationPresentationOptionSound",
            ):
                options |= int(getattr(un, name, 0))
            completion_handler(options)

    return TalyxNotificationDelegate.alloc().init()


def _install_delegate() -> Any:
    """Attach the process-wide delegate to the notification center, retaining it for the process lifetime."""
    global _DELEGATE
    if _DELEGATE is None:
        delegate = _build_delegate()
        _notification_center().setDelegate_(delegate)
        _DELEGATE = delegate
    return _DELEGATE


class MacToasts:
    """macOS notifications; show() matches host.notifications.toast.Toasts and never blocks the Host loop.

    The real framework is imported on the first call, so constructing this class is free on every platform. All
    framework objects answer through completion handlers; each wait is bounded by auth_timeout/delivery_timeout
    and pumps the calling thread's run loop between checks. Tests pass fakes for every framework seam and never reach
    the real notification service.
    """

    def __init__(
        self,
        *,
        register_aumid: bool = False,
        auth_timeout: float = AUTHORIZATION_TIMEOUT,
        delivery_timeout: float = DELIVERY_TIMEOUT,
        pump_slice: float = PUMP_SLICE,
        user_notifications: Any = None,
        center: Any = None,
        delegate: Any = None,
        pump: Callable[[float], None] | None = None,
    ) -> None:
        # register_aumid is accepted so Toasts(...) can hand its arguments over; macOS has no AUMID.
        del register_aumid
        self.reason = mark("macOS notifications are not available on this system")
        self.error_type = ""
        self._un = user_notifications
        self._center = center
        self._delegate = delegate
        self._pump = pump if pump is not None else _pump_run_loop
        self._auth_timeout = max(0.0, auth_timeout)
        self._delivery_timeout = max(0.0, delivery_timeout)
        self._pump_slice = min(max(pump_slice, 0.001), 1.0)
        self._authorized = False
        self._lock = asyncio.Lock()

    # ── framework setup ──────────────────────────────────────────────────

    def _ensure_ready(self) -> None:
        if self._un is None:
            if sys.platform != "darwin":
                raise ContractError("unavailable", t(self.reason))
            try:
                self._un = _user_notifications()
            except Exception as exc:
                self.reason = mark("The macOS UserNotifications framework is not installed")
                self.error_type = type(exc).__name__
                raise ContractError("unavailable", t(self.reason)) from exc
        if self._center is None:
            try:
                self._center = _notification_center()
            except Exception as exc:
                self.reason = mark("macOS notifications are unavailable: {reason}")
                self.error_type = type(exc).__name__
                raise ContractError("unavailable", t(self.reason, reason=self.error_type)) from exc
        if self._delegate is None:
            try:
                self._delegate = _install_delegate()
            except Exception as exc:
                self.reason = mark("macOS notifications are unavailable: {reason}")
                self.error_type = type(exc).__name__
                raise ContractError("unavailable", t(self.reason, reason=self.error_type)) from exc

    def _wait_until(self, done: threading.Event, timeout: float) -> bool:
        """Wait up to 'timeout' seconds for done, pumping the run loop between checks (bounded, never hangs)."""
        deadline = time.monotonic() + timeout
        while not done.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            self._pump(min(remaining, self._pump_slice))
        return True

    # ── permission ───────────────────────────────────────────────────────

    def _authorize(self) -> None:
        """Check TALYX's macOS notification permission, asking once when it was never decided."""
        if self._authorized:
            return
        un = self._un
        status = self._read_status()
        status_authorized = {
            getattr(un, "UNAuthorizationStatusAuthorized", 2),
            getattr(un, "UNAuthorizationStatusProvisional", 3),
            getattr(un, "UNAuthorizationStatusEphemeral", 4),
        }
        if status in status_authorized:
            self._authorized = True
            return
        if status == getattr(un, "UNAuthorizationStatusDenied", 1):
            raise ContractError(
                "unavailable",
                t(
                    "macOS notification permission is turned off for TALYX; allow notifications for TALYX in "
                    "System Settings > Notifications and try again"
                ),
            )
        if status != getattr(un, "UNAuthorizationStatusNotDetermined", 0):
            raise ContractError(
                "unavailable",
                t(
                    "macOS notification permission is not available for TALYX (status {status})",
                    status=status if status is not None else "unknown",
                ),
            )
        self._request_authorization()
        self._authorized = True

    def _read_status(self) -> Any:
        """The current UNAuthorizationStatus, read through the framework's completion handler."""
        answer: dict[str, Any] = {}
        done = threading.Event()

        def complete(settings: Any) -> None:
            answer["settings"] = settings
            done.set()

        try:
            self._center.getNotificationSettingsWithCompletionHandler_(complete)
        except Exception as exc:
            raise ContractError(
                "unavailable",
                t("macOS could not read TALYX's notification permission: {reason}", reason=type(exc).__name__),
            ) from exc
        if not self._wait_until(done, self._auth_timeout):
            raise ContractError(
                "unavailable", t("macOS did not answer the notification permission check in time")
            )
        return _status_of(answer.get("settings"))

    def _request_authorization(self) -> None:
        """Ask macOS for permission; a denied answer or UNErrorDomain failure means notifications are unavailable."""
        un = self._un
        options = int(getattr(un, "UNAuthorizationOptionAlert", 0)) | int(
            getattr(un, "UNAuthorizationOptionSound", 0)
        )
        answer: dict[str, Any] = {}
        done = threading.Event()

        def complete(granted: Any, error: Any) -> None:
            answer["granted"], answer["error"] = bool(granted), error
            done.set()

        try:
            self._center.requestAuthorizationWithOptions_completionHandler_(options, complete)
        except Exception as exc:
            raise ContractError(
                "unavailable",
                t(
                    "macOS notification permission could not be requested for TALYX: {reason}",
                    reason=type(exc).__name__,
                ),
            ) from exc
        if not self._wait_until(done, self._auth_timeout):
            raise ContractError(
                "unavailable", t("macOS did not answer the notification permission request in time")
            )
        error = answer.get("error")
        if error is not None:
            raise ContractError(
                "unavailable",
                t(
                    "macOS notification permission was not granted for TALYX ({reason}); allow notifications "
                    "for TALYX in System Settings > Notifications and try again",
                    reason=_format_error(error),
                ),
            )
        if not answer.get("granted"):
            raise ContractError(
                "unavailable",
                t(
                    "macOS notification permission was not granted for TALYX; allow notifications for TALYX in "
                    "System Settings > Notifications and try again"
                ),
            )

    # ── delivery ─────────────────────────────────────────────────────────

    def _deliver(self, title: str, message: str, activate: Callable[[], None] | None, silent: bool) -> None:
        self._ensure_ready()
        self._authorize()
        un = self._un
        identifier = uuid.uuid4().hex
        content = un.UNMutableNotificationContent.alloc().init()
        content.setTitle_(title)
        content.setBody_(message)
        if not silent:
            content.setSound_(un.UNNotificationSound.defaultSound())
        if activate is not None:
            with _CLICKS_LOCK:
                _CLICKS[identifier] = activate
                while len(_CLICKS) > MAX_PENDING_CLICKS:
                    _CLICKS.pop(next(iter(_CLICKS)))
        request = un.UNNotificationRequest.requestWithIdentifier_content_trigger_(identifier, content, None)
        answer: dict[str, Any] = {}
        done = threading.Event()

        def complete(error: Any) -> None:
            answer["error"] = error
            done.set()

        try:
            self._center.addNotificationRequest_withCompletionHandler_(request, complete)
        except Exception as exc:
            self._forget_click(identifier)
            raise ContractError(
                "unavailable",
                t("macOS could not post the notification: {reason}", reason=type(exc).__name__),
            ) from exc
        if not self._wait_until(done, self._delivery_timeout):
            self._forget_click(identifier)
            raise ContractError("unavailable", t("macOS did not confirm the notification in time"))
        error = answer.get("error")
        if error is not None:
            self._forget_click(identifier)
            raise ContractError(
                "unavailable",
                t("macOS could not post the notification ({reason})", reason=_format_error(error)),
            )

    @staticmethod
    def _forget_click(identifier: str) -> None:
        with _CLICKS_LOCK:
            _CLICKS.pop(identifier, None)

    async def show(self, title: str, message: str, *, activate=None, silent: bool = False) -> None:
        """Post one notification; raise ContractError("unavailable") when macOS will not or did not deliver it."""
        async with self._lock:
            try:
                await asyncio.to_thread(self._deliver, title, message, activate, silent)
            except ContractError:
                raise
            except Exception as exc:  # a pyobjc exception must surface as the channel being unavailable
                log.warning("macOS notification failed: %s", type(exc).__name__)
                self.error_type = type(exc).__name__
                raise ContractError(
                    "unavailable",
                    t("macOS notifications are unavailable: {reason}", reason=self.error_type),
                ) from exc
