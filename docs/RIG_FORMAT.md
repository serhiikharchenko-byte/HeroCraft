# cc2d-rig format v1 (skeletal playback)

Produced by `unity/Assets/Editor/CC2DRigExporter.cs` (`Tools/CC2D/Export Rig (skeletal)`),
validated by `node tools/validate-rig.js <dir> [--strict]`, played by `public/rig.js` (`Rig.RigAssets`, `Rig.RigHero`).
Deploy the per-body output to `public/assets/<male|female>/rig/`; the player picks it up automatically
(`<bt>/rig/rig.json`) and falls back to the layered-sheet pipeline when absent.

## Layout
```
rig/rig.json
rig/tracks/<clip>.json
rig/items/<slot>/<item>.png        atlas of the item's sprites
rig/items/<slot>/<item>_m.png      colour-mask atlas, identical layout (recolourable items)
```

## rig.json
`format:"cc2d-rig", version:1, exporterBuild, bodyType, fps, ppu, loadouts ["none","one","two","oneshield","dual"]`
- `renderers[{id,name,path,kind:"sprite"|"skinned",slot,tint:"skin"|"slot"|null}]` — ids are the static draw order (sorting depth; CC2D never changes it at runtime).
- `bones[{id,path}]`, `meshes{rid:{verts,uvs,tris,bw,bind}}` — skinned cape/skirt (`bw` = 4×(bone,weight) per vertex, `bind{boneId:[a,b,c,d,tx,ty]}`).
- `base` — items drawn with every slot empty; `slots[{id,label,appearance,tab,required,items[]}]`.
- item: `{id,name,package,weaponCategory,colorable,defaultColors,atlas,mask,size,parts{rid:[x,y,w,h,pivotX,pivotY,ppu]}}` (rect y in PNG top-left coordinates, pivot in px from rect bottom-left).
- `clips[{name,frames,fps,length,loop,file}]`, `warnings[]`.

## Track file
`{name,frames,length,loop,fps, m:[frames×R×6], bm:[frames×B×6], vis:{loadout:[per-frame string of 0/1 per renderer]}}`.
Matrices are 2×3 affine `a,b,c,d,tx,ty`, root-relative, Unity y-up units (full matrices so sheared sprites work).
Visibility depends on the equipped weapon loadout (one-hand / two-hand / one+shield / dual / none).

## Emotes and weapon FX (exporter rig4+/rig5+)
- `emotes{ Blink|Attack|Hurt|Talk: { eyebrow|eyes|nose|mouth|ear: item } }` — the face parts CC2D swaps in for an expression (items in the normal item format). `RigHero.emote(name, ms)` swaps the sprites and restores them; the player blinks automatically and plays Hurt / Attack in battle.
- `fx{count, item}` — atlas of weapon-FX sprites (`fx/fx.png`); tracks carry `fx{loadout:[frames*count*7]}` = `a,b,c,d,tx,ty,spriteIndex` (index -1 = hidden) for the loadouts where the effect appears.
- Sprite pivot is stored relative to the trimmed texture rect (`sprite.pivot - textureRectOffset`); a validator error means an exporter older than rig3.

## Player
`RigHero.play(name, {fade})` cross-fades from the previous clip's last pose (default 0.12 s) so clip changes never pop.
`public/rigmanifest.js` converts `rig.json` into the manifest shape used by the server catalogue (`src/app.js`) and the UI, so rig-only exports feed items / appearance / recolour data everywhere.
Skin and hair textures are mid-grey: tint is applied with x2 gain (clamped).

## Player maths
Unity y-up → Pixi y-down: `a=a·sc, b=−b·sc, c=−c·sc, d=d·sc, tx=tx·k, ty=−ty·k`, `k=rig.ppu`, `sc=k/spritePPU`.
Sprite anchor `(pvx/w, 1−pvy/h)`. Skinned vertex = Σ w·(boneRel·bind)(v). Recolour: `out = base·(1+Σ m_k(c_k−1))`
(3 mask regions); skin/hair tint = multiply; tattoos/scars/dirt = ink drawn `source-atop` over the skin sprite.
Everything is baked once on the CPU into small textures; no runtime filters. Frames are interpolated linearly; visibility uses the floor frame.

## Status
Verified: validator + player against a synthetic rig (`tools/make-synthetic-rig.js`, `test/rig.test.js`) and in a real browser battle.
Not yet verified against a real Unity export (mask model, tattoo crops) — send `rig.json` and the `[CC2D-RIG]` console log.

## Packed tracks (`tracks/<clip>.bin`)
After exporting, run `node tools/pack-tracks.js public/assets --rm`. It converts every `tracks/<clip>.json` to a binary file (u32 header length, JSON header, then float32 arrays `m`, `bm`, `ln`, `fx…`) that the player reads straight into typed arrays (no JSON.parse of ~400 KB per clip). The player prefers `.bin` and falls back to `.json`; `tools/validate-rig.js` and the tests read both (`tools/trackfile.js`).

## Exporter rig7: everything + inverted character
- **EVERYTHING** toggle (default on): no clip skip-list (Rifle/Bow/Climb/Swim/Talk… are exported too) and every weapon type is exported. Each extra `WeaponCategory` (bow, rifle…) becomes an extra loadout named after the enum value in lower-case, appended to `loadouts`.
- **Inverted character** toggle: a second pass into `<body>_inv/` (`male_inv/`, `female_inv/`) with CC2D's own inversion switched on (weapon in the other hand). The member that does it is found by reflection on `CharacterViewer`; press **PROBE** to list candidates (written to the Console together with all clip names and `WeaponCategory` values) and type the right one into *Inversion member*. Deploy `<body>_inv/` next to `<body>/`.
