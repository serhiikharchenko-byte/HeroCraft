#!/usr/bin/env python3
"""Packs frames of the "Free Foes" sheets (Robert Pinero, https://robertpinero.itch.io/free-animated-enemy-sprites) into small atlases for the game.
usage: python3 -I tools/make-beast.py <folder with the unzipped "Free Sprites"> [name ...]   (names from tools/beasts.json; default: all)
Output: public/assets/beasts/<name>.png (a horizontal strip of equal frames) + <name>.json (frame size, feet line, body height, clips).
The source sheets are NOT part of the repo (the licence forbids redistributing them); only these packed atlases ship, inside the game. Credit: see the About screen."""
import sys, json, os
from PIL import Image
src = sys.argv[1]; here = os.path.dirname(os.path.abspath(__file__)); out_dir = os.path.join(here, '..', 'public', 'assets', 'beasts')
M = json.load(open(os.path.join(here, 'beasts.json'), encoding='utf-8')); D = M['_defaults']
names = sys.argv[2:] or [n for n in M if not n.startswith('_') and 'file' in M[n]]
solid = lambda im: im.getchannel('A').point(lambda v: 255 if v > 8 else 0).getbbox()
os.makedirs(out_dir, exist_ok=True)
for name in names:
    c = {**D, **M[name]}; like = M.get(c.get('like'), {}); clips = {**D['clips'], **like.get('clips', {}), **c.get('clips', {})}
    im = Image.open(os.path.join(src, c['file'])).convert('RGBA'); W, H = im.width / c['cols'], im.height / c['rows']
    cell = lambda r, k: im.crop((round(k * W), round(r * H), round((k + 1) * W), round((r + 1) * H)))
    order = []
    for cl in clips.values():
        for rc in cl['f']:
            if tuple(rc) not in order: order.append(tuple(rc))
    bb = None
    for rc in order:
        b = solid(cell(*rc))
        if b: bb = b if bb is None else (min(bb[0], b[0]), min(bb[1], b[1]), max(bb[2], b[2]), max(bb[3], b[3]))
    idle = solid(cell(*clips['idle']['f'][0]))                      # the standing body: its height sets the size, its bottom is the feet line
    scale = min(1.0, 200 / max(bb[2] - bb[0], bb[3] - bb[1]))
    fw, fh = round((bb[2] - bb[0]) * scale), round((bb[3] - bb[1]) * scale)
    atlas = Image.new('RGBA', (fw * len(order), fh))
    for i, rc in enumerate(order): atlas.paste(cell(*rc).crop(bb).resize((fw, fh), Image.LANCZOS), (i * fw, 0))
    atlas.save(os.path.join(out_dir, name + '.png'), optimize=True)
    meta = {'w': fw, 'h': fh, 'feet': round((idle[3] - bb[1]) * scale), 'bodyH': round((idle[3] - idle[1]) * scale), 'k': c['k'], 'hover': c['hover'],
            'clips': {n: {'fps': cl['fps'], 'f': [order.index(tuple(rc)) for rc in cl['f']]} for n, cl in clips.items()}}
    json.dump(meta, open(os.path.join(out_dir, name + '.json'), 'w'), separators=(',', ':'))
    print(name, fw, 'x', fh, len(order), 'frames', os.path.getsize(os.path.join(out_dir, name + '.png')) // 1024, 'KB')
