# Hero Craft engine: CC2D -> game pipeline

1. **Exporter** (`unity/Assets/Editor/CC2DRigExporter.cs`, skeleton export "cc2d-rig", see docs/RIG_FORMAT.md). The old layered exporter and the per-frame sheet player were removed.
   Use *Items per slot = 0* for everything. Slots to tick: all, incl. Cape, Skirt, Body accessory (tattoo/scar/dirt).
2. **Validate**: `node tools/validate-rig.js public/assets/male/rig public/assets/female/rig`
3. **Catalogue** (`src/catalogue.js`): manifests -> gender-neutral *looks* (`Fantasy_01` <-> `Fantasy_01_Male/_Female`) with weapon kind (one/two/shield). Set at boot via `content.setCatalogue`.
4. **Server** (`src/items.js`, `src/content.js`): drops prefer templates that exist in the export; each minted item stores a `look` and `colors`; `visualFor` resolves the sprite id per body. Without manifests, placeholder lists are used.
5. **Player** (`public/index.html`): server `appearance.items` + `itemColors` -> layered sprites, mask-based recolour, loadout-based attack/walk/death clips.

Content is data (`src/content/*.json`): add a family with a `match` regex to bind it to exported item names.

Tests: `npm test` (PGlite, no external DB): game rules, catalogue, rig player, validator, body shape.

## Skeletal rig pipeline
See `docs/RIG_FORMAT.md`. Export with `Tools/CC2D/Export Rig (skeletal)` (Items per slot = 0), copy to `public/assets/<body>/rig/`,
check with `node tools/validate-rig.js public/assets/male/rig`. Battles use `RigFighter` when a rig exists; the old layered path is the fallback.
