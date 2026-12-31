'use strict';
// Run: node cloud/lambda/shared/unit-access.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ROLES, normalizePerson, personCanSee } = require('./unit-access');

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

const P = (role, fleet_id, units) => normalizePerson({ email: 'x', role, fleet_id, units });
const NOBODY = { role: 'eu', fleetId: null, assigned: new Set() };

check('the roles are admin, fm, maint and eu', () => {
  assert.deepStrictEqual(ROLES, ['admin', 'fm', 'maint', 'eu']);
});

check('admin sees every unit, with or without a fleet', () => {
  assert.equal(P('admin').fleetId, null);
  assert.equal(personCanSee(P('admin'), 'U1', null), true);
  assert.equal(personCanSee(P('admin'), 'B1', 'B'), true);
});

check('fm and maint see their own fleet only', () => {
  for (const role of ['fm', 'maint']) {
    assert.equal(personCanSee(P(role, 'A'), 'A1', 'A'), true);
    assert.equal(personCanSee(P(role, 'A'), 'B1', 'B'), false);
    assert.equal(personCanSee(P(role, 'A'), 'U1', null), false);
  }
});

check('no fleet never matches no fleet', () => {
  for (const mine of [undefined, null, '']) {
    for (const theirs of [undefined, null, '']) {
      for (const role of ['fm', 'maint', 'eu']) {
        assert.equal(personCanSee(P(role, mine, ['U1']), 'U1', theirs), false, `${role} ${mine}/${theirs}`);
      }
    }
  }
});

check('eu sees only assigned units that are still in their fleet', () => {
  assert.equal(personCanSee(P('eu', 'A', ['A1']), 'A1', 'A'), true);
  assert.equal(personCanSee(P('eu', 'A', ['A1']), 'A2', 'A'), false);
  assert.equal(personCanSee(P('eu', 'A', ['A1']), 'A1', 'B'), false); // truck moved away
  assert.equal(personCanSee(P('eu', 'A'), 'A1', 'A'), false);
});

check('no record or an unknown role is eu with no units', () => {
  assert.deepStrictEqual(normalizePerson(null), NOBODY);
  assert.deepStrictEqual(normalizePerson(undefined), NOBODY);
  for (const role of ['owner', 'Admin', '', undefined, ['admin']]) {
    const person = P(role, 'A', ['A1']);
    assert.equal(person.role, 'eu');
    assert.equal(person.assigned.size, 0);
    assert.equal(personCanSee(person, 'A1', 'A'), false);
  }
});

check('units that are not an array of strings deny', () => {
  for (const units of ['A1', { A1: true }, new Set(['A1']), 7, true, null]) {
    assert.equal(personCanSee(P('eu', 'A', units), 'A1', 'A'), false);
  }
  const mixed = P('eu', 'A', [null, 7, ['A2'], '', 'A1']);
  assert.deepStrictEqual([...mixed.assigned], ['A1']);
});

check('a fleet_id that is not a string denies', () => {
  for (const fleet of [7, true, {}, ['A']]) {
    assert.equal(P('fm', fleet).fleetId, null);
    assert.equal(personCanSee(P('fm', fleet), 'A1', fleet), false);
    assert.equal(personCanSee(P('eu', fleet, ['A1']), 'A1', fleet), false);
  }
});

check('each Lambda links to this file', () => {
  for (const lambda of ['api', 'ingest', 'fault']) {
    const link = path.join(__dirname, '..', lambda, 'unit-access.js');
    assert.equal(fs.readlinkSync(link), '../shared/unit-access.js');
  }
});

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('all passed');
