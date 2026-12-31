'use strict';
// Run: node cloud/lambda/api/lists.test.js
// What each list holds for each caller: units, reports, the map and users.
const assert = require('node:assert');
const { makeApi, TABLES } = require('./harness.test');
const { buildReports } = require('./reports-view');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

const USERS = [
  { email: 'admin', role: 'admin' },
  { email: 'fm-A', role: 'fm', fleet_id: 'A' },
  { email: 'maint-A', role: 'maint', fleet_id: 'A' },
  { email: 'eu-A1', role: 'eu', fleet_id: 'A', units: ['A1'] },
  { email: 'fm-B', role: 'fm', fleet_id: 'B' },
  { email: 'fm-none', role: 'fm' },
];
const UNITS = [
  { unit: 'B1', fleet_id: 'B' }, { unit: 'A2', fleet_id: 'A' }, { unit: 'U1' }, { unit: 'A1', fleet_id: 'A' },
];
// B has no record, so it has no name.
const FLEETS = [{ fleet_id: 'A', name: 'Alpha' }];
// A2 has not reported; X9 reports but is not in the table.
const REPORTING = ['X9', 'B1', 'A1', 'U1'];
const NOTHING_VISIBLE = ['ghost', 'fm-none'];

const HOURS = {
  first:  [['A1', 100], ['A2', 200], ['B1', 300], [undefined, 5]],
  last:   [['A1', 110], ['A2', 230], ['B1', 900], [undefined, 500]],
  faults: [['A1', 1], ['A2', 2], ['B1', 40], [undefined, 7]],
};
const rowsOf = (set) => HOURS[set].map(([unit, _value]) => (unit ? { unit, _value } : { _value }));

function influxRows(query) {
  if (query.includes('schema.tagValues')) return REPORTING.map((_value) => ({ _value }));
  if (query.includes('bucket: "faults"')) return rowsOf('faults');
  if (query.includes('first()')) return rowsOf('first');
  if (query.includes('last()')) return rowsOf('last');
  throw new Error('unexpected query');
}

const world = (options) => makeApi({
  users: USERS, units: UNITS, fleets: FLEETS, influxRows, demoUnits: true, ...options,
});

async function get(api, routeKey, as, options) {
  const res = await api.call(routeKey, { as, ...options });
  assert.equal(res.status, 200, `${as} ${routeKey}: ${res.raw}`);
  return res.body;
}

async function isServerError(api, routeKey, as) {
  const original = console.error;
  console.error = () => {};
  let res;
  try { res = await api.call(routeKey, { as }); } finally { console.error = original; }
  assert.deepStrictEqual([res.status, res.raw], [500, '{"error":"Internal server error"}'], `${as} ${routeKey}`);
}

const real = (unit, fleet_id = null, fleet_name = null) => ({ unit, demo: false, fleet_id, fleet_name });
const DEMO = ['APU-DEMO-01', 'APU-DEMO-02', 'APU-DEMO-03']
  .map((unit) => ({ unit, demo: true, fleet_id: null, fleet_name: null }));
const A1 = real('A1', 'A', 'Alpha');
const A2 = real('A2', 'A', 'Alpha');

