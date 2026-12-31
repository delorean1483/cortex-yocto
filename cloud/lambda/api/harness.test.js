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
//     s3Keys: ['releases/1.2.84/cortex.raucb'],        // objects in the OTA bucket
//     ddbPageSize: 2,                                  // default: one page
//     demoUnits: true,                                 // default: off
//   });
//   const { status, body, raw } = await api.call('GET /fleet/units/{unit}/latest', {
//     as: 'a@x.com', path: { unit: 'TRUCK-001' }, query: { start: '-1h' }, body: {} });
//
// Failures: an influxRows that throws is an InfluxDB outage. failDdb and
// failCognito return a function that undoes them, so a test can retry:
//   api.failDdb(TABLES.users);                 // every command on the table
//   api.failDdb(TABLES.users, 'PutCommand');   // only this one
//   const undo = api.failCognito('AdminDeleteUserCommand', 'InternalErrorException');
//
// Anything the fakes don't support, or an assertion that fails in influxRows,
// makes call() reject even when api.js catches the error, so a test can't pass on
// a reply that only came from the harness.
const { AsyncLocalStorage } = require('node:async_hooks');
const { isDeepStrictEqual } = require('node:util');
const v8 = require('node:v8');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const { CognitoIdentityProviderClient } = require('@aws-sdk/client-cognito-identity-provider');
const { IoTDataPlaneClient } = require('@aws-sdk/client-iot-data-plane');
const { S3Client } = require('@aws-sdk/client-s3');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const { InfluxDB } = require('@influxdata/influxdb-client');
const jwt = require('jsonwebtoken');
const demo = require('./demo');

const TABLES = {
  users:       'ecofleet-prod-users',
  units:       'ecofleet-prod-units',
  fleets:      'ecofleet-prod-fleets',
  locations:   'ecofleet-prod-unit-locations',
  maintenance: 'ecofleet-prod-maintenance',
};
const JWT_SECRET = 'test-jwt-secret';
const RESET_CODE = '123456';
const OTA_BUCKET = 'test-ota-bucket';
const SECRETS = { 'test-jwt-arn': JWT_SECRET, 'test-influx-arn': 'test-influx-token' };

// Pinned here, so the shell's own values can't change a result.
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
  OTA_BUCKET,
  DEMO_UNITS: 'off',
});

// ── Shared by the fakes ───────────────────────────────────────────────────────
// One store per handler run: { world, misuse }. It tells the shared prototypes
// which makeApi() a call belongs to.
const run = new AsyncLocalStorage();

// v8 rather than structuredClone, which turns a Buffer into a Uint8Array.
const snapshot = (value) => v8.deserialize(v8.serialize(value));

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

const KEY_BYTES = 2048;
function checkKeySize(value) {
  if (typeof value === 'string' && Buffer.byteLength(value) > KEY_BYTES) {
    throw invalid(`Size of hashkey has exceeded the maximum size limit of ${KEY_BYTES} bytes`);
  }
}

function checkKey(table, key) {
  const attrs = KEYS[table];
  const ok = Object.keys(key || {}).length === attrs.length
    && attrs.every((k) => (typeof key[k] === 'string' && key[k]) || typeof key[k] === 'number');
  if (!ok) throw invalid('The provided key element does not match the schema');
  checkKeySize(key[attrs[0]]);
}

