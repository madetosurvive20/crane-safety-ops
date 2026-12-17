"""
Makes tests/fixtures/png-samples.json: small PNG pictures of every kind the
PNG decoder in src/export/png.ts accepts, written by two encoders that are not
ours (Pillow and ImageMagick) or packed by hand below, each with the pixels
Pillow reads back from it.

The test decodes every sample with the platform's own decoder and expects the
same pixels. Run from the repository root, only when the samples need remaking:

    python3 tests/fixtures/make-png-samples.py

Run twice with the same Pillow and ImageMagick, it writes the same file byte
for byte. Needs Pillow, numpy and ImageMagick's `convert`. The tests need none
of them.
"""
import base64
import json
import random
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path

import numpy as np
import PIL
from PIL import Image

W, H = 13, 7  # not a multiple of eight, so a row of a one-bit picture ends part-way through a byte
random.seed(20261215)


def picture(mode):
    """A gradient with some noise and a transparent corner: every row filter has something to do."""
    im = Image.new('RGBA', (W, H))
    for y in range(H):
        for x in range(W):
            r = (x * 19 + y * 3) % 256
            g = (x * 5 + y * 31 + random.randrange(0, 9)) % 256
            b = (255 - x * 17 + random.randrange(0, 5)) % 256
            a = 0 if (x < 3 and y < 2) else (random.choice([40, 110, 255]) if x % 4 == 0 else 255)
            im.putpixel((x, y), (r, g, b, a))
    return im if mode == 'RGBA' else im.convert(mode)


def ties_picture():
    """
    A picture drawn so that a Paeth row has ties to settle.

    The Paeth filter guesses each byte from three neighbours (the byte to its left, the one above, the one above-left),
    taking whichever is nearest to left + above - above-left. When two are equally near, PNG says which wins: left
    before above, above before above-left. Here left and above-left tie, and differ, in every byte of red and of
    opacity; above and above-left tie, and differ, in every byte of green and of blue (each pair once rising and once
    falling). A decoder that settles either tie the other way reads other colours. The third tie, left with above,
    cannot change a pixel: the two are then the same number, or above-left is nearer than both.
    """
    im = Image.new('RGBA', (W, H))
    for y in range(H):
        for x in range(W):
            im.putpixel((x, y), (100 + 5 * x - 10 * y, 150 - 10 * x + 5 * y, 100 + 10 * x - 5 * y, 195 - 5 * x + 10 * y))
    return im


def paeth_ties(im, row_filters):
    """How many bytes of the Paeth rows have a tie that decides the pixel: left with above-left, and above with above-left."""
    width, height = im.size
    pixels = im.tobytes()
    stride = width * 4
    left_or_upper_left = up_or_upper_left = 0
    for y in range(height):
        if row_filters[y % len(row_filters)] != 4:
            continue
        row = pixels[y * stride:(y + 1) * stride]
        above = pixels[(y - 1) * stride:y * stride] if y else bytes(stride)
        for i in range(stride):
            left = row[i - 4] if i >= 4 else 0
            up = above[i]
            corner = above[i - 4] if i >= 4 else 0
            p = left + up - corner
            a, b, c = abs(p - left), abs(p - up), abs(p - corner)
            if a == c and a < b and left != corner:
                left_or_upper_left += 1
            if b == c and b < a and up != corner:
                up_or_upper_left += 1
    return {'left_or_upper_left': left_or_upper_left, 'up_or_upper_left': up_or_upper_left}


def filters_used(data):
    """Which row filters a PNG file uses, read from its data without decoding the picture."""
    at, idat, header = 8, b'', None
    while at < len(data):
        (length,) = struct.unpack('>I', data[at:at + 4])
        kind = data[at + 4:at + 8]
        body = data[at + 8:at + 8 + length]
        if kind == b'IHDR':
            header = struct.unpack('>IIBBBBB', body)
        if kind == b'IDAT':
            idat += body
        at += 12 + length
    width, height, depth, colour, _, _, interlace = header
    if interlace:
        return None
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colour]
    row = (width * channels * depth + 7) // 8
    raw = zlib.decompress(idat)
    return sorted({raw[y * (row + 1)] for y in range(height)})


def expected(path):
    """The pixels as Pillow reads them: four bytes each. A 16-bit sample is cut to its high byte."""
    im = Image.open(path)
    im.load()
    if im.mode.startswith('I;16') or im.mode == 'I':
        high = (np.array(im).astype(np.uint32) >> 8).astype(np.uint8)
        rgba = np.dstack([high, high, high, np.full_like(high, 255)])
        return rgba.tobytes()
    return im.convert('RGBA').tobytes()


def by_hand(im, row_filters):
    """An RGBA picture as a PNG file, each row packed with the filter named for it (they repeat down the picture)."""
    width, height = im.size
    pixels = im.tobytes()
    stride = width * 4
    raw = bytearray()
    for y in range(height):
        kind = row_filters[y % len(row_filters)]
        row = pixels[y * stride:(y + 1) * stride]
        above = pixels[(y - 1) * stride:y * stride] if y else bytes(stride)
        raw.append(kind)
        for i in range(stride):
            left = row[i - 4] if i >= 4 else 0
            up = above[i]
            corner = above[i - 4] if i >= 4 else 0
            if kind == 0:
                guess = 0
            elif kind == 1:
                guess = left
            elif kind == 2:
                guess = up
            elif kind == 3:
                guess = (left + up) // 2
            else:
                p = left + up - corner
                a, b, c = abs(p - left), abs(p - up), abs(p - corner)
                guess = left if a <= b and a <= c else up if b <= c else corner
            raw.append((row[i] - guess) & 0xFF)

    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))

    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b'')


samples = []


