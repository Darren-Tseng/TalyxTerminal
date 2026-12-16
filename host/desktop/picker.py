"""Native file and folder pickers: Windows COM IFileOpenDialog / IFileSaveDialog, macOS NSOpenPanel / NSSavePanel.

Windows runs on a dedicated STA thread so modal OS dialogs never block pywebview's WinForms UI thread,
multi-window callbacks, or system tray teardown. macOS shows the AppKit panel on the main thread through
:func:`host.desktop.cocoa.call_on_main` (AppKit only accepts UI on the main thread while pywebview's JS API calls
arrive on worker threads); AppKit and Foundation are imported lazily so this module imports on every platform.
"""

from __future__ import annotations

import ctypes
import sys
import threading
from ctypes import wintypes
from dataclasses import dataclass
from pathlib import Path
from typing import Any

VALID_MODES = frozenset({"file", "folder", "save_file"})

# How long the AppKit main thread waits for a modal picker panel to be answered. The user may browse for minutes,
# so this is far longer than MAIN_THREAD_TIMEOUT (which only covers short window updates).
PICKER_TIMEOUT = 600.0

COINIT_APARTMENTTHREADED = 0x2
CLSCTX_INPROC_SERVER = 0x1
SIGDN_FILESYSPATH = 0x80058000
HRESULT_CANCELLED = 0x800704C7

FOS_OVERWRITEPROMPT = 0x00000002
FOS_NOCHANGEDIR = 0x00000008
FOS_PICKFOLDERS = 0x00000020
FOS_FORCEFILESYSTEM = 0x00000040
FOS_PATHMUSTEXIST = 0x00000800
FOS_FILEMUSTEXIST = 0x00001000

CLSID_FILE_OPEN_DIALOG = "{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}"
IID_IFILE_OPEN_DIALOG = "{D57C7288-D4AD-4768-BE02-9D969532D960}"
CLSID_FILE_SAVE_DIALOG = "{C0B4E2F3-BA21-4773-8DBA-335EC946EB8B}"
IID_IFILE_SAVE_DIALOG = "{84BCCD23-5FDE-4CDB-AEA4-AF64B83D78AB}"
IID_ISHELL_ITEM = "{43826D1E-E718-42EE-BC55-A1E261C37BFE}"


@dataclass(frozen=True)
class PickOptions:
    mode: str
    title: str | None = None
    filters: tuple[tuple[str, str], ...] = ()
    default_name: str | None = None
    default_extension: str | None = None
    initial_dir: str | None = None


def normalize_pick_options(raw: Any) -> PickOptions:
    """Validate and normalize JS options for ``talyxDesktop.pickPath``."""
    if not isinstance(raw, dict):
        raise ValueError("pickPath options must be an object")
    mode = raw.get("mode")
    if not isinstance(mode, str) or mode not in VALID_MODES:
        raise ValueError("mode must be 'file', 'folder', or 'save_file'")
    title = raw.get("title")
    if title is not None:
        if not isinstance(title, str):
            raise ValueError("title must be a string")
        title = title.strip()[:200] or None
    default_name = raw.get("defaultName")
    if default_name is not None:
        if not isinstance(default_name, str):
            raise ValueError("defaultName must be a string")
        default_name = Path(default_name.strip()).name or None
    default_ext = raw.get("defaultExtension")
    if default_ext is not None:
        if not isinstance(default_ext, str):
            raise ValueError("defaultExtension must be a string")
        default_ext = default_ext.strip().lstrip(".")[:20] or None
    initial_dir = raw.get("initialDir")
    if initial_dir is not None:
        if not isinstance(initial_dir, str):
            raise ValueError("initialDir must be a string")
        candidate = Path(initial_dir.strip()).expanduser()
        initial_dir = str(candidate) if candidate.is_dir() else None
    raw_filters = raw.get("filters")
    filters: list[tuple[str, str]] = []
    if raw_filters is not None:
        if not isinstance(raw_filters, list):
            raise ValueError("filters must be a list")
        for item in raw_filters[:20]:
            if not isinstance(item, dict):
                raise ValueError("each filter must be an object")
            name = item.get("name")
            extensions = item.get("extensions")
            if not isinstance(name, str) or not name.strip():
                raise ValueError("filter.name must be a non-empty string")
            if not isinstance(extensions, list) or not extensions:
                raise ValueError("filter.extensions must be a non-empty list")
            patterns: list[str] = []
            for ext in extensions[:20]:
                if not isinstance(ext, str) or not ext.strip():
                    raise ValueError("filter extension must be a non-empty string")
                cleaned = ext.strip().lstrip("*.")
                patterns.append("*.*" if cleaned in ("", "*") else f"*.{cleaned}")
            filters.append((name.strip()[:120], ";".join(patterns)))
    if default_ext is None and mode == "save_file" and default_name and "." in default_name:
        suffix = default_name.rsplit(".", 1)[1].strip()
        if suffix and len(suffix) <= 20:
            default_ext = suffix
    return PickOptions(
        mode=mode,
        title=title,
        filters=tuple(filters),
        default_name=default_name,
        default_extension=default_ext,
        initial_dir=initial_dir,
    )


