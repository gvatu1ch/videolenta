#!/usr/bin/env python3
"""Build the MeowTap mark from the supplied paw logo. No redraw, no crop of a face."""

import importlib.util
from pathlib import Path

from PIL import Image, ImageFilter

spec = importlib.util.spec_from_file_location('make_icon', Path(__file__).with_name('make-icon.py'))
make_icon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(make_icon)

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'desktop' / 'assets' / 'paw-source.jpg'


def paw_rgba(width):
    image = Image.open(SOURCE).convert('L')
    crop = image.crop((248, 258, 476, 474))
    height = max(1, round(width * crop.height / crop.width))
    crop = crop.resize((width, height), Image.Resampling.LANCZOS)
    crop = crop.filter(ImageFilter.GaussianBlur(radius=max(0.4, width / 700)))
    out = Image.new('RGBA', crop.size, (0, 0, 0, 0))
    src = crop.load()
    dst = out.load()
    for y in range(crop.height):
        for x in range(crop.width):
            # The file is a gray paw on white. Darkness becomes a solid white mark.
            alpha = max(0, min(255, int((232 - src[x, y]) * 4.2)))
            dst[x, y] = (255, 255, 255, alpha)
    return out


def place(canvas, mark):
    x = (canvas.width - mark.width) // 2
    y = (canvas.height - mark.height) // 2
    canvas.alpha_composite(mark, (x, y))
    return canvas


def main():
    if not SOURCE.exists():
        raise SystemExit(f'Нет файла {SOURCE}')
    assets = ROOT / 'desktop' / 'assets'
    renderer = ROOT / 'desktop' / 'src' / 'renderer'
    mark = paw_rgba(760)
    icon = Image.new('RGBA', (1024, 1024), (0, 0, 0, 255))
    place(icon, mark)
    assets.mkdir(parents=True, exist_ok=True)
    icon.resize((512, 512), Image.Resampling.LANCZOS).save(assets / 'icon.png', format='PNG')
    icon.resize((256, 256), Image.Resampling.LANCZOS).save(renderer / 'icon.png', format='PNG')
    bare = Image.new('RGBA', (1024, 1024), (0, 0, 0, 0))
    place(bare, mark)
    bare.resize((512, 512), Image.Resampling.LANCZOS).save(renderer / 'paw.png', format='PNG')
    sizes = [16, 24, 32, 48, 64, 128, 256]
    icons = [icon.resize((size, size), Image.Resampling.LANCZOS) for size in sizes]
    make_icon.save_ico(assets / 'icon.ico', icons)
    print(f'wrote {assets / "icon.png"} and {renderer / "paw.png"}')


if __name__ == '__main__':
    main()