def add(name, encoder, path, **more):
    data = Path(path).read_bytes()
    width, height, depth, colour, _, _, interlace = struct.unpack('>IIBBBBB', data[16:29])
    entry = {'name': name, 'encoder': encoder, 'colour_type': colour, 'bit_depth': depth, 'interlaced': bool(interlace), 'filters': filters_used(data), 'png': base64.b64encode(data).decode()}
    if not interlace:
        entry.update(width=width, height=height, rgba=base64.b64encode(expected(path)).decode())
    entry.update(more)
    samples.append(entry)


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    source = tmp / 'source.png'
    picture('RGBA').save(source)

    # Pillow: the kinds a browser, a phone or an image library most often writes.
    for mode in ['RGBA', 'RGB', 'L', 'LA', '1']:
        out = tmp / f'pillow-{mode}.png'
        picture(mode).save(out)
        add(f'{mode}, 8 bits or fewer', 'Pillow', out)
    for bits in [8, 4, 2, 1]:
        colours = min(1 << bits, 256)
        im = picture('RGB').quantize(colors=colours)
        out = tmp / f'pillow-P{bits}.png'
        # The first two palette entries are made partly and wholly transparent.
        im.save(out, bits=bits, transparency=bytes([0, 128] + [255] * (colours - 2)))
        add(f'palette of {colours}, {bits} bit(s) a pixel, with transparency', 'Pillow', out)
    grey = picture('L')
    out = tmp / 'pillow-L-key.png'
    grey.save(out, transparency=grey.getpixel((5, 5)))
    add('grey with one shade made transparent', 'Pillow', out)
    rgb = picture('RGB')
    out = tmp / 'pillow-RGB-key.png'
    rgb.save(out, transparency=rgb.getpixel((5, 5)))
    add('colour with one colour made transparent', 'Pillow', out)

    # ImageMagick: each row filter on its own, the 16-bit kinds, the low grey depths, and an interlaced picture.
    def magick(name, *args):
        out = tmp / f"magick-{len(samples)}.png"
        # Left to itself ImageMagick writes the time it ran into some of these files, and no two runs would agree.
        subprocess.run(['convert', str(source), *args, '-define', 'png:exclude-chunk=tIME', str(out)], check=True)
        add(name, 'ImageMagick', out)

    # Each row filter on its own, and all five in turn. Neither encoder can be told which filter to use, so these
    # files are packed here by hand. What they hold is still what Pillow reads back from them, and the script stops
    # unless Pillow and ImageMagick, two decoders that share no code, both read back the picture that was packed.
    for name, rows in [('none', [0]), ('sub', [1]), ('up', [2]), ('average', [3]), ('Paeth', [4]), ('all five in turn', [0, 1, 2, 3, 4]), ('Paeth, with ties to settle', [4])]:
        im = ties_picture() if 'ties' in name else picture('RGBA')  # a fresh picture each time: the noise in it differs
        out = tmp / f'byhand-{len(samples)}.png'
        out.write_bytes(by_hand(im, rows))
        assert expected(out) == im.tobytes(), f'Pillow does not read "{name}" back as packed'
        seen = subprocess.run(['convert', str(out), '-depth', '8', 'rgba:-'], check=True, capture_output=True).stdout
        assert seen == im.tobytes(), f'ImageMagick does not read "{name}" back as packed'
        ties = paeth_ties(im, rows)
        assert ('ties' in name) == (ties['left_or_upper_left'] > 0 and ties['up_or_upper_left'] > 0), f'"{name}" has the wrong ties: {ties}'
        add(f'RGBA, row filter: {name}', 'packed by hand', out, **({'paeth_ties': ties} if 4 in rows else {}))
    magick('RGBA, 16 bits a channel', '-depth', '16', '-define', 'png:color-type=6', '-define', 'png:bit-depth=16')
    magick('RGB, 16 bits a channel', '-alpha', 'off', '-depth', '16', '-define', 'png:color-type=2', '-define', 'png:bit-depth=16')
    magick('grey, 16 bits', '-alpha', 'off', '-colorspace', 'Gray', '-depth', '16', '-define', 'png:color-type=0', '-define', 'png:bit-depth=16')
    magick('grey and opacity, 16 bits', '-colorspace', 'Gray', '-depth', '16', '-define', 'png:color-type=4', '-define', 'png:bit-depth=16')
    magick('grey and opacity, 8 bits', '-colorspace', 'Gray', '-define', 'png:color-type=4', '-define', 'png:bit-depth=8')
    magick('grey, 4 bits', '-alpha', 'off', '-colorspace', 'Gray', '-depth', '4', '-define', 'png:color-type=0', '-define', 'png:bit-depth=4')
    magick('grey, 2 bits', '-alpha', 'off', '-colorspace', 'Gray', '-depth', '2', '-define', 'png:color-type=0', '-define', 'png:bit-depth=2')
    magick('RGBA, interlaced', '-define', 'png:color-type=6', '-interlace', 'PNG')

    version = subprocess.run(['convert', '-version'], capture_output=True, text=True).stdout.splitlines()[0]

about = (
    f'Made by tests/fixtures/make-png-samples.py with Pillow {PIL.__version__} and {version.split(" https")[0].replace("Version: ", "")}. '
    'Each "png" is a file one of those two wrote, or one the script packed by hand; each "rgba" is the pixels Pillow reads back from it.'
)
Path('tests/fixtures/png-samples.json').write_text(json.dumps({'about': about, 'samples': samples}, indent=1) + '\n')
for s in samples:
    ties = f"  ties {s['paeth_ties']}" if 'paeth_ties' in s else ''
    print(f"{s['encoder']:14}  type {s['colour_type']} depth {s['bit_depth']:2}  filters {s['filters']}  {s['name']}{ties}")
