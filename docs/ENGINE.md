# Hero Craft engine: CC2D -> game pipeline

1. **Exporter** (`unity/Assets/Editor/CC2DLayerExporter.cs`, menu `Tools/CC2D/Export Layers for PixiJS`) renders every CC2D slot/item per animation clip into layered PNG sheets (+ colour masks for recolourable gear) and writes `manifest.json` (format `cc2d-layers`, v4) with `exporterBuild` and per-slot `warnings`.
   Use *Items per slot = 0* for everything. Slots to tick: all, incl. Cape, Skirt, Body accessory (tattoo/scar/dirt).
2. **Validate**: `node tools/validate-export.js export/male export/female [--strict]` - checks format/version, PNG existence and exact sheet size, layers/bands, clips (idle/attack/hit/death/walk), duplicate ids, bows/guns, masks + `defaultColors`, empty slots, Male/Female parity. Exit 1 on errors.
3. **Catalogue** (`src/catalogue.js`): manifests -> gender-neutral *looks* (`Fantasy_01` <-> `Fantasy_01_Male/_Female`) with weapon kind (one/two/shield). Set at boot via `content.setCatalogue`.
4. **Server** (`src/items.js`, `src/content.js`): drops prefer templates that exist in the export; each minted item stores a `look` and `colors`; `visualFor` resolves the sprite id per body. Without manifests, placeholder lists are used.
5. **Player** (`public/index.html`): server `appearance.items` + `itemColors` -> layered sprites, mask-based recolour, loadout-based attack/walk/death clips.

Content is data (`src/content/*.json`): add a family with a `match` regex to bind it to exported item names.

Tests: `npm test` (PGlite, no external DB): game rules, catalogue, validator.

## Skeletal rig pipeline
See `docs/RIG_FORMAT.md`. Export with `Tools/CC2D/Export Rig (skeletal)` (Items per slot = 0), copy to `public/assets/<body>/rig/`,
check with `node tools/validate-rig.js public/assets/male/rig`. Battles use `RigFighter` when a rig exists; the old layered path is the fallback.