@dataclass(frozen=True)
class DarwinDialogSpec:
    """AppKit panel settings derived from :class:`PickOptions` by :func:`darwin_dialog_spec`."""

    kind: str  # "open" (NSOpenPanel) or "save" (NSSavePanel)
    can_choose_files: bool
    can_choose_directories: bool
    can_create_directories: bool
    allows_multiple_selection: bool
    title: str | None
    allowed_extensions: tuple[str, ...] | None  # None = do not set allowedFileTypes (no restriction)
    name: str | None  # suggested save file name (nameFieldStringValue_)
    initial_dir: str | None


def _darwin_allowed_extensions(filters: tuple[tuple[str, str], ...]) -> tuple[str, ...] | None:
    """Merge normalized ``(name, pattern)`` filters into AppKit's single allowedFileTypes list.

    Each normalized pattern is ``*.ext`` or ``*.ext;*.ext2``; ``*.*`` (any extension) un-restricts the panel, so
    the whole list becomes None. Extensions are lower-cased, de-duplicated and kept in first-seen order.
    """
    extensions: list[str] = []
    for _label, pattern in filters:
        for piece in pattern.split(";"):
            piece = piece.strip()
            if not piece or piece in ("*", "*.*"):
                return None
            if not piece.startswith("*."):
                return None
            extension = piece[2:].strip().lower()
            if not extension:
                return None
            if extension not in extensions:
                extensions.append(extension)
    return tuple(extensions) or None


