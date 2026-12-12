// rig.json -> the manifest shape the server catalogue and the player UI already use (slots / items / layers / animations).
// Shared by Node (src/app.js) and the browser (index.html): UMD.
(function (g, f) { if (typeof module === 'object' && module.exports) module.exports = f(); else g.RigManifest = f(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const BODY_SLOT = 'bodyskin';                     // the naked body: always drawn, not a choice
  function toManifest(rig) {
    const slots = (rig.slots || []).filter(s => s.id !== BODY_SLOT).map(s => ({
      id: s.id, label: s.label || s.id, appearance: !!s.appearance, tab: s.tab || '', required: !!s.required,
      items: (s.items || []).map(i => ({ id: i.id, name: i.name, package: i.package, weaponCategory: i.weaponCategory || '', colorable: i.colorable || 0, defaultColors: i.defaultColors || [], files: { rig: i.atlas } })),
    }));
    const layers = (rig.renderers || []).map(r => ({ id: 'r' + r.id, name: r.name, slot: r.slot === BODY_SLOT ? 'base' : r.slot, tint: r.tint || null, z: r.id, band: 'front', bandIndex: 1 }));
    return {
      format: 'cc2d-rig-manifest', version: rig.version, bodyType: rig.bodyType, character: 'Hero', rig: true,
      frame: { width: 1024, height: 1280 }, pivot: { x: 512, y: 1200 },          // refined by the player from the real hero size
      animations: (rig.clips || []).map(c => ({ name: c.name, frames: c.frames, fps: c.fps || rig.fps || 30, loop: c.loop })),
      layers, slots, warnings: rig.warnings || [],
      segments: (rig.segments || []).map(s => ({ type: s.type, symmetrical: !!s.symmetrical })),
    };
  }
  return { toManifest, BODY_SLOT };
});
