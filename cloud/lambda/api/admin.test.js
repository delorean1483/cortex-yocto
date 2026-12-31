'use strict';
// Run: node cloud/lambda/api/admin.test.js
// What an admin changes: fleets, which fleet a unit is in, and people's access.
const assert = require('node:assert');
const { makeApi, TABLES } = require('./harness.test');
const { PASSWORD_RULES } = require('./password-reset');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

const ADMIN = 'admin@x.com';
const DRIVER = 'driver@x.com';
const PASSWORD = 'Secret-Pw-123456';
const DRIVER_RECORD = { email: DRIVER, role: 'eu', fleet_id: 'NORTH', units: ['N1'], email_alerts: true };
const FLEETS = [
  { fleet_id: 'SOUTH', name: 'South', created_by: ADMIN, created_at: 2 },
  { fleet_id: 'NORTH', name: 'North', created_by: ADMIN, created_at: 1 },
];
const UNITS = [
  { unit: 'N1', fleet_id: 'NORTH', assigned_by: 'someone@x.com', assigned_at: 5 },
  { unit: 'N2', fleet_id: 'NORTH' },
  { unit: 'S1', fleet_id: 'SOUTH' },
  { unit: 'U1' },
];

const world = (options) => makeApi({
  users: [{ email: ADMIN, role: 'admin' }, DRIVER_RECORD],
  units: UNITS,
  fleets: FLEETS,
  cognitoUsers: [{ email: ADMIN }, { email: DRIVER, password: 'Old-Pw-1234567' }, { email: 'bare@x.com' }],
  ...options,
});