def darwin_dialog_spec(options: PickOptions) -> DarwinDialogSpec:
    """Translate normalized pick options into NSOpenPanel/NSSavePanel settings.

    This mapping is pure data so it is unit-testable on every platform; :func:`_show_darwin_panel` is the only
    place that touches AppKit.

    * ``folder`` -> NSOpenPanel choosing directories only (new folders allowed, single selection).
    * ``file`` -> NSOpenPanel choosing files only (single selection).
    * ``save_file`` -> NSSavePanel (new folders allowed, single selection).
    * ``title`` and ``initial_dir`` pass through; ``normalize_pick_options`` already dropped a missing
      ``initial_dir`` to None.
    * ``filters`` are pure extension lists because NSOpenPanel/NSSavePanel have no named filter menu: all filter
      groups merge into one ``allowed_extensions`` list; ``*.*`` means no restriction (None), and folder mode
      never restricts file types.
    * For ``save_file``, ``default_name`` becomes ``nameFieldStringValue_`` and ``default_extension`` is appended
      to it when the name has no dot (matching the existing derivation in ``normalize_pick_options``). The
      ``default_extension`` is also always accepted by the panel: with no filters it becomes the sole allowed
      extension; with a specific filter list it is appended to the allowed extensions when absent. An
      unrestricted filter (``*.*``) still leaves ``allowed_extensions`` as None.
    """
    if options.mode == "folder":
        return DarwinDialogSpec(
            kind="open",
            can_choose_files=False,
            can_choose_directories=True,
            can_create_directories=True,
            allows_multiple_selection=False,
            title=options.title,
            allowed_extensions=None,
            name=None,
            initial_dir=options.initial_dir,
        )
    if options.mode == "file":
        return DarwinDialogSpec(
            kind="open",
            can_choose_files=True,
            can_choose_directories=False,
            can_create_directories=False,
            allows_multiple_selection=False,
            title=options.title,
            allowed_extensions=_darwin_allowed_extensions(options.filters),
            name=None,
            initial_dir=options.initial_dir,
        )
    if options.mode == "save_file":
        allowed = _darwin_allowed_extensions(options.filters)
        name = options.default_name
        if name and options.default_extension and "." not in name:
            name = f"{name}.{options.default_extension}"
        if options.default_extension:
            extension = options.default_extension.lower()
            if not options.filters:
                allowed = (extension,)
            elif allowed is not None and extension not in allowed:
                allowed = (*allowed, extension)
        return DarwinDialogSpec(
            kind="save",
            can_choose_files=True,
            can_choose_directories=False,
            can_create_directories=True,
            allows_multiple_selection=False,
            title=options.title,
            allowed_extensions=allowed,
            name=name,
            initial_dir=options.initial_dir,
        )
    raise ValueError(f"Unsupported pick mode: {options.mode}")


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _COMDLG_FILTERSPEC(ctypes.Structure):
    _fields_ = [
        ("pszName", wintypes.LPCWSTR),
        ("pszSpec", wintypes.LPCWSTR),
    ]


def _guid_from_string(text: str) -> _GUID:
    ole32 = ctypes.windll.ole32
    ole32.IIDFromString.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(_GUID)]
    ole32.IIDFromString.restype = ctypes.c_long
    guid = _GUID()
    hr = ole32.IIDFromString(text, ctypes.byref(guid))
    if hr < 0:
        raise OSError(f"IIDFromString failed for {text}: 0x{hr & 0xFFFFFFFF:08X}")
    return guid


def _vtable_func(ptr: ctypes.c_void_p, index: int, restype, *argtypes):
    vtable = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    proto = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    return proto(vtable[index])


def _release(ptr: ctypes.c_void_p | None) -> None:
    if ptr and ptr.value:
        release = _vtable_func(ptr, 2, wintypes.ULONG)
        release(ptr)


def _check_hr(hr: int, action: str) -> None:
    if hr < 0:
        raise OSError(f"{action} failed with HRESULT 0x{hr & 0xFFFFFFFF:08X}")


def _create_file_dialog(mode: str) -> ctypes.c_void_p:
    ole32 = ctypes.windll.ole32
    ole32.CoCreateInstance.argtypes = [
        ctypes.POINTER(_GUID),
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_GUID),
        ctypes.POINTER(ctypes.c_void_p),
    ]
    ole32.CoCreateInstance.restype = ctypes.c_long
    if mode == "save_file":
        clsid = _guid_from_string(CLSID_FILE_SAVE_DIALOG)
        iid = _guid_from_string(IID_IFILE_SAVE_DIALOG)
    else:
        clsid = _guid_from_string(CLSID_FILE_OPEN_DIALOG)
        iid = _guid_from_string(IID_IFILE_OPEN_DIALOG)
    dialog = ctypes.c_void_p()
    _check_hr(
        ole32.CoCreateInstance(ctypes.byref(clsid), None, CLSCTX_INPROC_SERVER, ctypes.byref(iid), ctypes.byref(dialog)),
        "CoCreateInstance(FileDialog)",
    )
    return dialog


