#!/usr/bin/env python3
"""Draw the MeowTap mark: a glass cat on a magenta disc. No photo crop."""

import importlib.util
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

spec = importlib.util.spec_from_file_location('make_icon', Path(__file__).with_name('make-icon.py'))
make_icon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(make_icon)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


def disc(size):
    image = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    pixels = image.load()
    center = (size - 1) / 2
    radius = size * 0.46
    top = (255, 92, 168)
    bottom = (108, 72, 255)
    for y in range(size):
        for x in range(size):
            dx = x - center
            dy = y - center
            dist = (dx * dx + dy * dy) ** 0.5
            if dist > radius:
                continue
            t = min(1, max(0, (y / size) * 0.72 + (dist / radius) * 0.28))
            color = lerp(top, bottom, t)
            edge = (radius - dist) / max(1, size * 0.012)
            alpha = 255 if edge >= 1 else int(255 * max(0, edge))
            pixels[x, y] = (*color, alpha)
    shine = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(shine)
    draw.ellipse((size * 0.22, size * 0.1, size * 0.72, size * 0.42), fill=(255, 255, 255, 46))
    shine = shine.filter(ImageFilter.GaussianBlur(radius=size * 0.03))
    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).ellipse(
        (center - radius, center - radius, center + radius, center + radius),
        fill=255,
    )
    image.paste(shine, (0, 0), shine)
    # Keep the shine inside the disc.
    blank = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    blank.paste(image, (0, 0), mask)
    return blank


def cat(size):
    layer = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    s = size
    white = (255, 248, 252, 255)
    ear = (255, 214, 232, 255)
    ink = (28, 8, 24, 255)
    draw.polygon(
        [(s * 0.30, s * 0.48), (s * 0.20, s * 0.14), (s * 0.48, s * 0.36)],
        fill=white,
    )
    draw.polygon(
        [(s * 0.70, s * 0.48), (s * 0.80, s * 0.14), (s * 0.52, s * 0.36)],
        fill=white,
    )
    draw.polygon(
        [(s * 0.33, s * 0.44), (s * 0.27, s * 0.24), (s * 0.44, s * 0.38)],
        fill=ear,
    )
    draw.polygon(
        [(s * 0.67, s * 0.44), (s * 0.73, s * 0.24), (s * 0.56, s * 0.38)],
        fill=ear,
    )
    draw.ellipse((s * 0.22, s * 0.34, s * 0.78, s * 0.86), fill=white)
    draw.ellipse((s * 0.33, s * 0.48, s * 0.46, s * 0.64), fill=ink)
    draw.ellipse((s * 0.54, s * 0.48, s * 0.67, s * 0.64), fill=ink)
    draw.ellipse((s * 0.36, s * 0.51, s * 0.40, s * 0.555), fill=(255, 255, 255, 235))
    draw.ellipse((s * 0.57, s * 0.51, s * 0.61, s * 0.555), fill=(255, 255, 255, 235))
    draw.polygon(
        [(s * 0.50, s * 0.64), (s * 0.465, s * 0.70), (s * 0.535, s * 0.70)],
        fill=(255, 61, 138, 255),
    )
    return layer


def render(size):
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 255))
    canvas.alpha_composite(disc(size))
    canvas.alpha_composite(cat(size))
    return canvas


def main():
    root = Path(__file__).resolve().parents[1]
    assets = root / 'desktop' / 'assets'
    renderer = root / 'desktop' / 'src' / 'renderer' / 'icon.png'
    master = render(1024)
    assets.mkdir(parents=True, exist_ok=True)
    master.resize((512, 512), Image.Resampling.LANCZOS).save(assets / 'icon.png', format='PNG')
    master.resize((256, 256), Image.Resampling.LANCZOS).save(renderer, format='PNG')
    sizes = [16, 24, 32, 48, 64, 128, 256]
    icons = [master.resize((size, size), Image.Resampling.LANCZOS) for size in sizes]
    make_icon.save_ico(assets / 'icon.ico', icons)
    print(f'wrote {assets / "icon.png"}')


if __name__ == '__main__':
    main()
