#!/usr/bin/env python3
"""Packs chosen frames of a "Free Foes" (Robert Pinero) RPG Maker sheet into a small game atlas.
usage: python3 -I tools/make-beast.py <sheet.png> <cols> <rows> <scale> <out-prefix> '<json clips>'
clips = {"idle":{"fps":6,"f":[[r,c],...]}, ...}. The source sheets are NOT part of the repo (their licence forbids redistributing them); only the packed atlas ships with the game."""
import sys, json
from PIL import Image
sheet, cols, rows, scale, out, clips = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4]), sys.argv[5], json.loads(sys.argv[6])
im = Image.open(sheet).convert('RGBA'); W, H = im.width / cols, im.height / rows
cells = {}
def cell(r, c):
    k = (r, c)
    if k not in cells: cells[k] = im.crop((round(c * W), round(r * H), round((c + 1) * W), round((r + 1) * H)))
    return cells[k]
order = []
for n, cl in clips.items():
    for rc in cl['f']:
        if tuple(rc) not in order: order.append(tuple(rc))
bb = None
for rc in order:
    b = cell(*rc).getchannel('A').point(lambda v: 255 if v > 8 else 0).getbbox()
    if b: bb = b if bb is None else (min(bb[0], b[0]), min(bb[1], b[1]), max(bb[2], b[2]), max(bb[3], b[3]))
feet = cell(*clips['idle']['f'][0]).getchannel('A').point(lambda v: 255 if v > 8 else 0).getbbox()[3] - bb[1]
fw, fh = round((bb[2] - bb[0]) * scale), round((bb[3] - bb[1]) * scale)
atlas = Image.new('RGBA', (fw * len(order), fh))
for i, rc in enumerate(order):
    atlas.paste(cell(*rc).crop(bb).resize((fw, fh), Image.LANCZOS), (i * fw, 0))
atlas.save(out + '.png', optimize=True)
json.dump({'w': fw, 'h': fh, 'feet': round(feet * scale), 'clips': {n: {'fps': cl['fps'], 'f': [order.index(tuple(rc)) for rc in cl['f']]} for n, cl in clips.items()}}, open(out + '.json', 'w'), separators=(',', ':'))
print(fw, fh, len(order), 'frames')
