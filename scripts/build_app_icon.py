#!/usr/bin/env python3
"""Build `host/desktop/talyx-macos.png`, the macOS application icon.

macOS app icons are not square tiles: they are a rounded tile inset in a square canvas (Apple's Big Sur grid is 824
of 1024 pixels, with continuous corners about 22.5% of the tile) and carry a soft shadow in the artwork. Handing the
Dock a full-bleed square image (what the Windows .ico is) shows a hard square next to every other app, so this script
builds the system-shaped PNG that `host/desktop/app.py` gives pywebview. The menu bar item keeps the square .ico
badge; only the Dock image is reshaped.

The tile also gets the glassy edge every macOS icon has: a light falling from the top, a narrow bright band at the
top edge, a soft highlight above the tile's centre and a darker lower edge, plus a 2 px rim light along the top edge.
Light bounces back up from below too: a faint upward sheen, a soft highlight under the tile's centre and a thin rim
along the lower edge, so the bottom of the tile catches light like the rest of the glass instead of only darkening.
The black TALYX tile otherwise reads as a flat hole in the Dock.

Run from the repository root after the logo changes; the committed PNG is what the desktop loads at runtime.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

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
# The glass: a wide soft sheen from the top edge, a narrow brighter band right at the edge, a soft highlight centred
# above the tile, a darker lower half and a 2 px rim light along the upper edges (alpha values are 0-255).
SHEEN_ALPHA = 34
SHEEN_FADE = 0.38
EDGE_SHEEN_ALPHA = 58
EDGE_SHEEN_FADE = 0.07
HIGHLIGHT_ALPHA = 52
HIGHLIGHT_RADIUS = (0.64, 0.34)   # across the tile, down the tile
HIGHLIGHT_CENTER_Y = -0.10
SHADE_ALPHA = 54
SHADE_START = 0.60
RIM_ALPHA = 52
RIM_FADE = 0.48
RIM_PIXELS = 2
# The light the glass reflects back up from below: a faint upward sheen, a soft bounce highlight under the tile and a
# thin rim along the lower edge. The lower half only darkens without it, which reads as a hole rather than glass.
BOTTOM_SHEEN_ALPHA = 18
BOTTOM_SHEEN_FADE = 0.26
BOTTOM_EDGE_SHEEN_ALPHA = 46
BOTTOM_EDGE_SHEEN_FADE = 0.035
BOUNCE_ALPHA = 12
BOUNCE_RADIUS = (0.68, 0.30)      # across the tile, down the tile
BOUNCE_CENTER_Y = 1.08
BOTTOM_RIM_ALPHA = 54
BOTTOM_RIM_FADE = 0.34
BOTTOM_RIM_PIXELS = 2


def tile_mask(size=TILE, corner_ratio=CORNER_RATIO):
    """The rounded-tile alpha mask, drawn oversampled and scaled down so the corners are smooth."""
    oversampled = size * SUPERSAMPLE
    mask = Image.new("L", (oversampled, oversampled), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, oversampled - 1, oversampled - 1], radius=round(corner_ratio * oversampled), fill=255
    )
    return mask.resize((size, size), Image.LANCZOS)


def _vertical_alpha(size, lut):
    """A top-to-bottom alpha ramp: `lut` maps 0 (top) .. 255 (bottom) to alpha."""
    return Image.linear_gradient("L").resize((size, size), Image.BILINEAR).point(lut)


def _sheen(size):
    """Light falling from the top: a wide soft falloff plus a narrow, brighter band at the very edge."""

    def lut(grey):
        depth = grey / 255.0
        soft = SHEEN_ALPHA * max(0.0, 1 - depth / SHEEN_FADE) ** 2
        edge = EDGE_SHEEN_ALPHA * max(0.0, 1 - depth / EDGE_SHEEN_FADE) ** 2
        return min(255, round(soft + edge))

    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(_vertical_alpha(size, lut))
    return layer


def _highlight(size):
    """A soft elliptical reflection centred above the tile (an ellipsoid highlight, like glass)."""
    rows, columns = np.mgrid[0:size, 0:size]
    across = (columns - 0.5 * size) / (HIGHLIGHT_RADIUS[0] * size)
    down = (rows - HIGHLIGHT_CENTER_Y * size) / (HIGHLIGHT_RADIUS[1] * size)
    alpha = np.clip(1 - np.sqrt(across**2 + down**2), 0, 1) ** 2 * HIGHLIGHT_ALPHA
    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(Image.fromarray(alpha.astype("uint8"), "L"))
    return layer


def _shade(size):
    """The lower edge absorbs light, so the tile looks like a solid object rather than a flat fill."""

    def lut(grey):
        depth = grey / 255.0
        if depth <= SHADE_START:
            return 0
        return min(255, round(SHADE_ALPHA * ((depth - SHADE_START) / (1 - SHADE_START)) ** 2))

    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    layer.putalpha(_vertical_alpha(size, lut))
    return layer


def _rim(size, mask):
    """A thin bright line just inside the upper edge: the glass edge of current macOS icons."""
    inside = mask.filter(ImageFilter.MinFilter(2 * RIM_PIXELS + 1))
    edge = ImageChops.subtract(mask, inside)

    def lut(grey):
        return int(RIM_ALPHA * max(0.0, 1 - (grey / 255.0) / RIM_FADE) ** 2)

    edge = ImageChops.multiply(edge, _vertical_alpha(size, lut))
    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(edge)
    return layer


def _bottom_sheen(size):
    """Light reflected back up from below: a wide soft falloff plus a narrow, brighter band at the lower edge."""

    def lut(grey):
        depth = 1 - grey / 255.0
        soft = BOTTOM_SHEEN_ALPHA * max(0.0, 1 - depth / BOTTOM_SHEEN_FADE) ** 2
        edge = BOTTOM_EDGE_SHEEN_ALPHA * max(0.0, 1 - depth / BOTTOM_EDGE_SHEEN_FADE) ** 2
        return min(255, round(soft + edge))

    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(_vertical_alpha(size, lut))
    return layer


def _bounce(size):
    """A soft elliptical reflection below the tile (the light the top highlight throws back off the surface)."""
    rows, columns = np.mgrid[0:size, 0:size]
    across = (columns - 0.5 * size) / (BOUNCE_RADIUS[0] * size)
    down = (rows - BOUNCE_CENTER_Y * size) / (BOUNCE_RADIUS[1] * size)
    alpha = np.clip(1 - np.sqrt(across**2 + down**2), 0, 1) ** 2 * BOUNCE_ALPHA
    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(Image.fromarray(alpha.astype("uint8"), "L"))
    return layer


def _bottom_rim(size, mask):
    """A thin bright line just inside the lower edge: the glass edge catching the light bounced from below."""
    inside = mask.filter(ImageFilter.MinFilter(2 * BOTTOM_RIM_PIXELS + 1))
    edge = ImageChops.subtract(mask, inside)

    def lut(grey):
        return int(BOTTOM_RIM_ALPHA * max(0.0, 1 - (1 - grey / 255.0) / BOTTOM_RIM_FADE) ** 2)

    edge = ImageChops.multiply(edge, _vertical_alpha(size, lut))
    layer = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    layer.putalpha(edge)
    return layer


def glass_layers(tile):
    """The white/black light layers that give the tile its sheen, clipped to the tile's rounded corners."""
    size = tile.width
    mask = tile.getchannel("A")
    layers = [layer for layer in (_sheen(size), _highlight(size), _shade(size), _rim(size, mask),
                                 _bottom_sheen(size), _bounce(size), _bottom_rim(size, mask)) if layer is not None]
    for layer in layers:
        layer.putalpha(ImageChops.multiply(layer.getchannel("A"), mask))
    return layers