// Runs one request as the admin -> { status, body, audit, logs }. `audit` holds
// the audit lines, parsed; no line may hold a password.
async function run(api, routeKey, options) {
  const levels = ['log', 'info', 'warn', 'error'];
  const originals = levels.map((level) => console[level]);
  const logs = [];
  levels.forEach((level) => {
    console[level] = (...args) => logs.push(args.map((a) => (
      a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  });
  let res;
  try { res = await api.call(routeKey, { as: ADMIN, ...options }); }
  finally { levels.forEach((level, i) => { console[level] = originals[i]; }); }
  assert.ok(!logs.join('\n').includes(PASSWORD), 'a password was logged');
  const audit = logs.filter((l) => l.includes('"audit"')).map((l) => JSON.parse(l));
  return { status: res.status, body: res.body, audit, logs };
}

const listFleets = (api) => run(api, 'GET /fleet/fleets');
const createFleet = (api, body) => run(api, 'POST /fleet/fleets', { body });
const assign = (api, unit, body) => run(api, 'PUT /fleet/units/{unit}/fleet', { path: { unit }, body });
const createUser = (api, body) => run(api, 'POST /fleet/users', { body });
const patchUser = (api, email, body) => run(api, 'PATCH /fleet/users/{email}', { path: { email }, body });
const deleteUser = (api, email) => run(api, 'DELETE /fleet/users/{email}', { path: { email } });
const setPassword = (api, email, password) =>
  run(api, 'POST /fleet/users/{email}/password', { path: { email }, body: { password } });

const refused = (res, status, error, label) => {
  assert.deepStrictEqual([res.status, res.body, res.audit], [status, { error }, []], label);
};
const audited = (res, line) => assert.deepStrictEqual(res.audit, [{ audit: true, by: ADMIN, ...line }]);
const record = (api, email) => api.db.get(TABLES.users, { email });
const cognitoCalls = (api) => api.calls.cognito.map((c) => c.command);
const writes = (api) => api.calls.ddb.filter((c) => /^(Put|Update|Delete)/.test(c.command));
const login = (api, email, password) => run(api, 'POST /auth/login', { as: undefined, body: { email, password } });
const SERVER_ERROR = 'Internal server error';

// Runs `change` once, just after the next read of an item in the table.
function afterNextRead(api, table, change) {
  const { get } = api.db;
  api.db.get = (...args) => {
    const item = get(...args);
    if (args[0] === table) {
      api.db.get = get;
      change();
    }
    return item;
  };
}

(async () => {
  // ── Fleets ──────────────────────────────────────────────────────────────────
  await check('fleets: listed on every page, sorted, without who made them', async () => {
    const { status, body } = await listFleets(world({ ddbPageSize: 1 }));
    assert.deepStrictEqual([status, body], [200, { fleets: [
      { fleet_id: 'NORTH', name: 'North', created_at: 1 },
      { fleet_id: 'SOUTH', name: 'South', created_at: 2 },
    ] }]);
  });

  await check('fleets: create is a 201 with the name trimmed, and shows in the list', async () => {
    const api = world();
    const res = await createFleet(api, { fleet_id: 'WEST-1', name: '  West Co  ' });
    assert.equal(res.status, 201);
    const { created_at, ...rest } = res.body.fleet;
    assert.deepStrictEqual(rest, { fleet_id: 'WEST-1', name: 'West Co' });
    assert.equal(typeof created_at, 'number');
    assert.deepStrictEqual(api.db.get(TABLES.fleets, { fleet_id: 'WEST-1' }),
      { fleet_id: 'WEST-1', name: 'West Co', created_by: ADMIN, created_at });
    audited(res, { action: 'create_fleet', target: 'WEST-1', old: null, new: { name: 'West Co' } });
    assert.ok((await listFleets(api)).body.fleets.some((f) => f.fleet_id === 'WEST-1'));
  });

  await check('fleets: an id that is taken is a 409 and keeps its fleet; a name can repeat', async () => {
    const api = world();
    refused(await createFleet(api, { fleet_id: 'NORTH', name: 'Other' }), 409, 'Fleet already exists');
    assert.equal(api.db.get(TABLES.fleets, { fleet_id: 'NORTH' }).name, 'North');
    assert.equal((await createFleet(api, { fleet_id: 'NORTH-2', name: 'North' })).status, 201);
  });

  await check('fleets: a bad id, name or body is a 400 and writes nothing', async () => {
    const api = world();
    for (const fleet_id of [undefined, null, '', 'W', 'west', '-WEST', 'WE ST', 'W'.repeat(65), 7]) {
      assert.equal((await createFleet(api, { fleet_id, name: 'West' })).status, 400, String(fleet_id));
    }
    for (const name of [undefined, null, '', '   ', 'x'.repeat(61), 7]) {
      refused(await createFleet(api, { fleet_id: 'WEST', name }), 400, 'name must be 1-60 characters');
    }
    for (const body of ['{bad', 'null', '[]', '7']) refused(await createFleet(api, body), 400, 'Invalid JSON');
    assert.deepStrictEqual(writes(api), []);
    assert.equal((await createFleet(api, { fleet_id: 'WEST', name: ` ${'x'.repeat(60)} ` })).status, 201);
  });

  // ── Unit assignment ─────────────────────────────────────────────────────────
  const unitItem = (api, unit) => api.db.get(TABLES.units, { unit });

  await check('assign: a unit that has never been seen can join a fleet', async () => {
    const api = world();
    const res = await assign(api, 'TRUCK-001', { fleet_id: 'NORTH' });
    assert.deepStrictEqual([res.status, res.body], [200, { unit: 'TRUCK-001', fleet_id: 'NORTH' }]);
    const { assigned_at, ...rest } = unitItem(api, 'TRUCK-001');
    assert.deepStrictEqual(rest, { unit: 'TRUCK-001', fleet_id: 'NORTH', assigned_by: ADMIN });
    assert.equal(typeof assigned_at, 'number');
    audited(res, { action: 'assign_unit', target: 'TRUCK-001', old: null, new: 'NORTH' });
  });

  await check('assign: moving a unit replaces who assigned it and when', async () => {
    const api = world();
    const res = await assign(api, 'N1', { fleet_id: 'SOUTH' });
    assert.equal(res.status, 200);
    const item = unitItem(api, 'N1');
    assert.deepStrictEqual([item.fleet_id, item.assigned_by], ['SOUTH', ADMIN]);
    assert.ok(item.assigned_at > 5);
    audited(res, { action: 'assign_unit', target: 'N1', old: 'NORTH', new: 'SOUTH' });
  });

  await check('assign: the same fleet again changes and logs nothing', async () => {
    const api = world();
    const res = await assign(api, 'N1', { fleet_id: 'NORTH' });
    assert.deepStrictEqual([res.status, res.body, res.audit], [200, { unit: 'N1', fleet_id: 'NORTH' }, []]);
    assert.deepStrictEqual([unitItem(api, 'N1'), writes(api)], [UNITS[0], []]);
  });

  await check('assign: the old fleet logged is the one the write replaced', async () => {
    for (const [fleet_id, logged] of [
      ['SOUTH', [{ audit: true, action: 'assign_unit', by: ADMIN, target: 'N1', old: 'WEST', new: 'SOUTH' }]],
      [null, [{ audit: true, action: 'assign_unit', by: ADMIN, target: 'N1', old: 'WEST', new: null }]],
      ['WEST', []], // already moved there by someone else
    ]) {
      const api = world({ fleets: [...FLEETS, { fleet_id: 'WEST', name: 'West' }] });
      afterNextRead(api, TABLES.units, () => api.db.put(TABLES.units, { unit: 'N1', fleet_id: 'WEST' }));
      const res = await assign(api, 'N1', { fleet_id });
      assert.deepStrictEqual([res.status, res.audit], [200, logged], String(fleet_id));
    }
  });

  await check('assign: null deletes the item, and a second time changes nothing', async () => {
    const api = world();
    const res = await assign(api, 'N1', { fleet_id: null });
    assert.deepStrictEqual([res.status, res.body], [200, { unit: 'N1', fleet_id: null }]);
    assert.equal(unitItem(api, 'N1'), null);
    audited(res, { action: 'assign_unit', target: 'N1', old: 'NORTH', new: null });
    const again = await assign(api, 'N1', { fleet_id: null });
    assert.deepStrictEqual([again.status, again.body, again.audit], [200, { unit: 'N1', fleet_id: null }, []]);
  });

  await check('assign: a bad fleet, unit or body is a 400 and writes nothing', async () => {
    const api = world();
    for (const fleet_id of ['WEST', 'north', '', 7, ['NORTH']]) {
      refused(await assign(api, 'N1', { fleet_id }), 400, 'Unknown fleet', String(fleet_id));
    }
    refused(await assign(api, 'N1', {}), 400, 'fleet_id required, or null to unassign');
    for (const fleet_id of ['NORTH', null]) {
      refused(await assign(api, 'APU-DEMO-01', { fleet_id }), 400, 'demo units cannot be in a fleet');
      for (const unit of ['bad name', 'truck-001', 'T'.repeat(25)]) {
        assert.equal((await assign(api, unit, { fleet_id })).status, 400, unit);
      }
    }
    for (const body of ['{bad', 'null', '[]']) refused(await assign(api, 'N1', body), 400, 'Invalid JSON');
    assert.deepStrictEqual(writes(api), []);
  });

  // ── Creating a user ─────────────────────────────────────────────────────────
  const NEW_USER = { email: 'new@x.com', password: PASSWORD, role: 'eu', fleet_id: 'NORTH', units: ['N1', 'N1'] };

  await check('create user: the email is stored in lowercase, with the access, and can sign in', async () => {
    const api = world();
    const res = await createUser(api, { ...NEW_USER, email: ' New@X.com ' });
    assert.equal(res.status, 201);
    const access = { role: 'eu', fleet_id: 'NORTH', units: ['N1'] };
    const { message, ...body } = res.body;
    assert.deepStrictEqual(body, { email: 'new@x.com', ...access });
    const { created_at, ...stored } = record(api, 'new@x.com');
    assert.deepStrictEqual(stored, { email: 'new@x.com', ...access, created_by: ADMIN });
    audited(res, { action: 'create_user', target: 'new@x.com', old: null, new: access });
    assert.equal((await login(api, 'new@x.com', PASSWORD)).status, 200);
  });

  await check('create user: a record left without an account is replaced, and logged as old', async () => {
    const api = world();
    api.db.put(TABLES.users, { email: 'new@x.com', role: 'admin', email_alerts: true });
    const res = await createUser(api, NEW_USER);
    assert.equal(res.status, 201);
    assert.equal(record(api, 'new@x.com').email_alerts, undefined);
    audited(res, { action: 'create_user', target: 'new@x.com',
      old: { role: 'admin', fleet_id: null, units: [] }, new: { role: 'eu', fleet_id: 'NORTH', units: ['N1'] } });
  });

  await check('create user: a role without a fleet or units stores neither', async () => {
    const api = world();
    await createUser(api, { email: 'boss@x.com', password: PASSWORD, role: 'admin' });
    await createUser(api, { email: 'fm@x.com', password: PASSWORD, role: 'fm', fleet_id: 'NORTH' });
    const attrs = (email) => Object.keys(record(api, email)).sort();
    assert.deepStrictEqual(attrs('boss@x.com'), ['created_at', 'created_by', 'email', 'role']);
    assert.deepStrictEqual(attrs('fm@x.com'), ['created_at', 'created_by', 'email', 'fleet_id', 'role']);
  });

  await check('create user: a bad request is a 400 with no Cognito call and no write', async () => {
    const api = world();
    for (const bad of [
      { email: undefined }, { email: 7 }, { email: ' ' }, { email: 'no-at-sign' }, { email: 'a b@x.com' }, { email: 'a%41@x.com' },
      { password: undefined }, { password: '' }, { password: 7 },
      { role: undefined }, { role: 'boss' }, { fleet_id: undefined }, { fleet_id: 'WEST' },
      { units: ['S1'] }, { units: ['U1'] }, { units: 'N1' }, { role: 'fm' }, { role: 'admin' },
    ]) assert.equal((await createUser(api, { ...NEW_USER, ...bad })).status, 400, JSON.stringify(bad));
    for (const body of ['{bad', 'null', '[]']) refused(await createUser(api, body), 400, 'Invalid JSON');
    assert.deepStrictEqual([api.calls.cognito, writes(api)], [[], []]);
  });

  await check('create user: a failed read is a 500 with no Cognito call', async () => {
    for (const table of [TABLES.fleets, TABLES.units]) {
      const api = world();
      api.failDdb(table);
      refused(await createUser(api, NEW_USER), 500, SERVER_ERROR);
      assert.deepStrictEqual([api.calls.cognito, writes(api)], [[], []]);
    }
  });

  await check('create user: an account that exists is a 409 and stays as it is', async () => {
    const api = world();
    refused(await createUser(api, { ...NEW_USER, email: 'Driver@X.com' }), 409, 'User already exists');
    assert.deepStrictEqual(record(api, DRIVER), DRIVER_RECORD);
    assert.deepStrictEqual([cognitoCalls(api), writes(api)], [['AdminCreateUserCommand'], []]);
    assert.equal((await login(api, DRIVER, 'Old-Pw-1234567')).status, 200);
  });

  await check('create user: a password or email Cognito refuses is a 400, before or after the account is made', async () => {
    for (const command of ['AdminCreateUserCommand', 'AdminSetUserPasswordCommand']) {
      const api = world();
      for (const [errorName, message] of [
        ['InvalidPasswordException', PASSWORD_RULES],
        ['InvalidParameterException', `Check the email and the password. ${PASSWORD_RULES}`],
      ]) {
        const undo = api.failCognito(command, errorName);
        refused(await createUser(api, NEW_USER), 400, message, `${command} ${errorName}`);
        undo();
      }
      assert.equal(record(api, 'new@x.com'), null);
      assert.equal((await createUser(api, NEW_USER)).status, 201, command);
    }
  });

  await check('create user: a failure after the account is made removes the record, then the account', async () => {
    for (const fail of [
      (api) => api.failCognito('AdminSetUserPasswordCommand', 'InternalErrorException'),
      (api) => api.failDdb(TABLES.users, 'PutCommand'),
    ]) {
      const api = world();
      const undo = fail(api);
      const { delete: remove } = api.db;
      let accountsGone;
      api.db.delete = (table, key) => {
        accountsGone = cognitoCalls(api).includes('AdminDeleteUserCommand');
        remove(table, key);
      };
      refused(await createUser(api, NEW_USER), 500, SERVER_ERROR);
      assert.equal(record(api, 'new@x.com'), null);
      assert.equal(cognitoCalls(api).at(-1), 'AdminDeleteUserCommand');
      assert.equal(accountsGone, false, 'the account went before the record');
      undo();
      assert.equal((await createUser(api, NEW_USER)).status, 201);
    }
  });

  await check('create user: a failed clean-up is logged and still returns the error', async () => {
    const api = world();
    api.failDdb(TABLES.users, 'PutCommand');
    api.failDdb(TABLES.users, 'DeleteCommand');
    api.failCognito('AdminDeleteUserCommand', 'InternalErrorException');
    const res = await createUser(api, NEW_USER);
    refused(res, 500, SERVER_ERROR);
    const cleanUp = res.logs.filter((l) => l.includes('clean-up failed'));
    assert.equal(cleanUp.length, 2);
    for (const line of cleanUp) assert.ok(line.includes('new@x.com'), line);
  });

  // ── Changing access ─────────────────────────────────────────────────────────
  await check('patch: changes the access and keeps everything else on the record', async () => {
    const api = world();
    const res = await patchUser(api, DRIVER, { units: ['N2', 'N1'] });
    const access = { role: 'eu', fleet_id: 'NORTH', units: ['N2', 'N1'] };
    const { message, ...body } = res.body;
    assert.deepStrictEqual([res.status, body], [200, { email: DRIVER, ...access }]);
    assert.deepStrictEqual(record(api, DRIVER), { ...DRIVER_RECORD, ...access });
    audited(res, { action: 'update_user', target: DRIVER,
      old: { role: 'eu', fleet_id: 'NORTH', units: ['N1'] }, new: access });
  });

  await check('patch: a new role removes what it does not have; email_alerts survives', async () => {
    const api = world();
    assert.equal((await patchUser(api, DRIVER, { role: 'fm' })).status, 200);
    assert.deepStrictEqual(record(api, DRIVER), { email: DRIVER, role: 'fm', fleet_id: 'NORTH', email_alerts: true });
    assert.equal((await patchUser(api, DRIVER, { role: 'admin' })).status, 200);
    assert.deepStrictEqual(record(api, DRIVER), { email: DRIVER, role: 'admin', email_alerts: true });
    refused(await patchUser(api, DRIVER, { role: 'eu' }), 400, 'role eu needs a fleet');
  });

  await check('patch: units are stored as a list, even an empty one', async () => {
    const api = world();
    await patchUser(api, DRIVER, { units: [] });
    assert.deepStrictEqual(record(api, DRIVER).units, []);
    assert.ok(Array.isArray(writes(api)[0].input.ExpressionAttributeValues[':units']));
  });

  await check('patch: the resulting record is validated', async () => {
    const api = world();
    refused(await patchUser(api, DRIVER, { fleet_id: 'SOUTH' }), 400, 'Not in fleet SOUTH: N1');
    refused(await patchUser(api, DRIVER, { units: ['S1'] }), 400, 'Not in fleet NORTH: S1');
    for (const body of [{}, { email_alerts: false }]) {
      refused(await patchUser(api, DRIVER, body), 400, 'role, fleet_id or units required');
    }
    for (const body of ['{bad', 'null', '[]']) refused(await patchUser(api, DRIVER, body), 400, 'Invalid JSON');
    assert.deepStrictEqual([record(api, DRIVER), writes(api)], [DRIVER_RECORD, []]);
  });

  await check('patch: the same access again writes and logs nothing', async () => {
    const api = world();
    const res = await patchUser(api, DRIVER, { role: 'eu', units: ['N1'] });
    assert.deepStrictEqual([res.status, res.audit, writes(api)], [200, [], []]);
  });

  await check('patch: nobody changes their own role, whatever the case of the email', async () => {
    const api = world();
    for (const email of [ADMIN, 'Admin@X.com']) {
      refused(await patchUser(api, email, { role: 'fm', fleet_id: 'NORTH' }), 400, "You can't change your own role");
    }
    assert.equal(record(api, ADMIN).role, 'admin');
    const same = await patchUser(api, ADMIN, { role: 'admin' });
    assert.deepStrictEqual([same.status, same.audit], [200, []]);
  });

  await check('patch: an email not in Cognito is a 404 and makes no record', async () => {
    const api = world();
    for (const email of ['nobody@x.com', 'Driver@X.com']) {
      refused(await patchUser(api, email, { role: 'fm', fleet_id: 'NORTH' }), 404, 'User not found');
    }
    assert.equal(api.db.items(TABLES.users).length, 2);
  });

  await check('patch: an account with no record gets one', async () => {
    const api = world();
    refused(await patchUser(api, 'bare@x.com', { fleet_id: 'NORTH' }), 400, 'role must be one of: admin, fm, maint, eu');
    const res = await patchUser(api, 'bare@x.com', { role: 'fm', fleet_id: 'NORTH' });
    assert.equal(res.status, 200);
    assert.deepStrictEqual(record(api, 'bare@x.com'), { email: 'bare@x.com', role: 'fm', fleet_id: 'NORTH' });
    audited(res, { action: 'update_user', target: 'bare@x.com', old: null,
      new: { role: 'fm', fleet_id: 'NORTH', units: [] } });
  });

  await check('patch: a record that goes away or appears meanwhile is a 409', async () => {
    for (const [email, meanwhile] of [
      [DRIVER, (api) => api.db.delete(TABLES.users, { email: DRIVER })],
      ['bare@x.com', (api) => api.db.put(TABLES.users, { email: 'bare@x.com', role: 'eu' })],
    ]) {
      const api = world();
      const { get } = api.db;
      // The fleet lookup comes between reading the record and writing it.
      api.db.get = (table, key) => {
        if (table === TABLES.fleets) meanwhile(api);
        return get(table, key);
      };
      refused(await patchUser(api, email, { role: 'fm', fleet_id: 'NORTH' }), 409, 'This user just changed. Try again.');
      assert.notEqual(record(api, email)?.role, 'fm', email);
    }
  });

  await check('patch: access that changed since it was read is a 409 and stays', async () => {
    const FM = { email: DRIVER, role: 'fm', fleet_id: 'NORTH' };
    for (const [stored, meanwhile, body] of [
      [FM, DRIVER_RECORD, { fleet_id: 'SOUTH' }],                                    // demoted
      [FM, { ...FM, fleet_id: 'WEST' }, { role: 'maint' }],
      [FM, { ...FM, units: ['N1'] }, { role: 'maint' }],                             // units appear
      [DRIVER_RECORD, { ...DRIVER_RECORD, units: ['N1', 'N2'] }, { units: [] }],
      [{ email: DRIVER }, { email: DRIVER, role: 'eu' }, { role: 'fm', fleet_id: 'NORTH' }],
    ]) {
      const api = world({ users: [{ email: ADMIN, role: 'admin' }, stored] });
      afterNextRead(api, TABLES.fleets, () => api.db.put(TABLES.users, meanwhile));
      refused(await patchUser(api, DRIVER, body), 409, 'This user just changed. Try again.', JSON.stringify(body));
      assert.deepStrictEqual(record(api, DRIVER), meanwhile);
    }
  });

  await check('patch: a change to anything but the access does not get in the way', async () => {
    const api = world();
    afterNextRead(api, TABLES.fleets, () => api.db.put(TABLES.users, { ...DRIVER_RECORD, email_alerts: false }));
    assert.equal((await patchUser(api, DRIVER, { units: [] })).status, 200);
    assert.deepStrictEqual(record(api, DRIVER), { ...DRIVER_RECORD, units: [], email_alerts: false });
  });

  await check('patch: an admin demoted during the request cannot take the role back', async () => {
    const demoted = { email: ADMIN, role: 'fm', fleet_id: 'NORTH' };
    const api = world();
    afterNextRead(api, TABLES.users, () => api.db.put(TABLES.users, demoted));
    refused(await patchUser(api, ADMIN, { role: 'admin' }), 400, "You can't change your own role");
    assert.deepStrictEqual(record(api, ADMIN), demoted);
  });

  await check('patch: a failed read or write is a 500 and changes nothing', async () => {
    for (const fail of [
      (api) => api.failDdb(TABLES.fleets),
      (api) => api.failDdb(TABLES.units),
      (api) => api.failDdb(TABLES.users, 'UpdateCommand'),
      (api) => api.failCognito('AdminGetUserCommand', 'InternalErrorException'),
    ]) {
      const api = world();
      fail(api);
      refused(await patchUser(api, DRIVER, { units: ['N2'] }), 500, SERVER_ERROR);
      assert.deepStrictEqual(record(api, DRIVER), DRIVER_RECORD);
    }
  });

  // ── Deleting a user, and setting a password ─────────────────────────────────
  const DRIVER_ACCESS = { role: 'eu', fleet_id: 'NORTH', units: ['N1'] };

  await check('delete: removes the record and the account', async () => {
    const api = world();
    const res = await deleteUser(api, DRIVER);
    assert.deepStrictEqual([res.status, record(api, DRIVER)], [200, null]);
    audited(res, { action: 'delete_user', target: DRIVER, old: DRIVER_ACCESS, new: null });
    assert.equal((await login(api, DRIVER, 'Old-Pw-1234567')).status, 401);
  });

  await check('delete: the record goes first, and a second delete finishes after a Cognito failure', async () => {
    const api = world();
    const undo = api.failCognito('AdminDeleteUserCommand', 'InternalErrorException');
    const first = await deleteUser(api, DRIVER);
    assert.deepStrictEqual([first.status, first.body], [500, { error: SERVER_ERROR }]);
    audited(first, { action: 'delete_user', target: DRIVER, old: DRIVER_ACCESS, new: null });
    assert.equal(record(api, DRIVER), null);
    undo();
    const res = await deleteUser(api, DRIVER);
    assert.equal(res.status, 200);
    audited(res, { action: 'delete_user', target: DRIVER, old: null, new: null });
    assert.equal((await login(api, DRIVER, 'Old-Pw-1234567')).status, 401);
  });

  await check('delete: a failed record delete leaves the account alone', async () => {
    const api = world();
    api.failDdb(TABLES.users, 'DeleteCommand');
    refused(await deleteUser(api, DRIVER), 500, SERVER_ERROR);
    assert.deepStrictEqual([record(api, DRIVER), cognitoCalls(api)], [DRIVER_RECORD, []]);
  });

  await check('delete: a record with no account is removed; with neither it is a 404', async () => {
    const api = world();
    api.db.put(TABLES.users, { email: 'left@x.com', role: 'fm', fleet_id: 'NORTH' });
    const res = await deleteUser(api, 'left@x.com');
    assert.deepStrictEqual([res.status, record(api, 'left@x.com')], [200, null]);
    audited(res, { action: 'delete_user', target: 'left@x.com',
      old: { role: 'fm', fleet_id: 'NORTH', units: [] }, new: null });
    refused(await deleteUser(api, 'left@x.com'), 404, 'User not found');
  });

  await check('delete: not your own account, whatever the case of the email', async () => {
    const api = world();
    for (const email of [ADMIN, 'Admin@X.com']) {
      refused(await deleteUser(api, email), 400, 'Cannot delete your own account');
    }
    assert.deepStrictEqual([cognitoCalls(api), writes(api)], [[], []]);
  });

  await check('set password: works, and logs one line with no values', async () => {
    const api = world();
    const res = await setPassword(api, DRIVER, PASSWORD);
    assert.equal(res.status, 200);
    audited(res, { action: 'set_password', target: DRIVER, old: null, new: null });
    refused(await setPassword(api, 'nobody@x.com', PASSWORD), 404, 'User not found');
  });

  // Cognito also takes an account's id as its username.
  await check('a path that is not an email reaches no account', async () => {
    const api = world({ cognitoUsers: [{ email: ADMIN, username: '1b2c-3d4e' }] });
    const message = 'email path parameter required';
    refused(await patchUser(api, '1b2c-3d4e', { role: 'admin' }), 400, message);
    refused(await deleteUser(api, '1b2c-3d4e'), 400, message);
    refused(await setPassword(api, '1b2c-3d4e', PASSWORD), 400, message);
    assert.deepStrictEqual([cognitoCalls(api), writes(api)], [[], []]);
  });

  await check('a path email that cannot be decoded is a 400', async () => {
    const api = world();
    for (const email of ['50%@x.com', '%zz@x.com']) {
      refused(await patchUser(api, email, { role: 'admin' }), 400, 'email is not valid');
      refused(await deleteUser(api, email), 400, 'email is not valid');
      refused(await setPassword(api, email, PASSWORD), 400, 'email is not valid');
    }
    assert.deepStrictEqual([cognitoCalls(api), writes(api)], [[], []]);
  });

  await check('every read that decides a change is strongly consistent', async () => {
    const api = world();
    await createFleet(api, { fleet_id: 'WEST', name: 'West' });
    await assign(api, 'N2', { fleet_id: 'SOUTH' });
    await createUser(api, NEW_USER);
    await patchUser(api, DRIVER, { units: [] });
    await deleteUser(api, DRIVER);
    for (const { command, input } of api.calls.ddb.filter((c) => c.command === 'GetCommand')) {
      assert.equal(input.ConsistentRead, true, `${command} ${input.TableName}`);
    }
  });

  if (failed) { console.error(`admin.test.js: ${failed} failed`); process.exit(1); }
  console.log('admin.test.js: all checks passed');
})();