def _configure_dialog(dialog: ctypes.c_void_p, options: PickOptions) -> None:
    get_options = _vtable_func(dialog, 10, ctypes.c_long, ctypes.POINTER(wintypes.DWORD))
    set_options = _vtable_func(dialog, 9, ctypes.c_long, wintypes.DWORD)
    flags = wintypes.DWORD(0)
    _check_hr(get_options(dialog, ctypes.byref(flags)), "IFileDialog.GetOptions")
    next_flags = flags.value | FOS_NOCHANGEDIR | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST
    if options.mode == "folder":
        next_flags |= FOS_PICKFOLDERS
    elif options.mode == "file":
        next_flags |= FOS_FILEMUSTEXIST
    elif options.mode == "save_file":
        next_flags |= FOS_OVERWRITEPROMPT
    _check_hr(set_options(dialog, next_flags), "IFileDialog.SetOptions")

    if options.title:
        set_title = _vtable_func(dialog, 17, ctypes.c_long, wintypes.LPCWSTR)
        _check_hr(set_title(dialog, options.title), "IFileDialog.SetTitle")
    if options.mode != "folder" and options.filters:
        array_type = _COMDLG_FILTERSPEC * len(options.filters)
        specs = array_type(*(_COMDLG_FILTERSPEC(name, pattern) for name, pattern in options.filters))
        set_file_types = _vtable_func(dialog, 4, ctypes.c_long, wintypes.UINT, ctypes.POINTER(_COMDLG_FILTERSPEC))
        _check_hr(set_file_types(dialog, len(options.filters), specs), "IFileDialog.SetFileTypes")
    if options.default_name:
        set_file_name = _vtable_func(dialog, 15, ctypes.c_long, wintypes.LPCWSTR)
        _check_hr(set_file_name(dialog, options.default_name), "IFileDialog.SetFileName")
    if options.mode == "save_file" and options.default_extension:
        set_default_ext = _vtable_func(dialog, 22, ctypes.c_long, wintypes.LPCWSTR)
        _check_hr(set_default_ext(dialog, options.default_extension), "IFileDialog.SetDefaultExtension")
    if options.initial_dir:
        shell32 = ctypes.windll.shell32
        shell32.SHCreateItemFromParsingName.argtypes = [
            wintypes.LPCWSTR,
            ctypes.c_void_p,
            ctypes.POINTER(_GUID),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        shell32.SHCreateItemFromParsingName.restype = ctypes.c_long
        folder_item = ctypes.c_void_p()
        iid_item = _guid_from_string(IID_ISHELL_ITEM)
        hr = shell32.SHCreateItemFromParsingName(options.initial_dir, None, ctypes.byref(iid_item), ctypes.byref(folder_item))
        if hr >= 0 and folder_item.value:
            try:
                set_folder = _vtable_func(dialog, 12, ctypes.c_long, ctypes.c_void_p)
                set_folder(dialog, folder_item)
            finally:
                _release(folder_item)


def _run_sta_dialog(options: PickOptions) -> str | None:
    ole32 = ctypes.windll.ole32
    ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    ole32.CoInitializeEx.restype = ctypes.c_long
    ole32.CoUninitialize.argtypes = []
    ole32.CoUninitialize.restype = None
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoTaskMemFree.restype = None

    hr_init = ole32.CoInitializeEx(None, COINIT_APARTMENTTHREADED)
    if hr_init < 0:
        raise OSError(f"CoInitializeEx failed with HRESULT 0x{hr_init & 0xFFFFFFFF:08X}")
    dialog = None
    result_item = None
    try:
        dialog = _create_file_dialog(options.mode)
        _configure_dialog(dialog, options)
        show = _vtable_func(dialog, 3, ctypes.c_long, wintypes.HWND)
        hr_show = show(dialog, None)
        if (hr_show & 0xFFFFFFFF) == HRESULT_CANCELLED:
            return None
        _check_hr(hr_show, "IFileDialog.Show")
        get_result = _vtable_func(dialog, 20, ctypes.c_long, ctypes.POINTER(ctypes.c_void_p))
        result_item = ctypes.c_void_p()
        _check_hr(get_result(dialog, ctypes.byref(result_item)), "IFileDialog.GetResult")
        get_display_name = _vtable_func(result_item, 5, ctypes.c_long, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR))
        raw_path = wintypes.LPWSTR()
        _check_hr(get_display_name(result_item, SIGDN_FILESYSPATH, ctypes.byref(raw_path)), "IShellItem.GetDisplayName")
        try:
            return raw_path.value
        finally:
            if raw_path:
                ole32.CoTaskMemFree(raw_path)
    finally:
        _release(result_item)
        _release(dialog)
        ole32.CoUninitialize()


