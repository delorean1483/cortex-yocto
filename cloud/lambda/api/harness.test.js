'use strict';
// Runs the real api.js handler against in-memory AWS and InfluxDB, for the other
// tests: const { makeApi } = require('./harness.test');
// Named *.test.js so the deploy zip leaves it out. Run on its own it checks itself:
//   node cloud/lambda/api/harness.test.js
//
//   const api = makeApi({
//     users:  [{ email, role, fleet_id, units }],      // DynamoDB items
//     units:  [{ unit, fleet_id }],
//     fleets: [{ fleet_id, name }],
//     cognitoUsers: [{ email, password }],             // see cognitoUser()
//     influxRows: (query) => rows,                     // default: no rows
//     shadows: { 'TRUCK-001': { state: { reported } } },
//     ddbPageSize: 2,                                  // default: one page
//   });
//   const { status, body, raw } = await api.call('GET /fleet/units/{unit}/latest', {
//     as: 'a@x.com', path: { unit: 'TRUCK-001' }, query: { start: '-1h' }, body: {} });
//
// Anything the fakes don't support makes call() reject, even when api.js catches
// the error, so a test can't pass on a reply that only came from the harness.
const { AsyncLocalStorage } = require('node:async_hooks');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const { CognitoIdentityProviderClient } = require('@aws-sdk/client-cognito-identity-provider');
const { IoTDataPlaneClient } = require('@aws-sdk/client-iot-data-plane');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const { InfluxDB } = require('@influxdata/influxdb-client');
const jwt = require('jsonwebtoken');

const TABLES = {
  users:       'ecofleet-prod-users',
  units:       'ecofleet-prod-units',
  fleets:      'ecofleet-prod-fleets',
  locations:   'ecofleet-prod-unit-locations',
  maintenance: 'ecofleet-prod-maintenance',
};
const JWT_SECRET = 'test-jwt-secret';
const RESET_CODE = '123456';
const SECRETS = { 'test-jwt-arn': JWT_SECRET, 'test-influx-arn': 'test-influx-token' };

// api.js reads these when it is loaded.
Object.assign(process.env, {
  AWS_REGION: 'us-east-1',
  JWT_SECRET_ARN: 'test-jwt-arn',
  INFLUX_SECRET_ARN: 'test-influx-arn',
  INFLUX_PRIVATE_IP: '127.0.0.1',
  COGNITO_USER_POOL_ID: 'test-pool',
  COGNITO_CLIENT_ID: 'test-client',
  USERS_TABLE: TABLES.users,
  UNITS_TABLE: TABLES.units,
  FLEETS_TABLE: TABLES.fleets,
  LOCATIONS_TABLE: TABLES.locations,
  MAINTENANCE_TABLE: TABLES.maintenance,
});

// ── Shared by the fakes ───────────────────────────────────────────────────────
// One store per handler run: { world, misuse }. It tells the shared prototypes
// which makeApi() a call belongs to.
const run = new AsyncLocalStorage();

const awsError = (name, message = name) => Object.assign(new Error(message), { name });

function unsupported(message) {
  const e = new Error(`harness: ${message}`);
  const store = run.getStore();
  if (store) store.misuse ??= e;
  return e;
}

// Refuses parameters a fake would otherwise ignore.
function only(command, input, allowed) {
  const extra = Object.keys(input).filter((k) => input[k] !== undefined && !allowed.includes(k));
  if (extra.length) throw unsupported(`${command} does not support ${extra.join(', ')}`);
}

function currentWorld(what) {
  const store = run.getStore();
  if (!store) throw unsupported(`${what} outside call()`);
  return store.world;
}

// ── DynamoDB ──────────────────────────────────────────────────────────────────
const KEYS = {
  [TABLES.users]: ['email'],
  [TABLES.units]: ['unit'],
  [TABLES.fleets]: ['fleet_id'],
  [TABLES.locations]: ['unit'],
  [TABLES.maintenance]: ['unit', 'ts'],
};
const INDEXES = { [TABLES.units]: { 'fleet_id-index': 'fleet_id' } };
// Attribute names used here that DynamoDB only takes as a #placeholder.
const RESERVED = ['name', 'role', 'status', 'type', 'unit'];

