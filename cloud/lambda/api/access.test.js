'use strict';
// Run: node cloud/lambda/api/access.test.js
const assert = require('node:assert');
const { resolveAccess, canSeeUnit, visibleUnits, filterUnits } = require('./access');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

// In-memory io that records every read. `units` is unit -> fleet_id.
function memoryIo({ users = {}, units = {} } = {}) {
  const calls = [];
  const rows = Object.entries(units).map(([unit, fleet_id]) => ({ unit, fleet_id }));
  return {
    calls,
    getUser: async (email) => { calls.push(['getUser', email]); return users[email] || null; },
    getUnit: async (unit) => {
      calls.push(['getUnit', unit]);
      return Object.hasOwn(units, unit) ? { unit, fleet_id: units[unit] } : null;
    },
    listFleetUnits: async (fleetId) => {
      calls.push(['listFleetUnits', fleetId]);
      return rows.filter((r) => r.fleet_id === fleetId);
    },
    listAllUnits: async () => { calls.push(['listAllUnits']); return rows; },
  };
}

const USERS = {
  admin: { role: 'admin' },
  'fm-A': { role: 'fm', fleet_id: 'A' },
  'maint-A': { role: 'maint', fleet_id: 'A' },
  'eu-A1': { role: 'eu', fleet_id: 'A', units: ['A1'] },
};
const UNITS = { A1: 'A', A2: 'A', B1: 'B', U1: undefined };
const world = () => memoryIo({ users: USERS, units: UNITS });

const accessFor = (item, io = memoryIo({ users: item ? { x: item } : {} })) => resolveAccess('x', io);
const reads = (io) => io.calls.filter(([name]) => name !== 'getUser');

// canSeeUnit for one user item and one unit in the given fleet, checking that
// only a non-admin costs a getUnit.
async function sees(item, unit, fleet) {
  const io = memoryIo({ users: item ? { x: item } : {}, units: { [unit]: fleet } });
  const access = await accessFor(item, io);
  const result = await canSeeUnit(access, unit, io);
  assert.deepStrictEqual(reads(io), access.all ? [] : [['getUnit', unit]]);
  return result;
}

const U = (role, fleet_id, units) => ({ email: 'x', role, fleet_id, units });

