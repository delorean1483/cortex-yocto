'use strict';
// Run: node cloud/lambda/api/identity.test.js
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { makeApi, TABLES, JWT_SECRET, RESET_CODE } = require('./harness.test');
const { identityFromIdToken } = require('./api');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

const PASSWORD = 'Pw-123456789';
const ADMIN = { email: 'admin@x.com', role: 'admin' };
const login = (api, email = 'admin@x.com', password = PASSWORD) =>
  api.call('POST /auth/login', { body: { email, password } });
const refresh = (api, refresh_token) => api.call('POST /auth/refresh', { body: { refresh_token } });

// Runs `verify` for both ways to get a token, each on its own API with this one
// Cognito user. The fake's refresh token is `refresh-<sub>`.
async function eachSignIn(user, options, verify) {
  const cognitoUsers = [{ sub: 'person', password: PASSWORD, ...user }];
  for (const [name, signIn] of [
    ['login', (api) => login(api, user.username || user.email)],
    ['refresh', (api) => refresh(api, 'refresh-person')],
  ]) {
    const api = makeApi({ ...options, cognitoUsers });
    await verify(() => signIn(api), api, name);
  }
}

// Expects a 500 with nothing but the generic message, and returns what was logged.
async function internalError(attempt, name) {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.map((a) => a?.stack || String(a)).join(' '));
  let res;
  try { res = await attempt(); } finally { console.error = original; }
  assert.deepStrictEqual([res.status, res.body], [500, { error: 'Internal server error' }], name);
  return logged.join('\n');
}