def pick_path(raw_options: dict[str, Any]) -> str | None:
    """Open a native file/folder/save dialog and return the selected path.

    Windows runs COM IFileOpenDialog/IFileSaveDialog on an isolated STA thread; macOS shows NSOpenPanel/NSSavePanel
    on the AppKit main thread; other platforms raise NotImplementedError. Options are validated on every platform.
    """
    options = normalize_pick_options(raw_options)
    if sys.platform == "darwin":
        return _run_darwin_dialog(options)
    if sys.platform != "win32":
        raise NotImplementedError("Native path picker is only supported on Windows and macOS")
    outcome: dict[str, Any] = {"path": None, "error": None}

    def worker() -> None:
        try:
            outcome["path"] = _run_sta_dialog(options)
        except BaseException as exc:  # noqa: BLE001
            outcome["error"] = exc

    thread = threading.Thread(target=worker, name="talyx-path-picker", daemon=True)
    thread.start()
    thread.join()
    if outcome["error"] is not None:
        raise outcome["error"]
    return outcome["path"]


def _darwin_appkit():
    """Lazy AppKit/Foundation lookup for macOS dialogs: ``(NSModalResponseOK, NSOpenPanel, NSSavePanel, NSURL)``."""
    from AppKit import NSModalResponseOK, NSOpenPanel, NSSavePanel
    from Foundation import NSURL

    return NSModalResponseOK, NSOpenPanel, NSSavePanel, NSURL


def _show_darwin_panel(spec: DarwinDialogSpec, appkit=None) -> str | None:
    """Present the NSOpenPanel/NSSavePanel described by ``spec`` and return the selected path, or None.

    ``appkit`` is an injectable ``(NSModalResponseOK, NSOpenPanel, NSSavePanel, NSURL)`` tuple for tests; when
    omitted the real AppKit/Foundation classes are imported lazily, so importing this module never needs PyObjC.
    Must run on the AppKit main thread (see :func:`_run_darwin_dialog`).
    """
    if appkit is None:
        appkit = _darwin_appkit()
    ok_response, open_panel_class, save_panel_class, nsurl_class = appkit
    if spec.kind == "save":
        panel = save_panel_class.savePanel()
    else:
        panel = open_panel_class.openPanel()
        panel.setCanChooseFiles_(spec.can_choose_files)
        panel.setCanChooseDirectories_(spec.can_choose_directories)
        panel.setAllowsMultipleSelection_(spec.allows_multiple_selection)
    panel.setCanCreateDirectories_(spec.can_create_directories)
    if spec.title is not None:
        panel.setTitle_(spec.title)
    if spec.initial_dir is not None:
        panel.setDirectoryURL_(nsurl_class.fileURLWithPath_(spec.initial_dir))
    if spec.allowed_extensions is not None:
        panel.setAllowedFileTypes_(list(spec.allowed_extensions))
    if spec.kind == "save" and spec.name is not None:
        panel.setNameFieldStringValue_(spec.name)
    if panel.runModal() != ok_response:
        return None
    url = panel.URL()
    if url is None:
        return None
    path = url.path()
    return str(path) if path is not None else None


def _run_darwin_dialog(options: PickOptions) -> str | None:
    """Show the macOS panel on the AppKit main thread and return the selected path."""
    from . import cocoa

    spec = darwin_dialog_spec(options)
    return cocoa.call_on_main(lambda: _show_darwin_panel(spec), timeout=PICKER_TIMEOUT)
