"""Recycling on macOS moves a folder into the user's Trash with an atomic rename, never a permanent delete.

The Trash root is monkeypatched in every test, so the operator's real Trash is never touched.
"""
import errno
import sys

import pytest
from talyx_sdk import recycle as recycling

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="macOS Trash recycling")


def fake_trash(tmp_path, monkeypatch):
    """Point the platform helper at a disposable directory and return that root."""
    root = tmp_path / "Trash"
    monkeypatch.setattr(recycling, "_macos_trash_root", lambda: root)
    return root


def test_directory_tree_moves_into_trash_with_contents(tmp_path, monkeypatch):
    root = fake_trash(tmp_path, monkeypatch)
    folder = tmp_path / "workspace"
    (folder / "notes").mkdir(parents=True)
    (folder / "main.py").write_text("print('keep')\n", encoding="utf-8")
    (folder / "notes" / "btc.md").write_text("Breakout\n", encoding="utf-8")
    stat = folder.stat()

    recycling.recycle_directory(folder, expected_identity=(stat.st_dev, stat.st_ino))

    assert not folder.exists()
    moved = root / "workspace"
    assert moved.is_dir()
    assert (moved / "main.py").read_text(encoding="utf-8") == "print('keep')\n"
    assert (moved / "notes" / "btc.md").read_text(encoding="utf-8") == "Breakout\n"


def test_collision_uses_finder_numbered_suffix(tmp_path, monkeypatch):
    root = fake_trash(tmp_path, monkeypatch)
    (root / "workspace").mkdir(parents=True)
    (root / "workspace" / "older.txt").write_text("older\n", encoding="utf-8")
    (root / "workspace 2").mkdir()
    folder = tmp_path / "workspace"
    folder.mkdir()
    (folder / "newer.txt").write_text("newer\n", encoding="utf-8")

    recycling.recycle_directory(folder)

    assert (root / "workspace" / "older.txt").read_text(encoding="utf-8") == "older\n"
    assert (root / "workspace 2").is_dir()
    assert (root / "workspace 3" / "newer.txt").read_text(encoding="utf-8") == "newer\n"


def test_expected_identity_mismatch_raises_and_leaves_tree_in_place(tmp_path, monkeypatch):
    root = fake_trash(tmp_path, monkeypatch)
    folder = tmp_path / "workspace"
    folder.mkdir()
    (folder / "keep.txt").write_text("keep\n", encoding="utf-8")

    with pytest.raises(OSError, match="replaced"):
        recycling.recycle_directory(folder, expected_identity=(0, 0))

    assert (folder / "keep.txt").read_text(encoding="utf-8") == "keep\n"
    assert not root.exists()


def test_cross_volume_move_raises_and_leaves_tree_in_place(tmp_path, monkeypatch):
    root = fake_trash(tmp_path, monkeypatch)
    folder = tmp_path / "workspace"
    folder.mkdir()
    (folder / "keep.txt").write_text("keep\n", encoding="utf-8")

    def cross_volume_move(source, destination):
        raise OSError(errno.EXDEV, "Cross-device link", str(source))

    monkeypatch.setattr(recycling.os, "rename", cross_volume_move)

    with pytest.raises(OSError, match="different volume"):
        recycling.recycle_directory(folder)

    assert (folder / "keep.txt").read_text(encoding="utf-8") == "keep\n"
    assert not (root / "workspace").exists()


def test_path_with_spaces_moves_into_trash(tmp_path, monkeypatch):
    root = fake_trash(tmp_path, monkeypatch)
    folder = tmp_path / "My Workspace"
    (folder / "some notes").mkdir(parents=True)
    (folder / "some notes" / "read me.txt").write_text("spaces\n", encoding="utf-8")

    recycling.recycle_directory(folder)

    moved = root / "My Workspace"
    assert not folder.exists()
    assert (moved / "some notes" / "read me.txt").read_text(encoding="utf-8") == "spaces\n"


def test_a_recycled_file_also_goes_to_trash(tmp_path, monkeypatch):
    # Agent changes recycle user-edited files through the same public function.
    root = fake_trash(tmp_path, monkeypatch)
    path = tmp_path / "draft.txt"
    path.write_text("edited by the user\n", encoding="utf-8")

    recycling.recycle_directory(path)

    assert not path.exists()
    assert (root / "draft.txt").read_text(encoding="utf-8") == "edited by the user\n"
