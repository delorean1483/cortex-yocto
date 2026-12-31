'use strict';
// Run: node cloud/lambda/api/routes.test.js
// Who gets past the access table, for every route in it. The loops run over
// ROUTE_RULES, so a new route is covered as soon as it has a rule.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { HttpError } = require('@influxdata/influxdb-client');
const { makeApi, TABLES, JWT_SECRET } = require('./harness.test');
const { ROUTE_RULES } = require('./route-rules');
const { visibleUnits } = require('./access');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

// ── Two fleets and one unassigned unit ────────────────────────────────────────
const USERS = [
  { email: 'admin', role: 'admin' },
  { email: 'fm-A', role: 'fm', fleet_id: 'A' },
  { email: 'maint-A', role: 'maint', fleet_id: 'A' },
  { email: 'eu-A1', role: 'eu', fleet_id: 'A', units: ['A1'] },
];
const UNITS = [
  { unit: 'A1', fleet_id: 'A' }, { unit: 'A2', fleet_id: 'A' }, { unit: 'B1', fleet_id: 'B' }, { unit: 'U1' },
];
const REAL = UNITS.map((u) => u.unit);
const SEES = { admin: REAL, 'fm-A': ['A1', 'A2'], 'maint-A': ['A1', 'A2'], 'eu-A1': ['A1'], ghost: [] };
const ROLE = { admin: 'admin', 'fm-A': 'fm', 'maint-A': 'maint', 'eu-A1': 'eu', ghost: 'eu' };
const PEOPLE = Object.keys(SEES);
const NON_ADMINS = PEOPLE.filter((p) => p !== 'admin');
// Too many bytes for a DynamoDB key, though not too many characters.
const TOO_LONG = 'é'.repeat(1025);
// No unit has these exact names; some only resemble A1.
const MADE_UP = ['NOPE-1', 'APU-DEMO-01', 'B"1', 'a1', ' A1', 'A1 ', 'A1,B1', 'constructor', TOO_LONG];

const shadow = { state: { reported: { firmware_version: '1.2.84' } } };
const world = (options) => makeApi({
  users: USERS, units: UNITS, demoUnits: true, s3Keys: ['releases/1.2.84/cortex.raucb'],
  shadows: Object.fromEntries(REAL.map((u) => [u, shadow])), ...options,
});

// ── Requests built from the route key and its rule ────────────────────────────
const RULES = Object.entries(ROUTE_RULES);
const PROTECTED = RULES.filter(([, rule]) => !rule.public);
const UNIT_ROUTES = RULES.filter(([, rule]) => rule.unit);
const isRead = ([routeKey]) => routeKey.startsWith('GET ');

function request([routeKey, rule], unit = 'A1', body = {}) {
  const params = [...routeKey.matchAll(/\{(\w+)\}/g)].map(([, name]) => name);
  return {
    path: Object.fromEntries(params.map((name) => [name, name === 'unit' ? unit : 'someone@x.com'])),
    ...(rule.unit === 'query' ? { query: { unit } } : {}),
    ...(isRead([routeKey]) ? {} : { body: rule.unit === 'body' ? { ...body, unit } : body }),
  };
}
const send = (api, route, as, unit, body) => api.call(route[0], { as, ...request(route, unit, body) });

const reply = ({ status, raw }) => [status, raw];
const NOT_FOUND = [404, '{"error":"Unit not found"}'];
const SERVER_ERROR = [500, '{"error":"Internal server error"}'];

function resetCalls(api) {
  for (const list of Object.values(api.calls)) list.length = 0;
}
// The request got no further than reading who is asking and the unit's fleet.
function onlyAccessReads(api, label) {
  assert.deepStrictEqual([api.calls.influx, api.calls.iot, api.calls.cognito], [[], [], []], label);
  for (const { command, input } of api.calls.ddb) {
    assert.equal(command, 'GetCommand', label);
    assert.ok([TABLES.users, TABLES.units].includes(input.TableName), `${label}: read ${input.TableName}`);
    assert.equal(input.ConsistentRead, true, label);
  }
}