def build(logo=LOGO, canvas=CANVAS, tile=TILE, shadow=True, glass=True):
    """The app icon as an RGBA image: the logo flattened onto its black tile, rounded, inset, glossy, with the shadow."""
    with Image.open(logo) as source:
        badge = source.convert("RGBA")
    # The repository logo already has rounded corners and a shadow of its own; flatten it back onto its black tile
    # so this script owns the shape instead of inheriting a second, smaller rounding.
    flat = Image.new("RGBA", badge.size, (0, 0, 0, 255))
    flat.alpha_composite(badge)
    rounded = flat.resize((tile, tile), Image.LANCZOS)
    rounded.putalpha(tile_mask(tile))
    for layer in glass_layers(rounded) if glass else []:
        rounded = Image.alpha_composite(rounded, layer)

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
    parser.add_argument("--no-glass", action="store_true", help="skip the glossy edge layers")
    arguments = parser.parse_args()
    icon = build(arguments.logo, shadow=not arguments.no_shadow, glass=not arguments.no_glass)
    arguments.output.parent.mkdir(parents=True, exist_ok=True)
    icon.save(arguments.output, format="PNG", optimize=True)
    try:
        shown = arguments.output.relative_to(ROOT)
    except ValueError:
        shown = arguments.output
    print(f"{shown}: {icon.width}x{icon.height}, tile {TILE}, {arguments.output.stat().st_size} bytes")


if __name__ == "__main__":
    main()
