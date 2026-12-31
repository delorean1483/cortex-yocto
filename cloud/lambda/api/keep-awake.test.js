'use strict';
// The daily keep-awake call (terraform/keep_awake.tf) and what can't pass for it.
// Run: node cloud/lambda/api/keep-awake.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const { CognitoIdentityProviderClient } = require('@aws-sdk/client-cognito-identity-provider');
const { IoTDataPlaneClient } = require('@aws-sdk/client-iot-data-plane');
const { S3Client } = require('@aws-sdk/client-s3');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const { makeApi } = require('./harness.test');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

// Every AWS command sent, on top of the harness's fakes.
const sent = [];
for (const Client of [SecretsManagerClient, CognitoIdentityProviderClient, IoTDataPlaneClient,
  S3Client, DynamoDBDocumentClient]) {
  const { send } = Client.prototype;
  Client.prototype.send = function record(command) {
    sent.push(command.constructor.name);
    return send.call(this, command);
  };
}

const SOURCE = 'ecofleet.keep-awake';
const ADMIN = { email: 'a@x.com', role: 'admin' };
const UNAUTHORIZED = [401, { error: 'Missing Bearer token' }];
const LATEST = 'GET /fleet/units/{unit}/latest';

(async () => {
  await check('the keep-awake call is answered without any AWS or InfluxDB call', async () => {
    const api = makeApi({ users: [ADMIN] });
    sent.length = 0;
    assert.deepStrictEqual(await api.invoke({ source: SOURCE }), { ok: true });
    assert.deepStrictEqual([sent, api.calls.influx], [[], []]);

    // The same counters do see an ordinary request.
    await api.call(LATEST, { as: ADMIN.email, path: { unit: 'TRUCK-001' } });
    assert.ok(sent.includes('GetSecretValueCommand') && sent.includes('GetCommand'), sent.join());
    assert.notEqual(api.calls.influx.length, 0);
  });

  await check('a request that names the source anywhere still needs a token', async () => {
    const api = makeApi();
    for (const [routeKey, options] of [
      ['POST /fleet/fleets', { body: { source: SOURCE } }],
      ['GET /fleet/units', { query: { source: SOURCE } }],
      [LATEST, { path: { unit: SOURCE } }],
    ]) {
      const res = await api.call(routeKey, options);
      assert.deepStrictEqual([res.status, res.body], UNAUTHORIZED, routeKey);
    }
  });

  await check('an event with a requestContext or another source is not the keep-awake call', async () => {
    const api = makeApi();
    const requestContext = { http: { method: 'GET', path: '/fleet/units' } };
    for (const event of [
      { routeKey: 'GET /fleet/units', headers: { source: SOURCE }, requestContext },
      { source: SOURCE, requestContext },
      { source: SOURCE, requestContext: null },
      { source: 'aws.events' },
      { source: [SOURCE] },
      { detail: { source: SOURCE } },
      {},
    ]) {
      const reply = await api.invoke(event);
      assert.deepStrictEqual([reply.statusCode, JSON.parse(reply.body)], UNAUTHORIZED, JSON.stringify(event));
    }
  });

  await check('the EventBridge rule sends the input the API answers', () => {
    const tf = fs.readFileSync(path.join(__dirname, '../../terraform/keep_awake.tf'), 'utf8');
    assert.equal(/input\s*=\s*jsonencode\(\{ source = "([^"]*)" \}\)/.exec(tf)?.[1], SOURCE);
  });

  if (failed) { console.error(`keep-awake.test.js: ${failed} failed`); process.exit(1); }
  console.log('keep-awake.test.js: all checks passed');
})();