const invalid = (message) => awsError('ValidationException', message);
// Copies through DynamoDB's own format, so what it can't store fails here too.
const copy = (value) => unmarshall(marshall(value));

const keyOf = (table, item) => JSON.stringify(KEYS[table].map((k) => item[k]));

function makeTables(seed) {
  const tables = Object.fromEntries(Object.keys(KEYS).map((name) => [name, new Map()]));
  const tableOf = (name) => {
    if (!tables[name]) throw unsupported(`unknown table ${name}`);
    return tables[name];
  };
  const db = {
    get: (table, key) => {
      const item = tableOf(table).get(keyOf(table, key));
      return item ? copy(item) : null;
    },
    put: (table, item) => { tableOf(table).set(keyOf(table, item), copy(item)); },
    delete: (table, key) => { tableOf(table).delete(keyOf(table, key)); },
    items: (table) => [...tableOf(table).values()].map(copy),
  };
  for (const [table, items] of Object.entries(seed)) items.forEach((item) => db.put(table, item));
  return db;
}

// Resolves the names and values in one command's expressions. done() rejects
// unused ones, as DynamoDB does.
function expressionScope(input) {
  const names = input.ExpressionAttributeNames || {};
  const values = input.ExpressionAttributeValues ? copy(input.ExpressionAttributeValues) : {};
  const used = new Set();
  const lookup = (from, token) => {
    if (!Object.hasOwn(from, token)) throw invalid(`${token} is not defined`);
    used.add(token);
    return from[token];
  };
  return {
    name: (token) => {
      if (token.startsWith('#')) return lookup(names, token);
      if (RESERVED.includes(token.toLowerCase())) throw invalid(`reserved keyword: ${token}`);
      return token;
    },
    value: (token) => lookup(values, token),
    done: () => {
      const unused = [...Object.keys(names), ...Object.keys(values)].filter((t) => !used.has(t));
      if (unused.length) throw invalid(`unused in expressions: ${unused.join(', ')}`);
    },
  };
}

function checkKey(table, key) {
  const attrs = KEYS[table];
  const ok = Object.keys(key || {}).length === attrs.length
    && attrs.every((k) => (typeof key[k] === 'string' && key[k]) || typeof key[k] === 'number');
  if (!ok) throw invalid('The provided key element does not match the schema');
}

