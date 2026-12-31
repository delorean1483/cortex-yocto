'use strict';
// Run: node cloud/lambda/shared/alert-reads.test.js
const assert = require('node:assert');
const { alertReads } = require('./alert-reads');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

class ScanCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }

const USERS = [
  { email: 'a@x', email_alerts: true, role: 'admin', created_by: 'x' },
  { email: 'b@x', email_alerts: true, role: 'fm', fleet_id: 'A', created_at: 1 },
  { email: 'c@x', email_alerts: false, role: 'eu', fleet_id: 'A', units: ['A1'] },
];

// Behaves as DynamoDB does in the ways that matter here: one item per page, only
// the projected attributes come back, and a read that isn't consistent still
// sees the unit's previous fleet.
function fakeDdb() {
  const tables = [];
  return {
    tables,
    send: async (command) => {
      const { input } = command;
      tables.push(input.TableName);
      if (command instanceof ScanCommand) {
        const at = input.ExclusiveStartKey?.at ?? 0;
        const names = input.ProjectionExpression
          ? input.ProjectionExpression.split(',').map((p) => input.ExpressionAttributeNames[p.trim()])
          : Object.keys(USERS[at]);
        const item = Object.fromEntries(Object.entries(USERS[at]).filter(([k]) => names.includes(k)));
        return { Items: [item], ...(at + 1 < USERS.length ? { LastEvaluatedKey: { at: at + 1 } } : {}) };
      }
      if (input.Key.unit !== 'A1') return {};
      return { Item: { unit: 'A1', fleet_id: input.ConsistentRead === true ? 'NEW' : 'OLD' } };
    },
  };
}

const reads = (ddb) => alertReads({
  ddb, ScanCommand, GetCommand, usersTable: 'the-users', unitsTable: 'the-units',
});

(async () => {
  await check('scanUsers reads every page of the users table', async () => {
    const ddb = fakeDdb();
    const users = await reads(ddb).scanUsers();
    assert.deepStrictEqual(users.map((u) => u.email), ['a@x', 'b@x', 'c@x']);
    assert.deepStrictEqual(ddb.tables, ['the-users', 'the-users', 'the-users']);
  });

  await check('scanUsers returns every field the recipient rule needs, and no others', async () => {
    const users = await reads(fakeDdb()).scanUsers();
    assert.deepStrictEqual(users, [
      { email: 'a@x', email_alerts: true, role: 'admin' },
      { email: 'b@x', email_alerts: true, role: 'fm', fleet_id: 'A' },
      { email: 'c@x', email_alerts: false, role: 'eu', fleet_id: 'A', units: ['A1'] },
    ]);
  });

  await check('unitFleet reads the units table consistently', async () => {
    const ddb = fakeDdb();
    assert.strictEqual(await reads(ddb).unitFleet('A1'), 'NEW');
    assert.deepStrictEqual(ddb.tables, ['the-units']);
  });

  await check('unitFleet is null for a unit with no item', async () => {
    assert.strictEqual(await reads(fakeDdb()).unitFleet('U1'), null);
  });

  await check('a failed read rejects', async () => {
    const down = reads({ send: async () => { throw new Error('throttled'); } });
    await assert.rejects(down.scanUsers(), /throttled/);
    await assert.rejects(down.unitFleet('A1'), /throttled/);
  });

  if (failed) { console.error(`alert-reads.test.js: ${failed} failed`); process.exit(1); }
  console.log('alert-reads.test.js: all checks passed');
})();
