#!/usr/bin/env python3
"""Crop a wide photo to a square centered on the face and write PNG + ICO."""

import io
import struct
import sys
from pathlib import Path

from PIL import Image


def face_center(image):
    gray = image.convert('L')
    width, height = gray.size
    pixels = gray.load()
    total = 0
    sum_x = 0
    sum_y = 0
    # The face is the bright mass; the night background stays under the cutoff.
    for y in range(0, height, 2):
        for x in range(0, width, 2):
            value = pixels[x, y]
            if value < 80:
                continue
            sum_x += x * value
            sum_y += y * value
            total += value
    if total == 0:
        return width / 2, height / 2
    return sum_x / total, sum_y / total


def save_ico(path, images):
    blobs = []
    for image in images:
        buffer = io.BytesIO()
        image.save(buffer, format='PNG')
        blobs.append(buffer.getvalue())
    with path.open('wb') as handle:
        handle.write(struct.pack('<HHH', 0, 1, len(images)))
        offset = 6 + 16 * len(images)
        for image, blob in zip(images, blobs):
            side_w = 0 if image.width >= 256 else image.width
            side_h = 0 if image.height >= 256 else image.height
            handle.write(struct.pack('<BBBBHHII', side_w, side_h, 0, 0, 1, 32, len(blob), offset))
            offset += len(blob)
        for blob in blobs:
            handle.write(blob)


def main():
    source = Path(sys.argv[1])
    assets = Path(sys.argv[2])
    renderer_icon = Path(sys.argv[3])
    image = Image.open(source).convert('RGBA')
    width, height = image.size
    center_x, center_y = face_center(image)
    side = min(width, height)
    left = max(0, min(int(round(center_x - side / 2)), width - side))
    top = max(0, min(int(round(center_y - side / 2)), height - side))
    crop = image.crop((left, top, left + side, top + side))
    print(f'source {width}x{height} face {center_x:.1f},{center_y:.1f} crop {left},{top} {side}')

    assets.mkdir(parents=True, exist_ok=True)
    renderer_icon.parent.mkdir(parents=True, exist_ok=True)
    crop.resize((512, 512), Image.Resampling.LANCZOS).save(assets / 'icon.png', format='PNG')
    crop.resize((256, 256), Image.Resampling.LANCZOS).save(renderer_icon, format='PNG')
    sizes = [16, 24, 32, 48, 64, 128, 256]
    icons = [crop.resize((size, size), Image.Resampling.LANCZOS) for size in sizes]
    save_ico(assets / 'icon.ico', icons)

    data = (assets / 'icon.ico').read_bytes()
    count = struct.unpack_from('<H', data, 4)[0]
    print(f'ico entries {count}')
    for index in range(count):
        entry = struct.unpack_from('<BBBBHHII', data, 6 + index * 16)
        print(f'  {entry[0] or 256}x{entry[1] or 256} bytes={entry[6]}')


if __name__ == '__main__':
    main()
