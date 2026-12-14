const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const cat = require('../src/catalogue');
const { load } = require('../src/content');

const man = { Male: JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/manifest.male.json'), 'utf8')), Female: JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/manifest.female.json'), 'utf8')) };

test('catalogue is built from the real Unity export (user manifest) and classifies weapons', () => {
  const c = cat.build(man);
  assert.deepEqual(c.Male.mainhand.filter(e => e.kind === 'one').map(e => e.id), ['Axe_00', 'Axe_01']);
  assert.deepEqual(c.Male.mainhand.filter(e => e.kind === 'two').map(e => e.id), ['Staff_00', 'Staff_01']);
  assert.deepEqual(c.Male.offhand.filter(e => e.kind === 'shield').map(e => e.id), ['Shield_00', 'Shield_00_1']);
  assert.ok(c.Male.armor.every(e => e.colorable === 3));
});

test('looks resolve per gender: Fantasy_01_Male <-> Fantasy_01_Female', () => {
  const content = load(); content.setCatalogue(man);
  const tpl = content.templates.armor_c;
  const key = content.rollLook(tpl, 'armor');
  assert.match(key, /^Fantasy_0[01]$/);
  assert.equal(content.visualFor(tpl, 'Male', 'armor', key), key + '_Male');
  assert.equal(content.visualFor(tpl, 'Female', 'armor', key), key + '_Female');
});

test('weapon families only match their weapon kind and name; empty catalogue falls back to placeholders', () => {
  const content = load(); content.setCatalogue(man);
  assert.ok(['Axe_00', 'Axe_01'].includes(content.visualFor(content.templates.axe_d, 'Male', 'mainhand', null)));
  assert.ok(['Staff_00', 'Staff_01'].includes(content.visualFor(content.templates.staff_d, 'Male', 'mainhand', null)));
  assert.ok(['Shield_00', 'Shield_00_1'].includes(content.visualFor(content.templates.shield_d, 'Male', 'offhand', null)));
  assert.equal(cat.candidates(content.catalogue, content.templates.sword_d, 'Male', 'mainhand').length, 0);   // no swords in this export
  assert.equal(content.catalogueHas(content.templates.sword_d), false);
  const plain = load(); assert.match(plain.visualFor(plain.templates.sword_d, 'Male', 'mainhand', null), /^Sword_\d+$/);
});

test('drops prefer items that really exist in the export', () => {
  const { pickTemplate } = require('../src/items');
  const content = load(); content.setCatalogue(man);
  const seen = new Set();
  for (let i = 0; i < 80; i++) seen.add(pickTemplate(content, 'C', { slot: 'mainhand', cls: 'guardian' }).family);
  assert.ok(seen.size > 0 && [...seen].every(f => content.catalogueHas(content.templates[f + '_c'])));          // only what exists in the export, and for ALL classes (one- and two-handed): drops are not tied to the player's class, so the market lives
});
