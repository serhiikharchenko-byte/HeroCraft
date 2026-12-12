#!/usr/bin/env node
// Validates a CC2D->Pixi export folder (manifest.json + PNGs). Usage: node tools/validate-export.js <dir|manifest.json> [--strict]
// Exit code 1 on errors (and, with --strict, on warnings).
const fs = require('fs'), path = require('path');

function pngSize(file) {
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
const BAD_WEAPON = /bow|gun|rifle|pistol|crossbow/i;
const CLIP_HINTS = { attack: /attack/i, death: /die|death/i, hit: /hit/i, walk: /walk|run/i };

function validate(manifestPath) {
  const errors = [], warnings = [], info = [];
  const root = path.dirname(manifestPath);
  let m;
  try { m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) { return { errors: ['manifest unreadable: ' + e.message], warnings, info }; }
  if (m.format !== 'cc2d-layers') errors.push(`format must be "cc2d-layers", got ${m.format}`);
  if (!(m.version >= 4)) errors.push(`manifest version ${m.version} < 4 (re-export with the current exporter)`);
  if (!m.exporterBuild) warnings.push('no exporterBuild stamp - exported by an old exporter');
  if (!m.frame || !(m.frame.width > 0) || !(m.frame.height > 0)) errors.push('frame size missing');
  if (!(m.columns > 0) || !(m.rows > 0)) errors.push('columns/rows missing');
  const bands = new Set(m.bands || []);
  const layerIds = new Set((m.layers || []).map(l => l.id));
  for (const l of m.layers || []) if (!bands.has(l.band)) errors.push(`layer ${l.id}: unknown band ${l.band}`);
  const clips = (m.animations || []).map(a => a.name);
  if (!clips.length) errors.push('no animations');
  for (const [k, re] of Object.entries(CLIP_HINTS)) if (!clips.some(c => re.test(c))) warnings.push(`no ${k} clip among [${clips.join(', ')}]`);
  if (!clips.some(c => /idle|default/i.test(c))) warnings.push('no Idle/Default clip');
  for (const a of m.animations || []) if (a.frames !== m.columns * m.rows && a.frames > m.columns * m.rows) errors.push(`clip ${a.name}: ${a.frames} frames > sheet capacity`);

  const expW = m.columns * (m.frame && m.frame.width), expH = m.rows * (m.frame && m.frame.height);
  const checked = new Map();
  const checkFile = (rel, what) => {
    if (typeof rel !== 'string') { errors.push(`${what}: bad path`); return; }
    if (checked.has(rel)) return;
    const f = path.join(root, rel);
    if (!fs.existsSync(f)) { errors.push(`${what}: missing file ${rel}`); checked.set(rel, 0); return; }
    const s = pngSize(f);
    checked.set(rel, 1);
    if (!s) { errors.push(`${what}: ${rel} is not a PNG`); return; }
    if (!/portrait/.test(rel) && (s.w !== expW || s.h !== expH)) errors.push(`${what}: ${rel} is ${s.w}x${s.h}, expected ${expW}x${expH}`);
  };

  const seen = new Set(); let items = 0;
  const slots = m.slots || [];
  for (const s of slots) {
    if (!s.id) { errors.push('slot without id'); continue; }
    const ids = new Set();
    if (!s.items || !s.items.length) {
      if (s.required) errors.push(`required slot ${s.id} has no items`);
      else warnings.push(`slot ${s.id} has no items`);
    }
    for (const it of s.items || []) {
      items++;
      const key = s.id + '/' + it.id;
      if (ids.has(it.id)) errors.push(`duplicate item ${key}`); ids.add(it.id); seen.add(key);
      if (BAD_WEAPON.test(it.id) || BAD_WEAPON.test(it.weaponCategory || '')) errors.push(`${key}: bows/guns must not be exported`);
      for (const lid of it.layers || []) if (!layerIds.has(lid)) errors.push(`${key}: unknown layer ${lid}`);
      for (const [lid, byClip] of Object.entries(it.files || {})) {
        if (!(it.layers || []).includes(lid)) errors.push(`${key}: files for layer ${lid} not listed in layers`);
        for (const c of clips) if (!byClip[c]) warnings.push(`${key}: layer ${lid} has no sheet for clip ${c}`);
        for (const [c, rel] of Object.entries(byClip)) checkFile(rel, `${key}/${lid}/${c}`);
      }
      if (it.colorable) {
        if (!it.defaultColors || it.defaultColors.length !== it.colorable) errors.push(`${key}: defaultColors length != colorable (${it.colorable})`);
        if (!it.masks || !Object.keys(it.masks).length) errors.push(`${key}: colorable but has no masks`);
        for (const [lid, byClip] of Object.entries(it.masks || {})) for (const [c, rel] of Object.entries(byClip)) checkFile(rel, `${key}/${lid}/${c} mask`);
      }
    }
  }
  const bySlot = {}; for (const s of slots) bySlot[s.id] = (s.items || []).length;
  info.push(`items: ${items}`, 'per slot: ' + Object.entries(bySlot).map(([k, v]) => `${k}=${v}`).join(' '), `png files checked: ${checked.size}`);
  for (const w of m.warnings || []) warnings.push('exporter: ' + w);
  for (const need of ['cape', 'skirt', 'skindetails']) if (slots.some(s => s.id === need) && !bySlot[need]) warnings.push(`${need}: 0 items exported`);
  return { errors, warnings, info, manifest: m, bodyType: m.bodyType, ids: seen };
}

// Male/female parity: same looks on both bodies
function parity(a, b) {
  const norm = k => k.replace(/_(Male|Female)$/, '');
  const A = new Set([...a.ids].map(norm)), B = new Set([...b.ids].map(norm));
  return [...A].filter(x => !B.has(x)).map(x => `${x} only in ${a.bodyType}`).concat([...B].filter(x => !A.has(x)).map(x => `${x} only in ${b.bodyType}`));
}

module.exports = { validate, parity, pngSize };

if (require.main === module) {
  const args = process.argv.slice(2), strict = args.includes('--strict');
  const targets = args.filter(a => !a.startsWith('--'));
  if (!targets.length) { console.error('usage: validate-export.js <dir|manifest.json>... [--strict]'); process.exit(2); }
  let bad = false; const results = [];
  for (const t of targets) {
    const p = fs.existsSync(t) && fs.statSync(t).isDirectory() ? path.join(t, 'manifest.json') : t;
    const r = validate(p); results.push(r);
    console.log(`\n== ${p} (${r.bodyType || '?'}) ==`);
    r.info.forEach(x => console.log('  ' + x));
    r.warnings.forEach(x => console.log('  WARN  ' + x));
    r.errors.forEach(x => console.log('  ERROR ' + x));
    if (r.errors.length || (strict && r.warnings.length)) bad = true;
  }
  if (results.length === 2 && results.every(r => r.ids)) { const d = parity(results[0], results[1]); d.forEach(x => console.log('  PARITY ' + x)); if (d.length) bad = bad || strict; }
  console.log(bad ? '\nFAILED' : '\nOK'); process.exit(bad ? 1 : 0);
}