function checkCondition(expression, scope, item) {
  if (expression === undefined) return;
  const m = /^(attribute_exists|attribute_not_exists)\(\s*(#?\w+)\s*\)$/.exec(expression.trim());
  if (!m) throw unsupported(`ConditionExpression ${expression}`);
  const exists = !!item && Object.hasOwn(item, scope.name(m[2]));
  if (exists !== (m[1] === 'attribute_exists')) {
    throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
  }
}

// `SET a = :a, #b = :b REMOVE c, #d`, either part optional.
function applyUpdate(expression, scope, item, keyAttrs) {
  const m = /^(?:SET\s+(.+?))?(?:(?:^|\s+)REMOVE\s+(.+))?$/.exec((expression || '').trim());
  if (!m || (!m[1] && !m[2])) throw unsupported(`UpdateExpression ${expression}`);
  const parts = (list) => (list ? list.split(',').map((s) => s.trim()) : []);
  const attr = (token) => {
    const name = scope.name(token);
    if (keyAttrs.includes(name)) throw invalid(`Cannot update attribute ${name}: it is part of the key`);
    return name;
  };
  const next = { ...item };
  for (const part of parts(m[1])) {
    const set = /^(#?\w+)\s*=\s*(:\w+)$/.exec(part);
    if (!set) throw unsupported(`SET ${part}`);
    next[attr(set[1])] = scope.value(set[2]);
  }
  for (const part of parts(m[2])) {
    if (!/^#?\w+$/.test(part)) throw unsupported(`REMOVE ${part}`);
    delete next[attr(part)];
  }
  return next;
}

// One page. A full page always has a LastEvaluatedKey, even when nothing is
// left after it, as in DynamoDB.
function page(table, items, input, pageSize, keyAttrs) {
  const size = Math.min(input.Limit ?? Infinity, pageSize);
  let from = 0;
  if (input.ExclusiveStartKey) {
    from = items.findIndex((i) => keyOf(table, i) === keyOf(table, input.ExclusiveStartKey)) + 1;
    if (!from) throw unsupported('ExclusiveStartKey of an item that is gone');
  }
  const Items = items.slice(from, from + size);
  const out = { Items, Count: Items.length };
  if (Items.length === size) {
    const last = Items[Items.length - 1];
    out.LastEvaluatedKey = Object.fromEntries(keyAttrs.map((k) => [k, last[k]]));
  }
  return out;
}

const DDB = {
  GetCommand(input, { db }) {
    only('Get', input, ['TableName', 'Key', 'ConsistentRead']);
    checkKey(input.TableName, input.Key);
    const item = db.get(input.TableName, input.Key);
    return item ? { Item: item } : {};
  },

  PutCommand(input, { db }) {
    only('Put', input, ['TableName', 'Item', 'ConditionExpression', 'ExpressionAttributeNames']);
    const { TableName: table, Item } = input;
    checkKey(table, Object.fromEntries(KEYS[table].map((k) => [k, Item[k]])));
    const scope = expressionScope(input);
    checkCondition(input.ConditionExpression, scope, db.get(table, Item));
    scope.done();
    db.put(table, Item);
    return {};
  },

  DeleteCommand(input, { db }) {
    only('Delete', input, ['TableName', 'Key', 'ConditionExpression', 'ExpressionAttributeNames', 'ReturnValues']);
    const { TableName: table, Key, ReturnValues = 'NONE' } = input;
    if (!['NONE', 'ALL_OLD'].includes(ReturnValues)) throw unsupported(`Delete ReturnValues ${ReturnValues}`);
    checkKey(table, Key);
    const old = db.get(table, Key);
    const scope = expressionScope(input);
    checkCondition(input.ConditionExpression, scope, old);
    scope.done();
    db.delete(table, Key);
    return ReturnValues === 'ALL_OLD' && old ? { Attributes: old } : {};
  },

  // Like DynamoDB, creates the item when there is none.
  UpdateCommand(input, { db }) {
    only('Update', input, ['TableName', 'Key', 'UpdateExpression', 'ConditionExpression',
      'ExpressionAttributeNames', 'ExpressionAttributeValues']);
    const { TableName: table, Key } = input;
    checkKey(table, Key);
    const old = db.get(table, Key);
    const scope = expressionScope(input);
    const next = applyUpdate(input.UpdateExpression, scope, old || Key, KEYS[table]);
    checkCondition(input.ConditionExpression, scope, old);
    scope.done();
    db.put(table, next);
    return {};
  },

  ScanCommand(input, { db, ddbPageSize }) {
    only('Scan', input, ['TableName', 'ConsistentRead', 'ExclusiveStartKey', 'Limit']);
    const { TableName: table } = input;
    return page(table, db.items(table), input, ddbPageSize, KEYS[table]);
  },

  QueryCommand(input, { db, ddbPageSize }) {
    only('Query', input, ['TableName', 'IndexName', 'KeyConditionExpression', 'ExpressionAttributeNames',
      'ExpressionAttributeValues', 'ConsistentRead', 'ScanIndexForward', 'ExclusiveStartKey', 'Limit']);
    const { TableName: table, IndexName: index } = input;
    const [tableHash, range] = KEYS[table];
    const hash = index ? INDEXES[table]?.[index] : tableHash;
    if (!hash) throw invalid(`The table does not have the specified index: ${index}`);
    if (index && input.ConsistentRead) throw invalid('Consistent reads are not supported on global secondary indexes');

    const m = /^(#?\w+)\s*=\s*(:\w+)$/.exec((input.KeyConditionExpression || '').trim());
    if (!m) throw unsupported(`KeyConditionExpression ${input.KeyConditionExpression}`);
    const scope = expressionScope(input);
    if (scope.name(m[1]) !== hash) throw invalid(`Query condition missed key schema element: ${hash}`);
    const wanted = scope.value(m[2]);
    scope.done();

    const items = db.items(table).filter((i) => i[hash] === wanted);
    if (range) items.sort((a, b) => a[range] - b[range]);
    if (input.ScanIndexForward === false) items.reverse();
    return page(table, items, input, ddbPageSize, index ? [hash, ...KEYS[table]] : KEYS[table]);
  },
};

function sendDdb(command, input, world) {
  if (!KEYS[input.TableName]) throw unsupported(`unknown table ${input.TableName}`);
  if (world.failedTables.has(input.TableName)) {
    throw awsError('InternalServerError', `${input.TableName} is failing`);
  }
  return command(input, world);
}

// ── Cognito ───────────────────────────────────────────────────────────────────
const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// `username` is what the person signs in with; it is the email unless given.
// The ID token carries `email` and `email_verified`: pass undefined to leave one
// out, or `idToken` to replace the whole token.
let subs = 0;
const cognitoUser = (user) => ({
  sub: `sub-${++subs}`,
  username: user.email,
  email_verified: true,
  status: 'CONFIRMED',
  created: new Date(0),
  ...user,
});

const idTokenFor = (user) => (Object.hasOwn(user, 'idToken') ? user.idToken : [
  base64url({ alg: 'RS256' }),
  base64url({
    sub: user.sub, 'cognito:username': user.sub, token_use: 'id',
    email: user.email, email_verified: user.email_verified,
  }),
  'unsigned',
].join('.'));

const attributes = (user) => [
  { Name: 'sub', Value: user.sub },
  { Name: 'email', Value: user.email },
  { Name: 'email_verified', Value: String(user.email_verified === true) },
];

function existingUser(world, username) {
  const user = world.cognitoUsers.find((u) => u.username === username);
  if (!user) throw awsError('UserNotFoundException', 'User does not exist.');
  return user;
}

const COGNITO = {
  // The app client hides whether an account exists, here and in the two
  // forgot-password calls.
  InitiateAuthCommand(input, world) {
    only('InitiateAuth', input, ['AuthFlow', 'AuthParameters', 'ClientId']);
    const { AuthFlow: flow, AuthParameters: params } = input;
    const refused = () => awsError('NotAuthorizedException', 'Not authorized');
    if (flow === 'USER_PASSWORD_AUTH') {
      const user = world.cognitoUsers.find((u) => u.username === params.USERNAME);
      if (!user || !user.password || user.password !== params.PASSWORD) throw refused();
      if (user.status === 'FORCE_CHANGE_PASSWORD') return { ChallengeName: 'NEW_PASSWORD_REQUIRED' };
      return { AuthenticationResult: { IdToken: idTokenFor(user), RefreshToken: `refresh-${user.sub}` } };
    }
    if (flow === 'REFRESH_TOKEN_AUTH') {
      const user = world.cognitoUsers.find((u) => `refresh-${u.sub}` === params.REFRESH_TOKEN);
      if (!user) throw refused();
      return { AuthenticationResult: { IdToken: idTokenFor(user) } };
    }
    throw unsupported(`AuthFlow ${flow}`);
  },

  ForgotPasswordCommand(input, world) {
    only('ForgotPassword', input, ['ClientId', 'Username']);
    const user = world.cognitoUsers.find((u) => u.username === input.Username);
    if (user && user.email_verified !== true) {
      throw awsError('InvalidParameterException', 'There is no verified email');
    }
    if (user) user.resetCode = RESET_CODE;
    return { CodeDeliveryDetails: { DeliveryMedium: 'EMAIL', AttributeName: 'email' } };
  },

  ConfirmForgotPasswordCommand(input, world) {
    only('ConfirmForgotPassword', input, ['ClientId', 'Username', 'ConfirmationCode', 'Password']);
    const user = world.cognitoUsers.find((u) => u.username === input.Username);
    if (!user?.resetCode || user.resetCode !== input.ConfirmationCode) throw awsError('CodeMismatchException');
    delete user.resetCode;
    Object.assign(user, { password: input.Password, status: 'CONFIRMED' });
    return {};
  },

  AdminCreateUserCommand(input, world) {
    only('AdminCreateUser', input, ['UserPoolId', 'Username', 'TemporaryPassword', 'MessageAction', 'UserAttributes']);
    if (world.cognitoUsers.some((u) => u.username === input.Username)) throw awsError('UsernameExistsException');
    const attr = (name) => input.UserAttributes?.find((a) => a.Name === name)?.Value;
    world.cognitoUsers.push(cognitoUser({
      username: input.Username,
      email: attr('email'),
      email_verified: attr('email_verified') === 'true',
      password: input.TemporaryPassword,
      status: 'FORCE_CHANGE_PASSWORD',
    }));
    return {};
  },

  AdminSetUserPasswordCommand(input, world) {
    only('AdminSetUserPassword', input, ['UserPoolId', 'Username', 'Password', 'Permanent']);
    Object.assign(existingUser(world, input.Username), {
      password: input.Password,
      status: input.Permanent ? 'CONFIRMED' : 'FORCE_CHANGE_PASSWORD',
    });
    return {};
  },

  AdminDeleteUserCommand(input, world) {
    only('AdminDeleteUser', input, ['UserPoolId', 'Username']);
    world.cognitoUsers.splice(world.cognitoUsers.indexOf(existingUser(world, input.Username)), 1);
    return {};
  },

  AdminGetUserCommand(input, world) {
    only('AdminGetUser', input, ['UserPoolId', 'Username']);
    const user = existingUser(world, input.Username);
    return {
      Username: user.sub, UserAttributes: attributes(user), UserStatus: user.status,
      UserCreateDate: user.created, Enabled: true,
    };
  },

  ListUsersCommand(input, world) {
    only('ListUsers', input, ['UserPoolId', 'Limit', 'AttributesToGet', 'PaginationToken']);
    const { Limit = 60, AttributesToGet: wanted, PaginationToken: token } = input;
    if (Limit > 60) throw awsError('InvalidParameterException', 'Limit must be at most 60');
    const from = token ? Number(token.replace('page-', '')) : 0;
    const next = from + Limit;
    return {
      Users: world.cognitoUsers.slice(from, next).map((user) => ({
        Username: user.sub,
        Attributes: attributes(user).filter((a) => !wanted || wanted.includes(a.Name)),
        UserStatus: user.status,
        UserCreateDate: user.created,
      })),
      ...(next < world.cognitoUsers.length ? { PaginationToken: `page-${next}` } : {}),
    };
  },
};

// ── IoT shadows ───────────────────────────────────────────────────────────────
const THING_PREFIX = 'gobi-apu-';
const payloadOf = (doc) => ({ payload: Buffer.from(JSON.stringify(doc)) });

// Objects merge and null removes a key, as in a device shadow.
function mergeState(into, from) {
  for (const [key, value] of Object.entries(from)) {
    if (value === null) delete into[key];
    else if (typeof value === 'object' && !Array.isArray(value)) into[key] = mergeState({ ...into[key] }, value);
    else into[key] = value;
  }
  return into;
}

const IOT = {
  GetThingShadowCommand({ thingName }, { shadows }) {
    const doc = shadows.get(thingName);
    if (!doc) throw awsError('ResourceNotFoundException', `No shadow exists with name: '${thingName}'`);
    return payloadOf(doc);
  },
  UpdateThingShadowCommand({ thingName, payload }, { shadows }) {
    const change = JSON.parse(Buffer.from(payload).toString('utf8'));
    const old = shadows.get(thingName);
    const doc = { ...old, state: mergeState({ ...old?.state }, change.state), version: (old?.version || 0) + 1 };
    shadows.set(thingName, doc);
    return payloadOf({ ...change, version: doc.version });
  },
};

const SECRETS_MANAGER = {
  GetSecretValueCommand({ SecretId }) {
    if (!Object.hasOwn(SECRETS, SecretId)) throw unsupported(`unknown secret ${SecretId}`);
    return { SecretString: SECRETS[SecretId] };
  },
};

// ── Install on the prototypes ─────────────────────────────────────────────────
// Every AWS client inherits send() from one base class. That one refuses, so a
// client with no fake below can't reach the network.
Object.getPrototypeOf(DynamoDBDocumentClient.prototype).send = async function send(command) {
  throw unsupported(`no fake for ${this.constructor.name} ${command.constructor.name}`);
};

function fake(Client, commands, callsKey, handle = (command, input, world) => command(input, world)) {
  Client.prototype.send = async function send(command) {
    const name = command.constructor.name;
    const world = currentWorld(name);
    if (callsKey) world.calls[callsKey].push({ command: name, input: command.input });
    if (!Object.hasOwn(commands, name)) throw unsupported(`no fake for ${Client.name} ${name}`);
    return handle(commands[name], command.input, world);
  };
}
fake(DynamoDBDocumentClient, DDB, 'ddb', sendDdb);
fake(CognitoIdentityProviderClient, COGNITO, 'cognito');
fake(IoTDataPlaneClient, IOT, 'iot');
fake(SecretsManagerClient, SECRETS_MANAGER);

InfluxDB.prototype.getQueryApi = () => ({
  collectRows: async (query) => {
    const world = currentWorld('InfluxDB query');
    world.calls.influx.push(String(query));
    return world.influxRows(String(query)) ?? [];
  },
});
InfluxDB.prototype.getWriteApi = () => { throw unsupported('no fake for InfluxDB writes'); };

// ── The API ───────────────────────────────────────────────────────────────────
// An API Gateway HTTP API (payload v2) event. pathParameters are decoded.
function makeEvent(routeKey, { token, path = {}, query, body }) {
  const m = /^([A-Z]+) (\/\S*)$/.exec(routeKey);
  if (!m) throw new Error(`harness: bad route key ${routeKey}`);
  const [, method, template] = m;
  const unused = new Set(Object.keys(path));
  const rawPath = template.replace(/\{(\w+)\}/g, (_, name) => {
    if (!unused.delete(name)) throw new Error(`harness: ${routeKey} needs path.${name}`);
    return encodeURIComponent(path[name]);
  });
  if (unused.size) throw new Error(`harness: ${routeKey} has no {${[...unused].join('}, {')}}`);

  const event = {
    version: '2.0',
    routeKey,
    rawPath,
    rawQueryString: new URLSearchParams(query).toString(),
    headers: { 'content-type': 'application/json' },
    requestContext: { routeKey, http: { method, path: rawPath } },
    isBase64Encoded: false,
  };
  if (token) event.headers.authorization = `Bearer ${token}`;
  if (Object.keys(path).length) event.pathParameters = { ...path };
  if (query) event.queryStringParameters = Object.fromEntries(new URLSearchParams(query));
  if (body !== undefined) event.body = typeof body === 'string' ? body : JSON.stringify(body);
  return event;
}

// A copy of api.js of its own: it keeps its clients and secrets for its lifetime.
function loadHandler() {
  const file = require.resolve('./api');
  delete require.cache[file];
  return require(file).handler;
}

function makeWorld({
  users = [], units = [], fleets = [], cognitoUsers = [],
  influxRows = () => [], shadows = {}, ddbPageSize = Infinity,
} = {}) {
  return {
    db: makeTables({ [TABLES.users]: users, [TABLES.units]: units, [TABLES.fleets]: fleets }),
    ddbPageSize,
    failedTables: new Set(),
    cognitoUsers: cognitoUsers.map(cognitoUser),
    influxRows,
    shadows: new Map(Object.entries(shadows).map(([unit, doc]) => [THING_PREFIX + unit, structuredClone(doc)])),
    calls: { influx: [], iot: [], ddb: [], cognito: [] },
  };
}

function makeApi(options = {}) {
  const world = makeWorld(options);
  const handler = loadHandler();

  // One token per email, holding the role the person had when makeApi() ran:
  // changing the stored record later leaves it as it was, like a real session.
  const firstRoles = new Map((options.users || []).map((u) => [u.email, u.role]));
  const tokens = new Map();
  const tokenFor = (email) => {
    if (!tokens.has(email)) {
      const claims = { email, sub: email, role: firstRoles.get(email) || 'eu' };
      tokens.set(email, jwt.sign(claims, JWT_SECRET, { expiresIn: '1h' }));
    }
    return tokens.get(email);
  };

  // Runs the handler on any event and returns its reply untouched.
  async function invoke(event) {
    const store = { world, misuse: null };
    const reply = await run.run(store, () => handler(event));
    if (store.misuse) throw store.misuse;
    return reply;
  }

  // `as` signs in as that email; `token` sends any token, such as one from a
  // login. With neither there is no Authorization header.
  async function call(routeKey, { as, token = as && tokenFor(as), path, query, body } = {}) {
    const reply = await invoke(makeEvent(routeKey, { token, path, query, body }));
    return { status: reply.statusCode, body: JSON.parse(reply.body), raw: reply.body };
  }

  // `db` reads and writes the stored items directly: get(table, key),
  // put(table, item), delete(table, key), items(table).
  return {
    call, invoke, calls: world.calls, db: world.db,
    failDdb: (table) => {
      if (!KEYS[table]) throw new Error(`harness: unknown table ${table}`);
      world.failedTables.add(table);
    },
  };
}

module.exports = { makeApi, TABLES, JWT_SECRET, RESET_CODE };

// ── Self-checks ───────────────────────────────────────────────────────────────
async function selfCheck() {
  const assert = require('node:assert');
  const { S3Client, ListObjectsV2Command } = require('@aws-sdk/client-s3');
  const { GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');

  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`  [PASS] ${name}`); }
    catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
  };
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
  const sendIn = (world, command, client = ddb) => run.run({ world, misuse: null }, () => client.send(command));
  const A1 = { unit: 'A1', fleet_id: 'A' };
  const TableName = TABLES.units;
  const setFleet = (extra) => new UpdateCommand({
    TableName, Key: { unit: 'A1' }, UpdateExpression: 'SET fleet_id = :f, #n = :n REMOVE old',
    ExpressionAttributeNames: { '#n': 'name' }, ExpressionAttributeValues: { ':f': 'B', ':n': 'x' }, ...extra,
  });

  await check('a client with no fake, or a call outside call(), is refused', async () => {
    const s3 = new S3Client({ region: 'us-east-1' });
    await assert.rejects(sendIn(makeWorld(), new ListObjectsV2Command({ Bucket: 'b' }), s3), /no fake for S3Client/);
    await assert.rejects(ddb.send(new ScanCommand({ TableName })), /outside call\(\)/);
  });

  await check('call() rejects on something unsupported even though api.js answers 500', async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      const api = makeApi({ users: [{ email: 'a@x.com', role: 'admin' }] });
      await assert.rejects(api.call('GET /fleet/releases', { as: 'a@x.com' }), /no fake for S3Client/);
    } finally { console.error = quiet; }
  });

  await check('unsupported or invalid DynamoDB requests are refused', async () => {
    const world = makeWorld({ units: [A1] });
    for (const [command, problem] of [
      [new GetCommand({ TableName: 'nope', Key: { unit: 'A1' } }), /unknown table/],
      [new GetCommand({ TableName, Key: { unit: 'A1' }, ProjectionExpression: 'unit' }), /does not support/],
      [new GetCommand({ TableName, Key: { unit: '' } }), /key element/],
      [new PutCommand({ TableName, Item: { ...A1, note: undefined } }), /undefined/],
      [new PutCommand({ TableName, Item: A1, ConditionExpression: 'fleet_id = :f' }), /ConditionExpression/],
      [setFleet({ UpdateExpression: 'SET fleet_id = if_not_exists(fleet_id, :f)' }), /harness: SET/],
      [setFleet({ UpdateExpression: 'ADD hits :f' }), /UpdateExpression/],
      [setFleet({ UpdateExpression: 'SET fleet_id = :f' }), /unused/],
      [setFleet({ UpdateExpression: 'SET name = :n, fleet_id = :f' }), /reserved/],
      [new ScanCommand({ TableName, FilterExpression: 'x' }), /does not support/],
    ]) await assert.rejects(sendIn(world, command), problem);
    assert.deepStrictEqual(world.db.items(TableName), [A1]);
  });

  await check('update sets and removes, and honours its condition', async () => {
    const world = makeWorld({ units: [{ ...A1, old: 1 }] });
    await sendIn(world, setFleet({ ConditionExpression: 'attribute_exists(#n)' }))
      .then(() => assert.fail('should not match'), (e) => assert.equal(e.name, 'ConditionalCheckFailedException'));
    await sendIn(world, setFleet());
    assert.deepStrictEqual(world.db.items(TableName), [{ unit: 'A1', fleet_id: 'B', name: 'x' }]);
  });

  await check('scan and index query return every page', async () => {
    const units = ['A1', 'A2', 'A3', 'A4'].map((unit) => ({ unit, fleet_id: 'A' }));
    const world = makeWorld({ units: [...units, { unit: 'B1', fleet_id: 'B' }, { unit: 'U1' }], ddbPageSize: 2 });
    const readAll = async (make) => {
      const names = [];
      let ExclusiveStartKey;
      do {
        const res = await sendIn(world, make(ExclusiveStartKey));
        assert.ok(res.Items.length <= 2);
        names.push(...res.Items.map((i) => i.unit));
        ExclusiveStartKey = res.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return names;
    };
    assert.deepStrictEqual(await readAll((ExclusiveStartKey) => new QueryCommand({
      TableName, IndexName: 'fleet_id-index', KeyConditionExpression: 'fleet_id = :f',
      ExpressionAttributeValues: { ':f': 'A' }, ExclusiveStartKey,
    })), ['A1', 'A2', 'A3', 'A4']);
    assert.deepStrictEqual(await readAll((ExclusiveStartKey) => new ScanCommand({ TableName, ExclusiveStartKey })),
      ['A1', 'A2', 'A3', 'A4', 'B1', 'U1']);
  });

  await check('two APIs side by side share nothing', async () => {
    const email = 'a@x.com';
    const one = makeApi({ users: [{ email, role: 'eu', email_alerts: true }], influxRows: () => [{ _value: 'A1' }] });
    const two = makeApi({ users: [{ email, role: 'eu' }] });
    two.failDdb(TABLES.maintenance);
    const alerts = (api) => api.call('GET /fleet/me/alerts', { as: email });
    const [a, b] = await Promise.all([alerts(one), alerts(two)]);
    assert.deepStrictEqual([a.body.email_alerts, b.body.email_alerts], [true, false]);
    const units = await one.call('GET /fleet/units', { as: email });
    assert.ok(units.body.units.some((u) => u.unit === 'A1'));
    assert.deepStrictEqual([one.calls.influx.length, two.calls.influx.length], [1, 0]);
    const history = (api) => api.call('GET /fleet/units/{unit}/maintenance', { as: email, path: { unit: 'A1' } });
    assert.equal((await history(one)).status, 200);
  });

  await check('events look like API Gateway v2', async () => {
    const event = makeEvent('PATCH /fleet/users/{email}', {
      token: 't', path: { email: 'a+b@x.com' }, query: { n: 1 }, body: '{bad',
    });
    assert.equal(event.routeKey, 'PATCH /fleet/users/{email}');
    assert.deepStrictEqual(event.requestContext.http, { method: 'PATCH', path: '/fleet/users/a%2Bb%40x.com' });
    assert.deepStrictEqual(event.pathParameters, { email: 'a+b@x.com' });
    assert.deepStrictEqual(event.queryStringParameters, { n: '1' });
    assert.equal(event.headers.authorization, 'Bearer t');
    assert.equal(event.body, '{bad');
    assert.throws(() => makeEvent('GET /fleet/units/{unit}/latest', {}), /needs path\.unit/);
  });

  if (failed) { console.error(`harness.test.js: ${failed} failed`); process.exit(1); }
  console.log('harness.test.js: all checks passed');
}
if (require.main === module) selfCheck();
