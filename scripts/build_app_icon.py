#!/usr/bin/env python3
"""Build `host/desktop/talyx-macos.png`, the macOS application icon.

macOS app icons are not square tiles: they are a rounded tile inset in a square canvas (Apple's Big Sur grid is 824
of 1024 pixels, with continuous corners about 22.5% of the tile) and carry a soft shadow in the artwork. Handing the
Dock a full-bleed square image (what the Windows .ico is) shows a hard square next to every other app, so this script
builds the system-shaped PNG that `host/desktop/app.py` gives pywebview. The menu bar item keeps the square .ico
badge; only the Dock image is reshaped.

Run from the repository root after the logo changes; the committed PNG is what the desktop loads at runtime.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
LOGO = ROOT / ".github" / "assets" / "logo.png"
OUTPUT = ROOT / "host" / "desktop" / "talyx-macos.png"

# The macOS icon grid: a square canvas whose artwork is a rounded tile inset by this much, with the system's corners.
CANVAS = 1024
TILE = 824
CORNER_RATIO = 0.225
# The tile's shadow (part of Apple's icon artwork, not drawn by the Dock): black, a little below the tile.
SHADOW_BLUR = 24
SHADOW_OFFSET = 6
SHADOW_ALPHA = 120
SUPERSAMPLE = 4


def tile_mask(size=TILE, corner_ratio=CORNER_RATIO):
    """The rounded-tile alpha mask, drawn oversampled and scaled down so the corners are smooth."""
    oversampled = size * SUPERSAMPLE
    mask = Image.new("L", (oversampled, oversampled), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, oversampled - 1, oversampled - 1], radius=round(corner_ratio * oversampled), fill=255
    )
    return mask.resize((size, size), Image.LANCZOS)


def build(logo=LOGO, canvas=CANVAS, tile=TILE, shadow=True):
    """The app icon as an RGBA image: the logo flattened onto its black tile, rounded, inset, with the system shadow."""
    with Image.open(logo) as source:
        badge = source.convert("RGBA")
    # The repository logo already has rounded corners and a shadow of its own; flatten it back onto its black tile
    # so this script owns the shape instead of inheriting a second, smaller rounding.
    flat = Image.new("RGBA", badge.size, (0, 0, 0, 255))
    flat.alpha_composite(badge)
    rounded = flat.resize((tile, tile), Image.LANCZOS)
    rounded.putalpha(tile_mask(tile))

    icon = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    origin = (canvas - tile) // 2
    if shadow:
        spread = rounded.getchannel("A").filter(ImageFilter.GaussianBlur(SHADOW_BLUR))
        shadow_layer = Image.new("RGBA", (tile, tile), (0, 0, 0, 0))
        shadow_layer.putalpha(spread.point(lambda value: value * SHADOW_ALPHA // 255))
        icon.alpha_composite(shadow_layer, (origin, origin + SHADOW_OFFSET))
    icon.alpha_composite(rounded, (origin, origin))
    return icon


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--logo", type=Path, default=LOGO, help="source artwork (default: the repository logo)")
    parser.add_argument("--output", type=Path, default=OUTPUT, help="PNG to write")
    parser.add_argument("--no-shadow", action="store_true", help="leave the tile flat (no artwork shadow)")
    arguments = parser.parse_args()
    icon = build(arguments.logo, shadow=not arguments.no_shadow)
    arguments.output.parent.mkdir(parents=True, exist_ok=True)
    icon.save(arguments.output, format="PNG", optimize=True)
    try:
        shown = arguments.output.relative_to(ROOT)
    except ValueError:
        shown = arguments.output
    print(f"{shown}: {icon.width}x{icon.height}, tile {TILE}, {arguments.output.stat().st_size} bytes")


if __name__ == "__main__":
    main()