async function muted(fn) {
  const { log, error } = console;
  console.log = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, error }); }
}

(async () => {
  // ── The table itself ────────────────────────────────────────────────────────
  await check('ROUTE_RULES and HANDLERS hold exactly the routes in api.tf', () => {
    const tf = fs.readFileSync(path.join(__dirname, '../../terraform/api.tf'), 'utf8');
    const keys = [...tf.matchAll(/^\s*route_key\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
    const resources = tf.match(/^resource\s+"aws_apigatewayv2_route"/gm) || [];
    assert.ok(keys.length > 0, 'no route_key found in api.tf');
    assert.equal(keys.length, resources.length, 'a route in api.tf has no literal route_key');
    assert.deepStrictEqual(Object.keys(ROUTE_RULES).sort(), [...keys].sort());
    assert.deepStrictEqual(Object.keys(require('./api').HANDLERS).sort(), [...keys].sort());
  });

  await check('every rule is well formed, and a {unit} in the path is always checked', () => {
    for (const [routeKey, rule] of RULES) {
      const { public: isPublic, unit, roles, ...rest } = rule;
      assert.deepStrictEqual(rest, {}, routeKey);
      if (isPublic !== undefined) assert.deepStrictEqual(rule, { public: true }, routeKey);
      if (unit !== undefined) assert.ok(['path', 'query', 'body'].includes(unit), routeKey);
      if (roles !== undefined) {
        assert.ok(roles.length && roles.every((r) => ['admin', 'fm', 'maint', 'eu'].includes(r)), routeKey);
      }
      assert.equal(routeKey.includes('{unit}'), unit === 'path', routeKey);
    }
  });

  await check('only the four sign-in routes are public; user writes and fleets are for admins', () => {
    assert.deepStrictEqual(RULES.filter(([, r]) => r.public).map(([k]) => k).sort(), [
      'POST /auth/forgot-password', 'POST /auth/login', 'POST /auth/refresh', 'POST /auth/reset-password',
    ]);
    for (const [routeKey, rule] of RULES.filter(([k]) => k.includes('/fleet/users'))) {
      assert.deepStrictEqual(rule.roles, isRead([routeKey]) ? ['admin', 'fm'] : ['admin'], routeKey);
    }
    assert.deepStrictEqual(ROUTE_RULES['GET /fleet/fleets'], { roles: ['admin'] });
    assert.deepStrictEqual(ROUTE_RULES['POST /fleet/fleets'], { roles: ['admin'] });
    assert.deepStrictEqual(ROUTE_RULES['PUT /fleet/units/{unit}/fleet'], { unit: 'path', roles: ['admin'] });
    assert.deepStrictEqual(ROUTE_RULES['POST /fleet/maintenance'], { unit: 'body', roles: ['admin', 'fm', 'maint'] });
  });

  // ── Signing in ──────────────────────────────────────────────────────────────
  await check('every protected route is a 401 without a valid token', async () => {
    const api = world();
    const forged = jwt.sign({ email: 'admin', role: 'admin' }, 'another-secret');
    for (const route of PROTECTED) {
      for (const token of [undefined, 'junk', forged]) {
        const res = await api.call(route[0], { token, ...request(route) });
        assert.equal(res.status, 401, route[0]);
      }
    }
    assert.deepStrictEqual(api.calls, { influx: [], iot: [], ddb: [], cognito: [] });
  });

  await check('a public route needs no token', async () => {
    const api = world({ cognitoUsers: [{ email: 'admin', password: 'p' }] });
    const res = await api.call('POST /auth/login', { body: { email: 'admin', password: 'p' } });
    assert.equal(res.status, 200);
  });

  await check('a route with no rule is a 401 without a token and a 403 with one, even for an admin', async () => {
    const api = world();
    const authorization = `Bearer ${jwt.sign({ email: 'admin', role: 'admin' }, JWT_SECRET)}`;
    for (const routeKey of ['GET /fleet/nope', 'GET /fleet/units/', '$default', 'constructor', '__proto__', 'toString', undefined]) {
      const known = { requestContext: { http: { method: 'GET', path: '/fleet/units' } }, rawPath: '/fleet/units' };
      const without = await api.invoke({ ...known, routeKey, headers: {} });
      assert.equal(without.statusCode, 401, routeKey);
      const res = await api.invoke({ ...known, routeKey, headers: { authorization } });
      assert.deepStrictEqual([res.statusCode, res.body], [403, '{"error":"Route not allowed"}'], routeKey);
    }
    onlyAccessReads(api);
  });

  // ── Units ───────────────────────────────────────────────────────────────────
  await check('a unit the person cannot see is the same 404 on every unit route, real or made up', async () => {
    const api = world();
    for (const person of NON_ADMINS) {
      const hidden = [...REAL.filter((u) => !SEES[person].includes(u)), ...MADE_UP];
      for (const route of UNIT_ROUTES) {
        for (const unit of hidden) {
          const label = `${person} ${route[0]} ${JSON.stringify(unit)}`;
          resetCalls(api);
          assert.deepStrictEqual(reply(await send(api, route, person, unit)), NOT_FOUND, label);
          onlyAccessReads(api, label);
          const invalid = { type: 'nope', config: 7, lat: 'x', apu_command: 'nope' };
          assert.deepStrictEqual(reply(await send(api, route, person, unit, invalid)), NOT_FOUND, label);
          onlyAccessReads(api, label);
        }
      }
    }
    assert.deepStrictEqual([api.db.items(TABLES.maintenance), api.db.items(TABLES.locations)], [[], []]);
  });

  await check('a malformed body on a path unit does not come before its 404', async () => {
    const api = world();
    for (const [routeKey] of UNIT_ROUTES.filter((r) => r[1].unit === 'path' && !isRead(r))) {
      const res = await api.call(routeKey, { as: 'fm-A', path: { unit: 'B1' }, body: '{bad' });
      assert.deepStrictEqual(reply(res), NOT_FOUND, routeKey);
    }
  });

  await check('everyone can read the units they can see, and only that unit is read', async () => {
    const api = world();
    for (const person of PEOPLE) {
      for (const unit of SEES[person]) {
        for (const route of UNIT_ROUTES.filter(isRead)) {
          const label = `${person} ${route[0]} ${unit}`;
          resetCalls(api);
          const res = await send(api, route, person, unit);
          assert.deepStrictEqual([res.status, res.body.unit], [200, unit], label);
          const { influx, iot, ddb } = api.calls;
          const history = ddb.filter((c) => c.input.TableName === TABLES.maintenance);
          assert.ok(influx.length + iot.length + history.length > 0, label);
          for (const query of influx) assert.ok(query.includes(`"${unit}"`), label);
          for (const c of iot) assert.equal(c.input.thingName, `gobi-apu-${unit}`, label);
          for (const c of history) assert.equal(c.input.ExpressionAttributeValues[':unit'], unit, label);
        }
      }
    }
  });

  await check('an admin can read demo units and units not in the table', async () => {
    const api = world();
    for (const route of UNIT_ROUTES.filter(isRead)) {
      for (const unit of ['APU-DEMO-01', 'NOPE-1']) {
        assert.equal((await send(api, route, 'admin', unit)).status, 200, `${route[0]} ${unit}`);
      }
    }
  });

  await check('a name too long for a DynamoDB key is a 404 for an admin too', async () => {
    const api = world();
    for (const route of UNIT_ROUTES) {
      assert.deepStrictEqual(reply(await send(api, route, 'admin', TOO_LONG)), NOT_FOUND, route[0]);
    }
    onlyAccessReads(api);
  });

  await check('a missing unit is a 400 for everyone', async () => {
    const api = world();
    const message = { path: 'unit path parameter required', query: 'unit query parameter required', body: 'unit required' };
    for (const person of PEOPLE) {
      for (const route of UNIT_ROUTES) {
        const res = await send(api, route, person, '');
        assert.deepStrictEqual([res.status, res.body], [400, { error: message[route[1].unit] }], `${person} ${route[0]}`);
      }
      const noQuery = await api.call('GET /fleet/shadow', { as: person });
      assert.deepStrictEqual([noQuery.status, noQuery.body], [400, { error: message.query }], person);
    }
    onlyAccessReads(api);
  });

  await check('a body with no usable unit is a 400', async () => {
    const api = world();
    for (const [routeKey] of UNIT_ROUTES.filter(([, rule]) => rule.unit === 'body')) {
      for (const person of PEOPLE) {
        const errorFor = async (body) => {
          const res = await api.call(routeKey, { as: person, body });
          assert.equal(res.status, 400, `${person} ${routeKey} ${JSON.stringify(body)}`);
          return res.body.error;
        };
        for (const body of ['{bad', 'null', '[]', '["A1"]', '"A1"', '7']) assert.equal(await errorFor(body), 'Invalid JSON');
        for (const body of [undefined, {}, { unit: null }, { unit: 7 }, { unit: ['A1'] }, { unit: { a: 1 } }]) {
          assert.equal(await errorFor(body), 'unit required');
        }
      }
    }
    onlyAccessReads(api);
  });

  // ── Writes ──────────────────────────────────────────────────────────────────
  const WRITES = [
    ['POST /fleet/units/{unit}/command', { apu_command: 'stop' }],
    ['POST /fleet/config', { config: { poll_interval_s: 10 } }],
    ['PATCH /fleet/units/{unit}/location', { lat: 1, lon: 2 }],
    ['DELETE /fleet/units/{unit}/location', {}],
  ];
  const write = (api, [routeKey, body], as, unit) => send(api, [routeKey, ROUTE_RULES[routeKey]], as, unit, body);
  const located = () => {
    const api = world();
    for (const unit of REAL) api.db.put(TABLES.locations, { unit, lat: 9, lon: 9 });
    return api;
  };
  const updates = (api) => api.calls.iot.filter((c) => c.command === 'UpdateThingShadowCommand')
    .map((c) => c.input.thingName);

  await check('fm-A can command, configure and locate A1, and changes nothing on B1', async () => {
    for (const attempt of WRITES) {
      const api = located();
      const before = api.db.items(TABLES.locations);
      assert.deepStrictEqual(reply(await write(api, attempt, 'fm-A', 'B1')), NOT_FOUND, attempt[0]);
      assert.deepStrictEqual([api.calls.iot, api.db.items(TABLES.locations)], [[], before], attempt[0]);
      assert.equal((await write(api, attempt, 'fm-A', 'A1')).status, 200, attempt[0]);
      assert.deepStrictEqual(updates(api), ['gobi-apu-A1'], attempt[0]);
    }
  });

  await check('eu-A1 changes nothing on A1', async () => {
    for (const attempt of WRITES) {
      const api = located();
      const before = api.db.items(TABLES.locations);
      assert.equal((await write(api, attempt, 'eu-A1', 'A1')).status, 403, attempt[0]);
      assert.deepStrictEqual([updates(api), api.db.items(TABLES.locations)], [[], before], attempt[0]);
    }
  });

  await check('maint-A can tune A1, and cannot start it, update it or locate it', async () => {
    const api = located();
    const before = api.db.items(TABLES.locations);
    for (const attempt of [
      ['POST /fleet/units/{unit}/command', { apu_command: 'stop' }],
      ['POST /fleet/units/{unit}/command', { firmware_target: '1.2.84' }],
      ['POST /fleet/config', { config: { firmware_target: '1.2.84' } }],
      ['POST /fleet/config', { config: { poll_interval_s: 10, reboot: true } }],
      ['PATCH /fleet/units/{unit}/location', { lat: 1, lon: 2 }],
      ['DELETE /fleet/units/{unit}/location', {}],
    ]) {
      assert.equal((await write(api, attempt, 'maint-A', 'A1')).status, 403, JSON.stringify(attempt));
    }
    assert.deepStrictEqual([api.calls.iot, api.db.items(TABLES.locations)], [[], before]);

    const tuned = await write(api, ['POST /fleet/config', { config: { poll_interval_s: 10 } }], 'maint-A', 'A1');
    assert.equal(tuned.status, 200);
    assert.deepStrictEqual(updates(api), ['gobi-apu-A1']);
    assert.deepStrictEqual(JSON.parse(api.calls.iot[0].input.payload), { state: { desired: { poll_interval_s: 10 } } });
  });

  await check('a config that is not an object with settings is a 400 for every role', async () => {
    const api = world();
    for (const person of PEOPLE.filter((p) => SEES[p].includes('A1'))) {
      for (const config of [undefined, null, {}, [], [1], [{ poll_interval_s: 10 }], 'eco', 7, true]) {
        const res = await api.call('POST /fleet/config', { as: person, body: { unit: 'A1', config } });
        assert.deepStrictEqual([res.status, res.body], [400, { error: 'config object required' }],
          `${person} ${JSON.stringify(config)}`);
      }
    }
    onlyAccessReads(api);
  });

  await check('maintenance is written by admin, fm and maint, and not by eu', async () => {
    const api = world();
    const add = (as) => api.call('POST /fleet/maintenance', { as, body: { unit: 'A1', type: 'repair' } });
    const refused = await add('eu-A1');
    assert.deepStrictEqual([refused.status, refused.body], [403, { error: "Role 'eu' cannot perform this action" }]);
    assert.deepStrictEqual(api.db.items(TABLES.maintenance), []);
    for (const person of ['admin', 'fm-A', 'maint-A']) {
      const { status, body } = await add(person);
      assert.deepStrictEqual([status, body.record.unit, body.record.created_by], [201, 'A1', person]);
    }
  });

  // ── Roles ───────────────────────────────────────────────────────────────────
  await check('a role that is not listed gets a 403 before the handler runs', async () => {
    const api = world();
    for (const route of PROTECTED.filter(([, rule]) => rule.roles)) {
      for (const person of PEOPLE.filter((p) => !route[1].roles.includes(ROLE[p]))) {
        if (route[1].unit && !SEES[person].includes('A1')) continue; // a 404, checked above
        const res = await send(api, route, person);
        assert.deepStrictEqual([res.status, res.body],
          [403, { error: `Role '${ROLE[person]}' cannot perform this action` }], `${person} ${route[0]}`);
      }
    }
    onlyAccessReads(api);
  });

  await check('a listed role, or any signed-in person where none is listed, can use the other reads', async () => {
    const api = world();
    for (const route of PROTECTED.filter((r) => isRead(r) && !r[1].unit)) {
      for (const person of PEOPLE.filter((p) => !route[1].roles || route[1].roles.includes(ROLE[p]))) {
        assert.equal((await send(api, route, person)).status, 200, `${person} ${route[0]}`);
      }
    }
  });

  await check('the role in the token is never used', async () => {
    const api = located();
    for (const person of ['eu-A1', 'ghost']) {
      const token = jwt.sign({ email: person, sub: person, role: 'admin' }, JWT_SECRET);
      const call = (routeKey, options) => api.call(routeKey, { token, ...options });
      for (const route of PROTECTED.filter(([, rule]) => rule.roles)) {
        const status = route[1].unit && person === 'ghost' ? 404 : 403;
        assert.equal((await call(route[0], request(route))).status, status, `${person} ${route[0]}`);
      }
      for (const [routeKey, body] of WRITES) {
        const status = person === 'ghost' ? 404 : 403;
        const res = await call(routeKey, request([routeKey, ROUTE_RULES[routeKey]], 'A1', body));
        assert.equal(res.status, status, `${person} ${routeKey}`);
      }
      assert.equal((await call('GET /fleet/units/{unit}/latest', { path: { unit: 'B1' } })).status, 404, person);
    }
    const asEu = jwt.sign({ email: 'admin', sub: 'admin', role: 'eu' }, JWT_SECRET);
    assert.equal((await api.call('GET /fleet/users', { token: asEu })).status, 200);
  });

  // ── Changes take effect on the next request ─────────────────────────────────
  await check('moving A1 to fleet B hides it from eu-A1 at once, with the same token', async () => {
    const api = world();
    const latest = () => api.call('GET /fleet/units/{unit}/latest', { as: 'eu-A1', path: { unit: 'A1' } });
    assert.equal((await latest()).status, 200);
    api.db.put(TABLES.units, { unit: 'A1', fleet_id: 'B' });
    assert.deepStrictEqual(reply(await latest()), NOT_FOUND);
  });

  await check('demoting an admin takes effect at once, with the same token', async () => {
    const api = world();
    const create = (email) => muted(() => api.call('POST /fleet/users', {
      as: 'admin', body: { email, role: 'admin', password: 'Pw-123456789' },
    }));
    assert.equal((await create('one@x.com')).status, 201);
    api.db.put(TABLES.users, { email: 'admin', role: 'eu' });
    resetCalls(api);
    assert.equal((await create('two@x.com')).status, 403);
    onlyAccessReads(api);
  });

  // ── Failures ────────────────────────────────────────────────────────────────
  await check('a failed users-table read is a 500 on every protected route', async () => {
    const api = world();
    api.failDdb(TABLES.users);
    for (const route of PROTECTED) {
      for (const person of PEOPLE) {
        const res = await muted(() => send(api, route, person));
        assert.deepStrictEqual(reply(res), SERVER_ERROR, `${person} ${route[0]}`);
      }
    }
    onlyAccessReads(api);
  });

  await check('a failed units-table read is a 500 on every unit route', async () => {
    const api = world();
    api.failDdb(TABLES.units);
    for (const route of UNIT_ROUTES) {
      for (const person of NON_ADMINS) {
        const res = await muted(() => send(api, route, person));
        assert.deepStrictEqual(reply(res), SERVER_ERROR, `${person} ${route[0]}`);
      }
    }
    onlyAccessReads(api);
  });

  await check('an InfluxDB error is a logged 500, whatever status it carries', async () => {
    const api = world({ influxRows: () => { throw new HttpError(401, 'Unauthorized', 'influx says no'); } });
    let queried = 0;
    for (const route of PROTECTED.filter(isRead)) {
      resetCalls(api);
      const logged = [];
      const original = console.error;
      console.error = (...args) => logged.push(args);
      let res;
      try { res = await send(api, route, 'admin'); } finally { console.error = original; }
      if (!api.calls.influx.length) continue;
      queried++;
      assert.deepStrictEqual(reply(res), SERVER_ERROR, route[0]);
      assert.equal(logged.length, 1, route[0]);
      assert.match(String(logged[0][1]), /influx says no|Unauthorized/, route[0]);
    }
    assert.ok(queried >= 5, `only ${queried} routes query InfluxDB`);
  });

  // ── The reads behind unit lists ─────────────────────────────────────────────
  await check('accessIo lists units across every page', async () => {
    const api = world({ ddbPageSize: 1 });
    const { HANDLERS, accessIo } = require('./api'); // the copy makeApi just loaded
    HANDLERS['GET /fleet/units'] = async (event, access) => ({
      statusCode: 200, body: JSON.stringify([...await visibleUnits(access, accessIo)]),
    });
    const list = async (as) => (await api.call('GET /fleet/units', { as })).body;
    assert.deepStrictEqual(await list('admin'), [['A1', 'A'], ['A2', 'A'], ['B1', 'B'], ['U1', null]]);
    assert.deepStrictEqual(await list('fm-A'), [['A1', 'A'], ['A2', 'A']]);
    assert.deepStrictEqual(await list('eu-A1'), [['A1', 'A']]);
    assert.deepStrictEqual(await list('ghost'), []);
  });

  if (failed) { console.error(`routes.test.js: ${failed} failed`); process.exit(1); }
  console.log('routes.test.js: all checks passed');
})();
