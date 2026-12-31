'use strict';
// Run: node cloud/lambda/api/user-access.test.js
const assert = require('node:assert');
const { planUserAccess, isUnitName, isFleetId } = require('./user-access');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

const FLEETS = ['NORTH', 'SOUTH'];
const UNIT_FLEETS = { N1: 'NORTH', N2: 'NORTH', S1: 'SOUTH' }; // U1 is in no fleet
const io = {
  fleetExists: async (fleetId) => FLEETS.includes(fleetId),
  unitFleet: async (unit) => UNIT_FLEETS[unit] ?? null,
};
const plan = (current, patch) => planUserAccess(current, patch, io);
const accepts = async (current, patch, next) =>
  assert.deepStrictEqual(await plan(current, patch), { ok: true, next }, JSON.stringify(patch));
const refuses = async (current, patch, error) => {
  const res = await plan(current, patch);
  assert.deepStrictEqual(Object.keys(res), ['ok', 'error'], JSON.stringify(patch));
  assert.equal(res.ok, false);
  assert.match(res.error, error, JSON.stringify(patch));
};

const DRIVER = { email: 'd@x.com', role: 'eu', fleet_id: 'NORTH', units: ['N1'], email_alerts: true };

(async () => {
  await check('the role must be a known one, sent or stored', async () => {
    for (const role of [undefined, null, '', 'boss', 7, ['admin']]) {
      await refuses(null, { role, fleet_id: 'NORTH' }, /^role must be one of: admin, fm, maint, eu$/);
    }
    await refuses({ role: 'boss', fleet_id: 'NORTH' }, { units: [] }, /^role must be/);
  });

  await check('fm, maint and eu need a fleet that exists', async () => {
    for (const role of ['fm', 'maint', 'eu']) {
      for (const fleet_id of [undefined, null, '']) await refuses(null, { role, fleet_id }, /needs a fleet/);
      for (const fleet_id of ['WEST', 'north', 7, ['NORTH'], { a: 1 }]) {
        await refuses(null, { role, fleet_id }, /^Unknown fleet$/);
      }
    }
    await accepts(null, { role: 'fm', fleet_id: 'NORTH' }, { role: 'fm', fleet_id: 'NORTH', units: [] });
  });

  await check('a fleet id that breaks the format is never looked up', async () => {
    const fleetExists = () => { throw new Error('looked up'); };
    for (const fleet_id of ['bad id', 'N', 7]) {
      const res = await planUserAccess(null, { role: 'fm', fleet_id }, { ...io, fleetExists });
      assert.equal(res.ok, false);
    }
  });

  await check('units can only be sent for an eu', async () => {
    for (const role of ['admin', 'fm', 'maint']) {
      for (const units of [['N1'], []]) {
        await refuses(null, { role, fleet_id: 'NORTH', units }, /^units can only be set for role eu$/);
      }
    }
    await refuses({ role: 'fm', fleet_id: 'NORTH' }, { units: ['N1'] }, /^units can only/);
  });

  await check('units must be a list of unit names', async () => {
    for (const units of [null, 'N1', { 0: 'N1' }, new Set(['N1'])]) {
      await refuses(DRIVER, { units }, /^units must be a list$/);
    }
    for (const unit of [null, 7, '', 'n1', ' N1', 'N1\n', 'N_1', ['N1'], 'N'.repeat(25)]) {
      await refuses(DRIVER, { units: ['N1', unit] }, /^Not a unit name: /);
    }
  });

  await check('every unit must be in the fleet, and the error names those that are not', async () => {
    await refuses(DRIVER, { units: ['N1', 'S1'] }, /^Not in fleet NORTH: S1$/);
    await refuses(DRIVER, { units: ['U1', 'N2', 'S1'] }, /^Not in fleet NORTH: U1, S1$/);
  });

  await check('an eu can have no units, and duplicates are collapsed', async () => {
    const eu = (units) => ({ role: 'eu', fleet_id: 'NORTH', units });
    await accepts(null, { role: 'eu', fleet_id: 'NORTH' }, eu([]));
    await accepts(DRIVER, { units: [] }, eu([]));
    await accepts(DRIVER, { units: ['N2', 'N1', 'N2'] }, eu(['N2', 'N1']));
  });

  await check('an admin has no fleet and no units; fm and maint have no units', async () => {
    const admin = { role: 'admin', fleet_id: null, units: [] };
    await accepts(DRIVER, { role: 'admin' }, admin);
    await accepts(null, { role: 'admin', fleet_id: 'NORTH' }, admin);
    for (const role of ['fm', 'maint']) await accepts(DRIVER, { role }, { role, fleet_id: 'NORTH', units: [] });
  });

  await check('a field that is not sent keeps its stored value, which is checked again', async () => {
    await accepts(DRIVER, { role: 'eu' }, { role: 'eu', fleet_id: 'NORTH', units: ['N1'] });
    await accepts(DRIVER, { role: undefined, units: ['N2'] }, { role: 'eu', fleet_id: 'NORTH', units: ['N2'] });
    await refuses(DRIVER, { fleet_id: 'SOUTH' }, /^Not in fleet SOUTH: N1$/);
    await refuses(DRIVER, { fleet_id: null }, /needs a fleet/);
    await accepts(DRIVER, { fleet_id: 'SOUTH', units: ['S1'] }, { role: 'eu', fleet_id: 'SOUTH', units: ['S1'] });
    await refuses({ role: 'admin' }, { role: 'fm' }, /needs a fleet/);
  });

  await check('a failed lookup rejects', async () => {
    const down = async () => { throw new Error('down'); };
    await assert.rejects(planUserAccess(DRIVER, { units: ['N1'] }, { ...io, fleetExists: down }), /down/);
    await assert.rejects(planUserAccess(DRIVER, { units: ['N1'] }, { ...io, unitFleet: down }), /down/);
  });

  await check('unit names and fleet ids have their own formats', () => {
    for (const name of ['A', 'TRUCK-001', 'A'.repeat(24)]) assert.equal(isUnitName(name), true, name);
    for (const name of ['', '1A', '-A', 'a', 'A B', 'A\n', 'A'.repeat(25), 7, null, ['A']]) {
      assert.equal(isUnitName(name), false, String(name));
    }
    for (const id of ['AB', '1A', 'A-', 'A'.repeat(64)]) assert.equal(isFleetId(id), true, id);
    for (const id of ['', 'A', '-A', 'ab', 'A B', 'AB\n', 'A'.repeat(65), 7, null, ['AB']]) {
      assert.equal(isFleetId(id), false, String(id));
    }
  });

  if (failed) { console.error(`user-access.test.js: ${failed} failed`); process.exit(1); }
  console.log('user-access.test.js: all checks passed');
})();