(async () => {
  // ── Units ───────────────────────────────────────────────────────────────────
  await check('units: each person gets the units they can see, sorted, with their fleet', async () => {
    for (const ddbPageSize of [undefined, 1]) {
      const api = world({ ddbPageSize });
      const list = async (as) => (await get(api, 'GET /fleet/units', as)).units;
      assert.deepStrictEqual(await list('admin'),
        [A1, A2, real('B1', 'B'), real('U1'), real('X9'), ...DEMO]);
      assert.deepStrictEqual(await list('fm-A'), [A1, A2]);
      assert.deepStrictEqual(await list('maint-A'), [A1, A2]);
      assert.deepStrictEqual(await list('eu-A1'), [A1]);
      assert.deepStrictEqual(await list('fm-B'), [real('B1', 'B')]);
    }
  });

  await check('units: someone with nothing visible gets an empty list and no InfluxDB call', async () => {
    const api = world();
    for (const person of NOTHING_VISIBLE) {
      assert.deepStrictEqual(await get(api, 'GET /fleet/units', person), { units: [] }, person);
    }
    assert.deepStrictEqual(api.calls.influx, []);
  });

  await check('units: a failed table or fleet-name read is a 500', async () => {
    for (const table of [TABLES.units, TABLES.fleets]) {
      const api = world();
      api.failDdb(table);
      for (const person of ['admin', 'fm-A', 'eu-A1']) await isServerError(api, 'GET /fleet/units', person);
    }
  });

  await check('units: a demo name in the table and the telemetry is one demo row, for admins only', async () => {
    const api = world({
      units: [...UNITS, { unit: 'APU-DEMO-01', fleet_id: 'A' }],
      influxRows: () => [...REPORTING, 'APU-DEMO-01'].map((_value) => ({ _value })),
    });
    const list = async (as) => (await get(api, 'GET /fleet/units', as)).units;
    assert.deepStrictEqual((await list('admin')).filter((u) => u.unit === 'APU-DEMO-01'), [DEMO[0]]);
    assert.deepStrictEqual(await list('fm-A'), [A1, A2]);
  });

  // ── Reports ─────────────────────────────────────────────────────────────────
  const visibleRows = (units) => {
    const keep = (set) => rowsOf(set).filter((r) => units.includes(r.unit));
    return buildReports({
      engineHrsFirstRows: keep('first'), engineHrsLastRows: keep('last'), faultRows: keep('faults'),
    });
  };
  const report = async (api, as) => {
    const { start, generated_at, ...rest } = await get(api, 'GET /fleet/reports', as, { query: { start: '-30d' } });
    assert.equal(start, '-30d');
    assert.equal(typeof generated_at, 'number');
    return rest;
  };

  await check('reports: totals cover only the visible units, in all three row sets', async () => {
    const api = world();
    assert.deepStrictEqual(await report(api, 'fm-A'), visibleRows(['A1', 'A2']));
    assert.deepStrictEqual(await report(api, 'maint-A'), visibleRows(['A1', 'A2']));
    assert.deepStrictEqual(await report(api, 'eu-A1'), visibleRows(['A1']));
    assert.deepStrictEqual(await report(api, 'admin'), visibleRows(['A1', 'A2', 'B1', undefined]));
  });

  await check('reports: someone with nothing visible gets zero totals and no InfluxDB call', async () => {
    const api = world();
    for (const person of NOTHING_VISIBLE) {
      assert.deepStrictEqual(await report(api, person), buildReports({}), person);
    }
    assert.deepStrictEqual(api.calls.influx, []);
  });

  await check('reports: a failed units-table read is a 500', async () => {
    const api = world();
    api.failDdb(TABLES.units);
    for (const person of ['fm-A', 'eu-A1']) await isServerError(api, 'GET /fleet/reports', person);
    assert.deepStrictEqual(api.calls.influx, []);
  });

  // ── Map ─────────────────────────────────────────────────────────────────────
  const located = (options) => {
    const api = world(options);
    for (const unit of ['A1', 'A2', 'B1', 'U1', 'X9']) {
      api.db.put(TABLES.locations, { unit, lat: 1, lon: 2, updated_by: 'admin', updated_at: 5 });
    }
    return api;
  };
  const locations = async (api, as) => (await get(api, 'GET /fleet/locations', as)).locations;

  await check('locations: only visible units, with no updated_by key and no demo spots', async () => {
    const api = located({ ddbPageSize: 2 });
    for (const [person, units] of [['fm-A', ['A1', 'A2']], ['maint-A', ['A1', 'A2']], ['eu-A1', ['A1']]]) {
      assert.deepStrictEqual(await locations(api, person), units.map((unit) => (
        { unit, lat: 1, lon: 2, label: null, source: 'assigned', updated_at: 5 }
      )), person);
    }
  });

  await check('locations: an admin gets every unit, the demo spots and updated_by', async () => {
    const list = await locations(located(), 'admin');
    assert.deepStrictEqual(list.map((l) => l.unit), ['A1', 'A2', ...DEMO.map((d) => d.unit), 'B1', 'U1', 'X9']);
    assert.equal(list[0].updated_by, 'admin');
  });

  await check('locations: a failed units-table read is a 500', async () => {
    const api = located();
    api.failDdb(TABLES.units);
    await isServerError(api, 'GET /fleet/locations', 'fm-A');
  });

  await check('locations: someone with nothing visible gets an empty list', async () => {
    const api = located();
    for (const person of NOTHING_VISIBLE) {
      assert.deepStrictEqual(await get(api, 'GET /fleet/locations', person), { locations: [] }, person);
    }
  });

  // ── Users ───────────────────────────────────────────────────────────────────
  // 130 sign-ins make three pages of 60. The named people are spread over them.
  const filler = (n) => Array.from({ length: n }, (_, i) => ({ email: `nobody-${i}` }));
  const COGNITO = [
    { email: 'admin' }, { email: 'fm-A' }, { email: 'fm-B' }, { email: 'eu-B' },
    ...filler(121),
    { email: 'eu-A1' }, { email: 'maint-A' }, { email: 'fm-none' }, { email: 'admin-A' }, { email: 'odd-A' },
  ];
  const userWorld = (options) => world({
    users: [
      ...USERS,
      { email: 'eu-B', role: 'eu', fleet_id: 'B', units: ['B1'] },
      { email: 'admin-A', role: 'admin', fleet_id: 'A' },
      { email: 'odd-A', role: 'boss', fleet_id: 'A', units: ['A1'] },
    ],
    cognitoUsers: COGNITO,
    ...options,
  });
  const person = (email, role, fleet_id = null, fleet_name = null, units = []) => ({
    email, status: 'CONFIRMED', created: new Date(0).toISOString(), role, fleet_id, fleet_name, units,
  });
  const FLEET_A = [
    person('fm-A', 'fm', 'A', 'Alpha'),
    person('eu-A1', 'eu', 'A', 'Alpha', ['A1']),
    person('maint-A', 'maint', 'A', 'Alpha'),
    person('odd-A', 'eu', 'A', 'Alpha'),
  ];

  await check('users: an admin gets every Cognito page, joined with the stored records', async () => {
    assert.equal(COGNITO.length, 130);
    const api = userWorld({ ddbPageSize: 2 });
    const { count, users } = await get(api, 'GET /fleet/users', 'admin');
    assert.equal(count, 130);
    assert.deepStrictEqual(users.map((u) => u.email), COGNITO.map((u) => u.email));
    const byEmail = Object.fromEntries(users.map((u) => [u.email, u]));
    for (const expected of [
      ...FLEET_A,
      person('admin', 'admin'),
      person('admin-A', 'admin', 'A', 'Alpha'),
      person('eu-B', 'eu', 'B', null, ['B1']),
      person('nobody-0', 'eu'),
    ]) assert.deepStrictEqual(byEmail[expected.email], expected, expected.email);
    assert.equal(api.calls.cognito.filter((c) => c.command === 'ListUsersCommand').length, 3);
  });

  await check('users: fm sees their own fleet, on any page, and no admins', async () => {
    const api = userWorld({ ddbPageSize: 2 });
    assert.deepStrictEqual(await get(api, 'GET /fleet/users', 'fm-A'), { count: 4, users: FLEET_A });
    const b = await get(api, 'GET /fleet/users', 'fm-B');
    assert.deepStrictEqual(b.users.map((u) => u.email), ['fm-B', 'eu-B']);
  });

  await check('users: an fm with no fleet sees nobody', async () => {
    assert.deepStrictEqual(await get(userWorld(), 'GET /fleet/users', 'fm-none'), { count: 0, users: [] });
  });

  await check('users: a failed users scan or fleet-name read is a 500', async () => {
    for (const [table, command] of [[TABLES.users, 'ScanCommand'], [TABLES.fleets]]) {
      const api = userWorld();
      api.failDdb(table, command);
      for (const as of ['admin', 'fm-A']) await isServerError(api, 'GET /fleet/users', as);
    }
  });

  await check('users: fm sees only the assigned units they can see; an admin sees the stored list', async () => {
    const api = userWorld({
      users: [...USERS, { email: 'eu-A1', role: 'eu', fleet_id: 'A', units: ['A1', 'B1'] }],
    });
    const unitsSeenBy = async (as) => (await get(api, 'GET /fleet/users', as)).users
      .find((u) => u.email === 'eu-A1').units;
    assert.deepStrictEqual(await unitsSeenBy('fm-A'), ['A1']);
    assert.deepStrictEqual(await unitsSeenBy('admin'), ['A1', 'B1']);
  });

  await check('users: a failed units-table read is a 500 for fm', async () => {
    const api = userWorld();
    api.failDdb(TABLES.units);
    await isServerError(api, 'GET /fleet/users', 'fm-A');
  });

  await check('users: a failed Cognito list is a 500', async () => {
    const api = userWorld();
    api.failCognito('ListUsersCommand', 'InternalErrorException');
    for (const as of ['admin', 'fm-A']) await isServerError(api, 'GET /fleet/users', as);
  });

  await check('fleet names: an admin reads the table, anyone else only their own fleet', async () => {
    const fleets = [{ fleet_id: 'Z', name: 'Zulu' }, ...FLEETS, { fleet_id: 'B', name: 'Bravo' }];
    const api = userWorld({ fleets, ddbPageSize: 1 });
    const reads = () => api.calls.ddb.filter((c) => c.input.TableName === TABLES.fleets);
    for (const routeKey of ['GET /fleet/units', 'GET /fleet/users']) {
      api.calls.ddb.length = 0;
      const body = await get(api, routeKey, 'admin');
      const b = (body.units || body.users).find((x) => x.fleet_id === 'B');
      assert.equal(b.fleet_name, 'Bravo', routeKey);
      assert.ok(reads().every((c) => c.command === 'ScanCommand'), routeKey);

      api.calls.ddb.length = 0;
      await get(api, routeKey, 'fm-A');
      assert.deepStrictEqual(reads().map((c) => [c.command, c.input.Key]),
        [['GetCommand', { fleet_id: 'A' }]], routeKey);
    }
  });

  if (failed) { console.error(`lists.test.js: ${failed} failed`); process.exit(1); }
  console.log('lists.test.js: all checks passed');
})();