// attribute_exists(a), attribute_not_exists(a) and `a = :v`, joined by AND.
function checkCondition(expression, scope, item) {
  if (expression === undefined) return;
  const has = (name) => !!item && Object.hasOwn(item, name);
  const results = expression.trim().split(' AND ').map((term) => {
    const existence = /^(attribute_exists|attribute_not_exists)\(\s*(#?\w+)\s*\)$/.exec(term);
    if (existence) return has(scope.name(existence[2])) === (existence[1] === 'attribute_exists');
    const equal = /^(#?\w+)\s*=\s*(:\w+)$/.exec(term);
    if (!equal) throw unsupported(`ConditionExpression ${expression}`);
    const [name, value] = [scope.name(equal[1]), scope.value(equal[2])];
    return has(name) && isDeepStrictEqual(item[name], value);
  });
  if (results.includes(false)) {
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
    only('Put', input, ['TableName', 'Item', 'ConditionExpression', 'ExpressionAttributeNames', 'ReturnValues']);
    const { TableName: table, Item, ReturnValues = 'NONE' } = input;
    if (!['NONE', 'ALL_OLD'].includes(ReturnValues)) throw unsupported(`Put ReturnValues ${ReturnValues}`);
    checkKey(table, Object.fromEntries(KEYS[table].map((k) => [k, Item[k]])));
    const old = db.get(table, Item);
    const scope = expressionScope(input);
    checkCondition(input.ConditionExpression, scope, old);
    scope.done();
    db.put(table, Item);
    return ReturnValues === 'ALL_OLD' && old ? { Attributes: old } : {};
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
    checkKeySize(wanted);
    scope.done();

    const items = db.items(table).filter((i) => i[hash] === wanted);
    if (range) items.sort((a, b) => a[range] - b[range]);
    if (input.ScanIndexForward === false) items.reverse();
    return page(table, items, input, ddbPageSize, index ? [hash, ...KEYS[table]] : KEYS[table]);
  },
};

function ddbFailure(name, input, world) {
  const { TableName: table } = input;
  if (!KEYS[table]) throw unsupported(`unknown table ${table}`);
  const failing = world.ddbFailures.some((f) => f.table === table && (!f.command || f.command === name));
  return failing ? awsError('InternalServerError', `${name} on ${table} is failing`) : null;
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

function cognitoFailure(name, input, world) {
  const failure = world.cognitoFailures.find((f) => f.command === name);
  return failure ? awsError(failure.errorName, `${name} is failing`) : null;
}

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
  GetThingShadowCommand(input, { shadows }) {
    only('GetThingShadow', input, ['thingName']);
    const { thingName } = input;
    const doc = shadows.get(thingName);
    if (!doc) throw awsError('ResourceNotFoundException', `No shadow exists with name: '${thingName}'`);
    return payloadOf(doc);
  },
  UpdateThingShadowCommand(input, { shadows }) {
    only('UpdateThingShadow', input, ['thingName', 'payload']);
    const { thingName, payload } = input;
    const change = JSON.parse(Buffer.from(payload).toString('utf8'));
    const old = shadows.get(thingName);
    const doc = { ...old, state: mergeState({ ...old?.state }, change.state), version: (old?.version || 0) + 1 };
    shadows.set(thingName, doc);
    return payloadOf({ ...change, version: doc.version });
  },
};

// ── S3 ────────────────────────────────────────────────────────────────────────
const S3 = {
  // One page. Keys that share a prefix up to the delimiter become CommonPrefixes.
  ListObjectsV2Command(input, { s3Keys }) {
    only('ListObjectsV2', input, ['Bucket', 'Prefix', 'Delimiter']);
    const { Bucket, Prefix = '', Delimiter } = input;
    if (Bucket !== OTA_BUCKET) throw unsupported(`unknown bucket ${Bucket}`);
    const keys = [];
    const prefixes = new Set();
    for (const key of s3Keys.filter((k) => k.startsWith(Prefix)).sort()) {
      const end = Delimiter ? key.indexOf(Delimiter, Prefix.length) : -1;
      if (end < 0) keys.push(key);
      else prefixes.add(key.slice(0, end + Delimiter.length));
    }
    const KeyCount = keys.length + prefixes.size;
    if (KeyCount > 1000) throw unsupported('ListObjectsV2 with more than one page');
    return {
      KeyCount,
      IsTruncated: false,
      ...(keys.length ? { Contents: keys.map((Key) => ({ Key })) } : {}),
      ...(prefixes.size ? { CommonPrefixes: [...prefixes].map((p) => ({ Prefix: p })) } : {}),
    };
  },
};

// ── Secrets Manager ───────────────────────────────────────────────────────────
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

// `failure` returns the error for a failure the test injected, or null.
function fake(Client, commands, callsKey, failure = () => null) {
  Client.prototype.send = async function send(command) {
    const name = command.constructor.name;
    const world = currentWorld(name);
    if (callsKey) world.calls[callsKey].push({ command: name, input: snapshot(command.input) });
    if (!Object.hasOwn(commands, name)) throw unsupported(`no fake for ${Client.name} ${name}`);
    const injected = failure(name, command.input, world);
    if (injected) throw injected;
    return commands[name](command.input, world);
  };
}
fake(DynamoDBDocumentClient, DDB, 'ddb', ddbFailure);
fake(CognitoIdentityProviderClient, COGNITO, 'cognito', cognitoFailure);
fake(IoTDataPlaneClient, IOT, 'iot');
fake(S3Client, S3);
fake(SecretsManagerClient, SECRETS_MANAGER);

async function collectRows(query, ...rest) {
  const world = currentWorld('InfluxDB query');
  if (rest.length) throw unsupported('InfluxDB collectRows with a row mapper');
  world.calls.influx.push(String(query));
  try {
    return (await world.influxRows(String(query))) ?? [];
  } catch (e) {
    if (e?.code === 'ERR_ASSERTION') run.getStore().misuse ??= e;
    throw e;
  }
}
InfluxDB.prototype.getQueryApi = () => new Proxy({ collectRows }, {
  get: (api, method) => api[method] ?? (() => { throw unsupported(`no fake for InfluxDB ${String(method)}`); }),
});
InfluxDB.prototype.getWriteApi = () => { throw unsupported('no fake for InfluxDB writes'); };

// demo.js reads DEMO_UNITS on every call. The calls are synchronous, so each one
// can have its own instance's setting even while handlers overlap.
for (const name of ['demoEnabled', 'listDemoUnits']) {
  const original = demo[name];
  demo[name] = () => {
    process.env.DEMO_UNITS = run.getStore()?.world.demoUnits ? 'on' : 'off';
    try { return original(); } finally { process.env.DEMO_UNITS = 'off'; }
  };
}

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
  influxRows = () => [], shadows = {}, s3Keys = [], ddbPageSize = Infinity, demoUnits = false,
} = {}) {
  return {
    db: makeTables({ [TABLES.users]: users, [TABLES.units]: units, [TABLES.fleets]: fleets }),
    ddbPageSize,
    demoUnits,
    ddbFailures: [],
    cognitoFailures: [],
    cognitoUsers: cognitoUsers.map(cognitoUser),
    influxRows,
    s3Keys,
    shadows: new Map(Object.entries(shadows).map(([unit, doc]) => [THING_PREFIX + unit, structuredClone(doc)])),
    calls: { influx: [], iot: [], ddb: [], cognito: [] },
  };
}

// Adds a failure and returns the function that removes it again.
function inject(failures, failure) {
  failures.push(failure);
  return () => {
    const at = failures.indexOf(failure);
    if (at >= 0) failures.splice(at, 1);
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
    failDdb: (table, command) => {
      if (!KEYS[table]) throw new Error(`harness: unknown table ${table}`);
      if (command && !Object.hasOwn(DDB, command)) throw new Error(`harness: unknown command ${command}`);
      return inject(world.ddbFailures, { table, command });
    },
    failCognito: (command, errorName) => {
      if (!Object.hasOwn(COGNITO, command)) throw new Error(`harness: unknown command ${command}`);
      if (!errorName) throw new Error('harness: failCognito needs an error name');
      return inject(world.cognitoFailures, { command, errorName });
    },
  };
}

module.exports = { makeApi, TABLES, JWT_SECRET, RESET_CODE };

// ── Self-checks ───────────────────────────────────────────────────────────────
async function selfCheck() {
  const assert = require('node:assert');
  const { ListObjectsV2Command, HeadObjectCommand } = require('@aws-sdk/client-s3');
  const { GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
  const { DynamoDBClient, ListTablesCommand } = require('@aws-sdk/client-dynamodb');
  const { GetThingShadowCommand, UpdateThingShadowCommand } = require('@aws-sdk/client-iot-data-plane');

  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`  [PASS] ${name}`); }
    catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
  };
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
  const sendIn = (world, command, client = ddb) => run.run({ world, misuse: null }, () => client.send(command));
  // Runs fn as part of a handler run and returns the misuse it recorded.
  const misuseIn = async (world, fn) => {
    const store = { world, misuse: null };
    await run.run(store, async () => { try { await fn(); } catch { /* as api.js might */ } });
    return store.misuse;
  };
  // Runs fn without the line api.js logs for a 500.
  const muted = async (fn) => {
    const { log, error } = console;
    console.log = console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, { log, error }); }
  };
  const admin = { email: 'a@x.com', role: 'admin' };
  const A1 = { unit: 'A1', fleet_id: 'A' };
  const TableName = TABLES.units;
  const setFleet = (extra) => new UpdateCommand({
    TableName, Key: { unit: 'A1' }, UpdateExpression: 'SET fleet_id = :f, #n = :n REMOVE old',
    ExpressionAttributeNames: { '#n': 'name' }, ExpressionAttributeValues: { ':f': 'B', ':n': 'x' }, ...extra,
  });

  await check('a client with no fake, or a call outside call(), is refused', async () => {
    const raw = new DynamoDBClient({ region: 'us-east-1' });
    await assert.rejects(sendIn(makeWorld(), new ListTablesCommand({}), raw), /no fake for DynamoDBClient/);
    await assert.rejects(ddb.send(new ScanCommand({ TableName })), /outside call\(\)/);
  });

  await check('call() rejects on something unsupported even though api.js answers 500', async () => {
    process.env.OTA_BUCKET = 'another-bucket';
    let api;
    try { api = makeApi({ users: [admin] }); } finally { process.env.OTA_BUCKET = OTA_BUCKET; }
    await muted(() => assert.rejects(api.call('GET /fleet/releases', { as: admin.email }), /unknown bucket another-bucket/));
  });

  await check('S3: lists keys and common prefixes, and refuses anything else', async () => {
    const world = makeWorld({ s3Keys: ['releases/1.2.9/b', 'releases/1.2.9/a', 'releases/1.2.10/a', 'releases/latest.json', 'x'] });
    const s3 = new S3Client({ region: 'us-east-1' });
    const list = (input) => sendIn(world, new ListObjectsV2Command({ Bucket: OTA_BUCKET, ...input }), s3);
    assert.deepStrictEqual(await list({ Prefix: 'releases/', Delimiter: '/' }), {
      KeyCount: 3,
      IsTruncated: false,
      Contents: [{ Key: 'releases/latest.json' }],
      CommonPrefixes: [{ Prefix: 'releases/1.2.10/' }, { Prefix: 'releases/1.2.9/' }],
    });
    assert.equal((await list({})).KeyCount, 5);
    assert.deepStrictEqual(await list({ Prefix: 'none/' }), { KeyCount: 0, IsTruncated: false });
    await assert.rejects(list({ MaxKeys: 1 }), /does not support MaxKeys/);
    await assert.rejects(sendIn(world, new HeadObjectCommand({ Bucket: OTA_BUCKET, Key: 'x' }), s3), /no fake for S3Client/);
  });

  await check('InfluxDB: anything but collectRows(query) is refused', async () => {
    const world = makeWorld();
    const queryApi = () => new InfluxDB({ url: 'http://127.0.0.1:1', token: 't' }).getQueryApi('o');
    for (const method of ['iterateRows', 'queryRows', 'queryRaw', 'collectLines']) {
      assert.match(String(await misuseIn(world, () => queryApi()[method]('q'))), new RegExp(`InfluxDB ${method}`));
    }
    assert.match(String(await misuseIn(world, () => queryApi().collectRows('q', () => {}))), /row mapper/);
    assert.equal(await misuseIn(world, () => queryApi().collectRows('q')), null);
  });

  await check('InfluxDB: a failed assertion in influxRows fails the test, any other error is an outage', async () => {
    const units = (influxRows) => muted(() =>
      makeApi({ users: [admin], influxRows }).call('GET /fleet/units', { as: admin.email }));
    await assert.rejects(units(() => assert.fail('wrong query')), /wrong query/);
    await assert.rejects(units(async () => assert.fail('wrong query')), /wrong query/);
    assert.equal((await units(() => { throw new Error('influx is down'); })).status, 500);
  });

  await check('IoT: a parameter the fake would ignore is refused', async () => {
    const world = makeWorld({ shadows: { A1: { state: {} } } });
    const iot = new IoTDataPlaneClient({ region: 'us-east-1' });
    const params = { thingName: 'gobi-apu-A1', payload: Buffer.from('{"state":{}}') };
    for (const [Command, input] of [
      [GetThingShadowCommand, { thingName: params.thingName }], [UpdateThingShadowCommand, params],
    ]) {
      assert.equal(await misuseIn(world, () => iot.send(new Command(input))), null);
      const named = await misuseIn(world, () => iot.send(new Command({ ...input, shadowName: 'net' })));
      assert.match(String(named), /does not support shadowName/);
    }
  });

  await check('calls keep what was sent, whatever happens to the input later', async () => {
    const world = makeWorld({ units: [A1] });
    const input = { TableName, Key: { unit: 'A1' } };
    await sendIn(world, new GetCommand(input));
    input.Key.unit = 'changed';
    assert.deepStrictEqual(world.calls.ddb, [{ command: 'GetCommand', input: { TableName, Key: { unit: 'A1' } } }]);
    const iot = new IoTDataPlaneClient({ region: 'us-east-1' });
    const payload = Buffer.from('{"state":{"desired":{"a":1}}}');
    await sendIn(world, new UpdateThingShadowCommand({ thingName: 'gobi-apu-A1', payload }), iot);
    payload.fill(0);
    assert.deepStrictEqual(JSON.parse(world.calls.iot[0].input.payload), { state: { desired: { a: 1 } } });
  });

  await check('failDdb fails a table, or one command on it, until undone', async () => {
    const api = makeApi({ users: [admin] });
    const read = () => muted(() => api.call('GET /fleet/me/alerts', { as: admin.email }));
    const write = () => muted(() => api.call('PUT /fleet/me/alerts', { as: admin.email, body: { email_alerts: true } }));
    const statuses = async () => [(await read()).status, (await write()).status];
    const undoWrite = api.failDdb(TABLES.users, 'UpdateCommand');
    assert.deepStrictEqual(await statuses(), [200, 500]);
    assert.deepStrictEqual(api.db.items(TABLES.users), [admin]);
    const undoTable = api.failDdb(TABLES.users);
    assert.deepStrictEqual(await statuses(), [500, 500]);
    undoTable();
    assert.deepStrictEqual(await statuses(), [200, 500]);
    undoWrite();
    assert.deepStrictEqual(await statuses(), [200, 200]);
    assert.throws(() => api.failDdb('nope'), /unknown table/);
    assert.throws(() => api.failDdb(TABLES.users, 'Update'), /unknown command/);
  });

  await check('failCognito fails one command with the given error until undone', async () => {
    const api = makeApi({ users: [admin], cognitoUsers: [{ email: 'b@x.com', password: 'p' }] });
    const remove = () => muted(() =>
      api.call('DELETE /fleet/users/{email}', { as: admin.email, path: { email: 'b@x.com' } }));
    const undo = api.failCognito('AdminDeleteUserCommand', 'TooManyRequestsException');
    assert.equal((await remove()).status, 500);
    assert.equal((await api.call('POST /auth/login', { body: { email: 'b@x.com', password: 'p' } })).status, 200);
    undo();
    assert.equal((await remove()).status, 200);
    api.failCognito('AdminDeleteUserCommand', 'UserNotFoundException');
    assert.equal((await remove()).status, 404);
    assert.throws(() => api.failCognito('AdminDeleteUser', 'X'), /unknown command/);
    assert.throws(() => api.failCognito('AdminDeleteUserCommand'), /error name/);
  });

  await check('a condition is checked term by term, and other forms are refused', async () => {
    const item = { email: 'b@x.com', role: 'eu', units: ['A1', 'A2'] };
    const holds = (expression, values = {}) => {
      const scope = expressionScope({ ExpressionAttributeNames: { '#r': 'role' }, ExpressionAttributeValues: values });
      try { checkCondition(expression, scope, item); return true; }
      catch (e) { if (e.name !== 'ConditionalCheckFailedException') throw e; return false; }
    };
    assert.equal(holds('attribute_exists(email) AND #r = :r', { ':r': 'eu' }), true);
    assert.equal(holds('attribute_exists(email) AND #r = :r', { ':r': 'fm' }), false);
    assert.equal(holds('attribute_exists(fleet_id) AND #r = :r', { ':r': 'eu' }), false);
    assert.equal(holds('units = :u AND attribute_not_exists(fleet_id)', { ':u': ['A1', 'A2'] }), true);
    assert.equal(holds('units = :u', { ':u': ['A2', 'A1'] }), false);
    assert.equal(holds('fleet_id = :f', { ':f': 'A' }), false);
    assert.throws(() => holds('role = :r', { ':r': 'eu' }), /reserved keyword/);
    assert.throws(() => holds('#r = :missing'), /not defined/);
    for (const expression of ['#r <> :r', '#r = :r OR #r = :r', 'NOT #r = :r', '(#r = :r)', ':r = #r', 'size(units) = :r', '#r = :r AND ', '']) {
      assert.throws(() => holds(expression, { ':r': 'eu' }), /ConditionExpression/, expression);
    }
  });

  await check('demo units are off unless this API turns them on', async () => {
    const [on, off] = [makeApi({ users: [admin], demoUnits: true }), makeApi({ users: [admin] })];
    const demoCount = async (api) =>
      (await api.call('GET /fleet/units', { as: admin.email })).body.units.filter((u) => u.demo).length;
    assert.deepStrictEqual(await Promise.all([on, off, on, off].map(demoCount)), [3, 0, 3, 0]);
  });

  await check('unsupported or invalid DynamoDB requests are refused', async () => {
    const world = makeWorld({ units: [A1] });
    for (const [command, problem] of [
      [new GetCommand({ TableName: 'nope', Key: { unit: 'A1' } }), /unknown table/],
      [new GetCommand({ TableName, Key: { unit: 'A1' }, ProjectionExpression: 'unit' }), /does not support/],
      [new GetCommand({ TableName, Key: { unit: '' } }), /key element/],
      [new PutCommand({ TableName, Item: { ...A1, note: undefined } }), /undefined/],
      [new PutCommand({ TableName, Item: A1, ConditionExpression: 'fleet_id <> :f' }), /ConditionExpression/],
      [new PutCommand({ TableName, Item: A1, ReturnValues: 'UPDATED_OLD' }), /harness: Put ReturnValues/],
      [setFleet({ UpdateExpression: 'SET fleet_id = if_not_exists(fleet_id, :f)' }), /harness: SET/],
      [setFleet({ UpdateExpression: 'ADD hits :f' }), /UpdateExpression/],
      [setFleet({ UpdateExpression: 'SET fleet_id = :f' }), /unused/],
      [setFleet({ UpdateExpression: 'SET name = :n, fleet_id = :f' }), /reserved/],
      [new ScanCommand({ TableName, FilterExpression: 'x' }), /does not support/],
    ]) await assert.rejects(sendIn(world, command), problem);
    assert.deepStrictEqual(world.db.items(TableName), [A1]);
  });

  await check('a partition key may have 2048 bytes and no more', async () => {
    const world = makeWorld();
    const commands = (unit) => [
      new PutCommand({ TableName, Item: { unit } }),
      new GetCommand({ TableName, Key: { unit } }),
      new QueryCommand({
        TableName: TABLES.maintenance, KeyConditionExpression: '#u = :u',
        ExpressionAttributeNames: { '#u': 'unit' }, ExpressionAttributeValues: { ':u': unit },
      }),
    ];
    for (const command of commands('é'.repeat(1024))) await sendIn(world, command);
    for (const command of commands('é'.repeat(1025))) await assert.rejects(sendIn(world, command), /size limit of 2048/);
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
    const one = makeApi({ users: [{ email, role: 'admin', email_alerts: true }], influxRows: () => [{ _value: 'A1' }] });
    const two = makeApi({ users: [{ email, role: 'admin' }] });
    two.failDdb(TABLES.maintenance);
    const alerts = (api) => api.call('GET /fleet/me/alerts', { as: email });
    const [a, b] = await Promise.all([alerts(one), alerts(two)]);
    assert.deepStrictEqual([a.body.email_alerts, b.body.email_alerts], [true, false]);
    const units = await one.call('GET /fleet/units', { as: email });
    assert.ok(units.body.units.some((u) => u.unit === 'A1'));
    assert.deepStrictEqual([one.calls.influx.length, two.calls.influx.length], [1, 0]);
    const history = (api) => api.call('GET /fleet/units/{unit}/maintenance', { as: email, path: { unit: 'A1' } });
    const replies = await muted(() => Promise.all([history(one), history(two)]));
    assert.deepStrictEqual(replies.map((res) => res.status), [200, 500]);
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