(async () => {
  await check('resolveAccess keeps the email as given and reads the record', async () => {
    const io = memoryIo({ users: { 'Pat@Example.com': USERS['eu-A1'] } });
    assert.deepStrictEqual(await resolveAccess('Pat@Example.com', io), {
      email: 'Pat@Example.com', role: 'eu', fleetId: 'A', assigned: new Set(['A1']), all: false, hasRecord: true,
    });
  });

  await check('only an admin with a record gets all', async () => {
    const admin = await resolveAccess('admin', world());
    assert.equal(admin.all, true);
    assert.equal(admin.hasRecord, true);
    for (const email of ['fm-A', 'maint-A', 'eu-A1', 'nobody']) {
      assert.equal((await resolveAccess(email, world())).all, false, email);
    }
    assert.deepStrictEqual(await resolveAccess('nobody', world()), {
      email: 'nobody', role: 'eu', fleetId: null, assigned: new Set(), all: false, hasRecord: false,
    });
  });

  await check('admin sees every unit, with or without a fleet', async () => {
    assert.equal(await sees(U('admin'), 'U1', undefined), true);
    assert.equal(await sees(U('admin'), 'B1', 'B'), true);
  });

  await check('fm and maint see their own fleet only', async () => {
    for (const role of ['fm', 'maint']) {
      assert.equal(await sees(U(role, 'A'), 'A1', 'A'), true);
      assert.equal(await sees(U(role, 'A'), 'B1', 'B'), false);
      assert.equal(await sees(U(role, 'A'), 'U1', undefined), false);
    }
  });

  await check('no fleet never matches no fleet', async () => {
    for (const mine of [undefined, null, '']) {
      for (const theirs of [undefined, null, '']) {
        for (const role of ['fm', 'maint', 'eu']) {
          assert.equal(await sees(U(role, mine, ['U1']), 'U1', theirs), false, `${role} ${mine}/${theirs}`);
        }
      }
    }
  });

  await check('eu sees only assigned units that are still in their fleet', async () => {
    assert.equal(await sees(U('eu', 'A', ['A1']), 'A1', 'A'), true);
    assert.equal(await sees(U('eu', 'A', ['A1']), 'A2', 'A'), false);
    assert.equal(await sees(U('eu', 'A', ['A1']), 'A1', 'B'), false);
    assert.equal(await sees(U('eu', 'A'), 'A1', 'A'), false);
  });

  await check('no record or an unknown role sees nothing', async () => {
    assert.equal(await sees(null, 'A1', 'A'), false);
    for (const role of ['owner', 'Admin', '', undefined, ['admin']]) {
      assert.equal(await sees(U(role, 'A', ['A1']), 'A1', 'A'), false, String(role));
    }
  });

  await check('units that are not an array of strings deny', async () => {
    for (const units of ['A1', { A1: true }, new Set(['A1']), 7, true, null]) {
      assert.equal(await sees(U('eu', 'A', units), 'A1', 'A'), false);
    }
  });

  await check('a fleet_id that is not a string denies', async () => {
    for (const fleet of [7, true, {}, ['A']]) {
      assert.equal(await sees(U('fm', fleet), 'A1', fleet), false);
      assert.equal(await sees(U('eu', fleet, ['A1']), 'A1', fleet), false);
    }
  });

  await check('a unit missing from the table is unassigned', async () => {
    const io = world();
    assert.equal(await canSeeUnit(await resolveAccess('fm-A', io), 'NEW', io), false);
    assert.equal(await canSeeUnit(await resolveAccess('admin', io), 'NEW', io), true);
  });

  await check('a name too long to be a units-table key is seen by nobody, and not read', async () => {
    const users = { ...USERS, long: U('eu', 'A', ['é'.repeat(1025)]) };
    for (const [unit, fits] of [['x'.repeat(2048), true], ['x'.repeat(2049), false], ['é'.repeat(1024), true], ['é'.repeat(1025), false]]) {
      const io = memoryIo({ users, units: { [unit]: 'A' } });
      const label = `${unit[0]} x ${unit.length}`;
      assert.equal(await canSeeUnit(await resolveAccess('fm-A', io), unit, io), fits, label);
      assert.equal(reads(io).length, fits ? 1 : 0, label);
      assert.equal(await canSeeUnit(await resolveAccess('admin', io), unit, io), fits, label);
      if (!fits) assert.equal(await canSeeUnit(await resolveAccess('long', io), unit, io), false, label);
    }
  });

  await check('canSeeUnit uses the fleet the unit is in at the time of the call', async () => {
    const units = { A1: 'A' };
    const io = memoryIo({ users: USERS, units });
    const access = await resolveAccess('eu-A1', io);
    assert.equal(await canSeeUnit(access, 'A1', io), true);
    units.A1 = 'B';
    assert.equal(await canSeeUnit(access, 'A1', io), false);
  });

  const visible = async (email, io = world()) => {
    const map = await visibleUnits(await resolveAccess(email, io), io);
    return { map, io };
  };

  await check('fm and maint list their own fleet', async () => {
    for (const email of ['fm-A', 'maint-A']) {
      const { map, io } = await visible(email);
      assert.deepStrictEqual(map, new Map([['A1', 'A'], ['A2', 'A']]));
      assert.deepStrictEqual(reads(io), [['listFleetUnits', 'A']]);
    }
  });

  await check('a listed row the person cannot see is left out', async () => {
    const io = world();
    io.listFleetUnits = async () => [{ unit: 'A1', fleet_id: 'A' }, { unit: 'B1', fleet_id: 'B' }, { unit: 'U1' }, { fleet_id: 'A' }];
    const { map } = await visible('fm-A', io);
    assert.deepStrictEqual(map, new Map([['A1', 'A']]));
  });

  await check('eu reads each assigned unit and keeps those still in the fleet', async () => {
    const users = { eu: U('eu', 'A', ['A1', 'B1', 'U1', 'GONE']) };
    const { map, io } = await visible('eu', memoryIo({ users, units: UNITS }));
    assert.deepStrictEqual(map, new Map([['A1', 'A']]));
    assert.deepStrictEqual(reads(io), [['getUnit', 'A1'], ['getUnit', 'B1'], ['getUnit', 'U1'], ['getUnit', 'GONE']]);
  });

  await check('visibleUnits reads only assigned units that are names', async () => {
    const users = { eu: U('eu', 'A', [null, 7, ['A2'], '', 'A1']) };
    const { map, io } = await visible('eu', memoryIo({ users, units: UNITS }));
    assert.deepStrictEqual(map, new Map([['A1', 'A']]));
    assert.deepStrictEqual(reads(io), [['getUnit', 'A1']]);
  });

  await check('admin lists everything in the table', async () => {
    const io = world();
    const listAll = io.listAllUnits;
    io.listAllUnits = async () => [...await listAll(), { unit: 'E1', fleet_id: '' }, { fleet_id: 'A' }];
    const { map } = await visible('admin', io);
    assert.deepStrictEqual(map, new Map([['A1', 'A'], ['A2', 'A'], ['B1', 'B'], ['U1', null], ['E1', null]]));
  });

  await check('someone who can see nothing gets an empty Map and no reads', async () => {
    const users = {
      'fm-none': U('fm'),
      'maint-none': U('maint'),
      'eu-none': U('eu', undefined, ['U1']),
      'eu-unassigned': U('eu', 'A', []),
    };
    for (const email of [...Object.keys(users), 'nobody']) {
      const { map, io } = await visible(email, memoryIo({ users, units: UNITS }));
      assert.deepStrictEqual(map, new Map(), email);
      assert.deepStrictEqual(reads(io), [], email);
    }
  });

  await check('filterUnits keeps only visible rows', async () => {
    const io = world();
    const access = await resolveAccess('fm-A', io);
    const rows = [{ id: 'A1' }, { id: 'B1' }, { id: 'NEW' }, { id: 'A2' }, {}];
    assert.deepStrictEqual(
      filterUnits(access, await visibleUnits(access, io), rows, (r) => r.id),
      [{ id: 'A1' }, { id: 'A2' }],
    );
  });

  await check('filterUnits returns every row for an admin, even units not in the table', async () => {
    const io = world();
    const access = await resolveAccess('admin', io);
    const rows = [{ id: 'A1' }, { id: 'NEW' }, {}];
    assert.deepStrictEqual(filterUnits(access, await visibleUnits(access, io), rows, (r) => r.id), rows);
  });

  await check('a failed read rejects the call', async () => {
    const boom = async () => { throw new Error('boom'); };
    const failing = (name) => Object.assign(world(), { [name]: boom });
    await assert.rejects(resolveAccess('fm-A', failing('getUser')), /boom/);
    const fm = await resolveAccess('fm-A', world());
    const eu = await resolveAccess('eu-A1', world());
    const admin = await resolveAccess('admin', world());
    await assert.rejects(canSeeUnit(fm, 'A1', failing('getUnit')), /boom/);
    await assert.rejects(visibleUnits(eu, failing('getUnit')), /boom/);
    await assert.rejects(visibleUnits(fm, failing('listFleetUnits')), /boom/);
    await assert.rejects(visibleUnits(admin, failing('listAllUnits')), /boom/);
  });

  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log('all passed');
})();