(async () => {
  await check('login sends the typed email to Cognito trimmed and in lowercase', async () => {
    const api = makeApi({ users: [ADMIN], cognitoUsers: [{ email: 'admin@x.com', password: PASSWORD }] });
    const res = await login(api, '  Admin@X.com ');
    assert.equal(res.status, 200);
    assert.equal(api.calls.cognito[0].input.AuthParameters.USERNAME, 'admin@x.com');
    assert.equal(api.calls.cognito[0].input.AuthParameters.PASSWORD, PASSWORD);
    assert.equal(jwt.verify(res.body.token, JWT_SECRET).role, 'admin');
  });

  await check('login needs an email and a password', async () => {
    const api = makeApi();
    for (const body of [{ password: 'p' }, { email: '  ', password: 'p' }, { email: 7, password: 'p' }, { email: 'a@x.com' }]) {
      const res = await api.call('POST /auth/login', { body });
      assert.deepStrictEqual([res.status, res.body], [400, { error: 'email and password required' }]);
    }
    assert.equal(api.calls.cognito.length, 0);
  });

  await check('a wrong password is a 401', async () => {
    const api = makeApi({ cognitoUsers: [{ email: 'admin@x.com', password: PASSWORD }] });
    assert.equal((await login(api, 'admin@x.com', 'wrong')).status, 401);
  });

  await check('the token email is the ID token email exactly as Cognito returned it', async () => {
    await eachSignIn({ username: 'pat@x.com', email: 'Pat@X.com' },
      { users: [{ email: 'Pat@X.com', role: 'fm' }] },
      async (attempt, api, name) => {
        const res = await attempt();
        assert.equal(res.status, 200, name);
        const { email, sub, role } = jwt.verify(res.body.token, JWT_SECRET);
        assert.deepStrictEqual({ email, sub, role }, { email: 'Pat@X.com', sub: 'Pat@X.com', role: 'fm' }, name);
      });
  });

  await check('an email in another case does not get the stored role', async () => {
    await eachSignIn({ username: 'admin@x.com', email: 'Admin@X.com' }, { users: [ADMIN] },
      async (attempt, api, name) => {
        assert.equal(jwt.verify((await attempt()).body.token, JWT_SECRET).role, 'eu', name);
      });
  });

  await check('no record or an unknown role signs in as eu', async () => {
    for (const users of [[], [{ email: 'a@x.com' }], [{ email: 'a@x.com', role: 'owner' }], [{ email: 'a@x.com', role: 'constructor' }]]) {
      await eachSignIn({ email: 'a@x.com' }, { users }, async (attempt, api, name) => {
        assert.equal(jwt.verify((await attempt()).body.token, JWT_SECRET).role, 'eu', name);
      });
    }
  });

  await check('the role is a strongly consistent read of the ID token email', async () => {
    await eachSignIn({ email: 'admin@x.com' }, { users: [ADMIN] }, async (attempt, api, name) => {
      await attempt();
      assert.deepStrictEqual(api.calls.ddb, [{
        command: 'GetCommand',
        input: { TableName: TABLES.users, Key: { email: 'admin@x.com' }, ConsistentRead: true },
      }], name);
    });
  });

  await check('an email that is not verified is a 403', async () => {
    for (const email_verified of [false, undefined, 'false']) {
      await eachSignIn({ email: 'admin@x.com', email_verified }, { users: [ADMIN] },
        async (attempt, api, name) => {
          const res = await attempt();
          assert.deepStrictEqual([res.status, res.body], [403, { error: 'Email not verified' }], `${name} ${email_verified}`);
        });
    }
  });

  await check('an ID token that is unreadable or has no email is a 500, and is not logged', async () => {
    const notJson = `h.${Buffer.from('SECRET-CLAIMS').toString('base64url')}.s`;
    const users = [ADMIN, { email: 'unknown', role: 'admin' }, { email: 'person', role: 'admin' }];
    const unreadable = [undefined, '', 'SECRET-TOKEN', notJson, `h.${Buffer.from('null').toString('base64url')}.s`];
    for (const broken of [...unreadable.map((idToken) => ({ idToken })), { email: undefined }, { email: '' }]) {
      await eachSignIn({ username: 'admin@x.com', email: 'admin@x.com', ...broken }, { users },
        async (attempt, api, name) => {
          const logged = await internalError(attempt, `${name} ${JSON.stringify(broken)}`);
          assert.doesNotMatch(logged, /SECRET|Pw-/);
          assert.equal(api.calls.ddb.length, 0);
        });
    }
  });

  await check('a users-table failure is a 500 with no token', async () => {
    await eachSignIn({ email: 'admin@x.com' }, { users: [ADMIN] }, async (attempt, api, name) => {
      api.failDdb(TABLES.users);
      await internalError(attempt, name);
    });
  });

  await check('login returns a refresh token that works, and a token the API accepts', async () => {
    const api = makeApi({ users: [ADMIN], cognitoUsers: [{ email: 'admin@x.com', password: PASSWORD }] });
    const first = await login(api);
    assert.equal(first.body.expires_in, 3600);
    const second = await refresh(api, first.body.refresh_token);
    assert.deepStrictEqual(Object.keys(second.body).sort(), ['expires_in', 'token']);
    const mine = await api.call('GET /fleet/me/alerts', { token: second.body.token });
    assert.deepStrictEqual(mine.body, { email: 'admin@x.com', email_alerts: false });
    assert.equal((await refresh(api, 'made-up')).status, 401);
  });

  await check('identityFromIdToken reads the email and whether it is verified', () => {
    const token = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    assert.deepStrictEqual(identityFromIdToken(token({ email: 'Zoë@X.com', email_verified: true })),
      { email: 'Zoë@X.com', verified: true });
    assert.deepStrictEqual(identityFromIdToken(token({ email: 'a@x.com' })), { email: 'a@x.com', verified: false });
    assert.throws(() => identityFromIdToken(token({ 'cognito:username': 'a@x.com', email_verified: true })));
  });

  await check('forgot and reset password send a lowercase email', async () => {
    const api = makeApi({ users: [ADMIN], cognitoUsers: [{ email: 'admin@x.com', password: PASSWORD }] });
    const forgot = await api.call('POST /auth/forgot-password', { body: { email: ' Admin@X.com' } });
    const reset = await api.call('POST /auth/reset-password', {
      body: { email: 'ADMIN@x.com ', code: RESET_CODE, password: 'New-123456789' },
    });
    assert.deepStrictEqual([forgot.status, reset.status], [200, 200]);
    assert.deepStrictEqual(api.calls.cognito.map((c) => c.input.Username), ['admin@x.com', 'admin@x.com']);
    assert.equal((await login(api, 'admin@x.com', 'New-123456789')).status, 200);
  });

  await check('an alert preference with no user record is a 403 and creates nothing', async () => {
    const api = makeApi();
    const res = await api.call('PUT /fleet/me/alerts', { as: 'ghost@x.com', body: { email_alerts: true } });
    assert.deepStrictEqual([res.status, res.body], [403, { error: 'Your account has no access yet' }]);
    assert.deepStrictEqual(api.db.items(TABLES.users), []);
  });

  await check('an alert preference changes only that attribute', async () => {
    const pat = { email: 'pat@x.com', role: 'eu', fleet_id: 'A', units: ['A1'] };
    const api = makeApi({ users: [pat] });
    const res = await api.call('PUT /fleet/me/alerts', { as: pat.email, body: { email_alerts: true } });
    assert.deepStrictEqual([res.status, res.body], [200, { email: pat.email, email_alerts: true }]);
    assert.deepStrictEqual(api.db.items(TABLES.users), [{ ...pat, email_alerts: true }]);
  });

  if (failed) { console.error(`identity.test.js: ${failed} failed`); process.exit(1); }
  console.log('identity.test.js: all checks passed');
})();
