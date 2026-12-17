#!/usr/bin/env python3
"""Build the MeowTap mark from the project portrait and write PNG + ICO."""

import importlib.util
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

spec = importlib.util.spec_from_file_location('make_icon', Path(__file__).with_name('make-icon.py'))
make_icon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(make_icon)


def portrait_crop(image):
    width, height = image.size
    center_x, center_y = make_icon.face_center(image)
    side = min(width, height)
    left = max(0, min(int(round(center_x - side / 2)), width - side))
    top = max(0, min(int(round(center_y - side / 2)), height - side))
    print(f'logo source {width}x{height} face {center_x:.1f},{center_y:.1f} crop {left},{top} {side}')
    return image.crop((left, top, left + side, top + side))


def badge(portrait):
    size = 512
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 255))
    inset = 36
    photo = portrait.resize((size - inset * 2, size - inset * 2), Image.Resampling.LANCZOS).convert('RGBA')
    mask = Image.new('L', photo.size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, photo.width - 1, photo.height - 1), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(0.6))
    plate = Image.new('RGBA', photo.size, (0, 0, 0, 0))
    plate.paste(photo, (0, 0), mask)
    canvas.paste(plate, (inset, inset), plate)
    draw = ImageDraw.Draw(canvas)
    ring = (inset - 8, inset - 8, size - inset + 7, size - inset + 7)
    draw.ellipse(ring, outline=(255, 255, 255, 210), width=3)
    draw.ellipse(ring, outline=(255, 255, 255, 70), width=10)
    highlight = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    shade = ImageDraw.Draw(highlight)
    shade.pieslice((inset + 8, inset - 10, size - inset, size * 0.62), 200, 340, fill=(255, 255, 255, 42))
    canvas = Image.alpha_composite(canvas, highlight)
    return canvas


def main():
    source = Path(sys.argv[1])
    assets = Path(sys.argv[2])
    renderer_icon = Path(sys.argv[3])
    image = Image.open(source).convert('RGBA')
    mark = badge(portrait_crop(image))
    assets.mkdir(parents=True, exist_ok=True)
    renderer_icon.parent.mkdir(parents=True, exist_ok=True)
    mark.save(assets / 'icon.png', format='PNG')
    renderer_icon_image = mark.resize((256, 256), Image.Resampling.LANCZOS)
    renderer_icon_image.save(renderer_icon, format='PNG')
    sizes = [16, 24, 32, 48, 64, 128, 256]
    icons = [mark.resize((size, size), Image.Resampling.LANCZOS) for size in sizes]
    make_icon.save_ico(assets / 'icon.ico', icons)
    print(f'wrote {assets / "icon.png"} and {renderer_icon}')


if __name__ == '__main__':
    main()
