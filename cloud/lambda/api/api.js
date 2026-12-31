'use strict';

const { SecretsManagerClient, GetSecretValueCommand }             = require('@aws-sdk/client-secrets-manager');
const { CognitoIdentityProviderClient, InitiateAuthCommand,
        ForgotPasswordCommand, ConfirmForgotPasswordCommand,
        AdminCreateUserCommand, AdminDeleteUserCommand,
        AdminGetUserCommand, AdminSetUserPasswordCommand,
        ListUsersCommand }                                         = require('@aws-sdk/client-cognito-identity-provider');
const { IoTDataPlaneClient, GetThingShadowCommand,
        UpdateThingShadowCommand }                                  = require('@aws-sdk/client-iot-data-plane');
const { S3Client, ListObjectsV2Command }                           = require('@aws-sdk/client-s3');
const { DynamoDBClient }                                           = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, QueryCommand,
        GetCommand, DeleteCommand, UpdateCommand, ScanCommand }    = require('@aws-sdk/lib-dynamodb');
const { InfluxDB }                                                 = require('@influxdata/influxdb-client');
const jwt                                                          = require('jsonwebtoken');
const { randomUUID }                                               = require('crypto');
const { isDeepStrictEqual }                                        = require('util');
const { mapTelemetryRow }                                          = require('./telemetry-view');
const { linkView }                                                 = require('./link-view');
const { validateCommand, authorizeCommand, authorizeConfig, canWrite } = require('./permissions');
const { ROUTE_RULES, requestedUnit }                               = require('./route-rules');
const { resolveAccess, canSeeUnit, visibleUnits, filterUnits }     = require('./access');
const { normalizePerson }                                          = require('./unit-access');
const { planUserAccess, isUnitName, isFleetId }                    = require('./user-access');
const { isDemoUnit, listDemoUnits, demoLatest, demoSeries }        = require('./demo');
const { buildReports, faultCountFlux }                             = require('./reports-view');
const { parseReleases, supportsRemoteReboot, REBOOT_MIN_FW }       = require('./releases-view');
const { latestFlux, telemetryFlux, seriesFlux, seriesPoints, unitsFlux, faultsFlux, clampLimit,
        RELATIVE_RANGE }                                           = require('./flux');
const { bucketMeans }                                              = require('./series-view');
const { validateLocation, mergeLocations, locationShadowDesired,
        unitSupportsLocation, LOCATION_MIN_FW, scanAllPages }        = require('./locations-view');
const { parseAlertsBody }                                          = require('./me-alerts');
const { parseForgotBody, parseResetBody, parseSetPasswordBody,
        forgotErrorReply, resetErrorReply, setPasswordErrorReply,
        typedEmail, FORGOT_SENT, PASSWORD_RULES }                   = require('./password-reset');

// ── Environment ───────────────────────────────────────────────────────────────
const REGION            = process.env.AWS_REGION || 'us-east-1';
const INFLUX_URL        = `http://${process.env.INFLUX_PRIVATE_IP}:8086`;
const INFLUX_ORG        = process.env.INFLUX_ORG || 'ecofleet';
const POOL_ID           = process.env.COGNITO_USER_POOL_ID;
const CLIENT_ID         = process.env.COGNITO_CLIENT_ID;
const MAINTENANCE_TABLE = process.env.MAINTENANCE_TABLE || 'ecofleet-prod-maintenance';
const USERS_TABLE       = process.env.USERS_TABLE       || 'ecofleet-prod-users';
const UNITS_TABLE       = process.env.UNITS_TABLE       || 'ecofleet-prod-units';
const FLEETS_TABLE      = process.env.FLEETS_TABLE      || 'ecofleet-prod-fleets';
const LOCATIONS_TABLE   = process.env.LOCATIONS_TABLE   || 'ecofleet-prod-unit-locations';
const OTA_BUCKET        = process.env.OTA_BUCKET        || 'ecofleet-ota';
const JWT_EXPIRY        = '1h';

// ── AWS clients ───────────────────────────────────────────────────────────────
const sm      = new SecretsManagerClient({ region: REGION });
const cognito = new CognitoIdentityProviderClient({ region: REGION });
const iotdata = new IoTDataPlaneClient({
  region: REGION,
  endpoint: process.env.IOT_ENDPOINT_URL || undefined,
});
const ddbRaw  = new DynamoDBClient({ region: REGION });
const ddb     = DynamoDBDocumentClient.from(ddbRaw);
const s3      = new S3Client({ region: REGION });

// ── Secret cache ──────────────────────────────────────────────────────────────
let _jwtSecret   = null;
let _influxToken = null;

async function getJwtSecret() {
  if (_jwtSecret) return _jwtSecret;
  const res = await sm.send(new GetSecretValueCommand({ SecretId: process.env.JWT_SECRET_ARN }));
  _jwtSecret = res.SecretString;
  return _jwtSecret;
}

async function getInfluxToken() {
  if (_influxToken) return _influxToken;
  const res = await sm.send(new GetSecretValueCommand({ SecretId: process.env.INFLUX_SECRET_ARN }));
  _influxToken = res.SecretString;
  return _influxToken;
}

function getInfluxClient() {
  if (!_influxToken) throw new Error('influxToken not initialised');
  return new InfluxDB({ url: INFLUX_URL, token: _influxToken });
}

// ── Response helpers ──────────────────────────────────────────────────────────
const resp = (status, body) => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const err = (status, message) => resp(status, { error: message });

// Thrown to end a request with that status and message. Any other error is a
// 500: libraries set a status on theirs too, and it isn't the caller's.
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The request body as an object. Anything else ends the request with a 400.
function jsonBody(event) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { /* refused below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Invalid JSON');
  return body;
}

// ── Audit log ─────────────────────────────────────────────────────────────────
// One line for each change to a fleet, a unit's fleet or a user, written once it
// has succeeded.
const audit = (access, action, target, before, after) => console.log(JSON.stringify({
  audit: true, action, by: access.email, target, old: before, new: after,
}));

// ── Auth middleware ───────────────────────────────────────────────────────────
async function authenticate(event) {
  const authHeader = (event.headers || {})['authorization'] ||
                     (event.headers || {})['Authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) throw new ApiError(401, 'Missing Bearer token');

  const secret = await getJwtSecret();
  try {
    return jwt.verify(token, secret); // returns { email, role, sub, iat, exp }
  } catch (e) {
    throw new ApiError(401, 'Invalid or expired token');
  }
}

// ── Access ────────────────────────────────────────────────────────────────────

// The reads access.js decides with. The index can lag behind the table, so it
// only builds lists.
const accessIo = {
  getUser: async (email) => (await ddb.send(new GetCommand({
    TableName: USERS_TABLE, Key: { email }, ConsistentRead: true,
  }))).Item || null,
  getUnit: async (unit) => (await ddb.send(new GetCommand({
    TableName: UNITS_TABLE, Key: { unit }, ConsistentRead: true,
  }))).Item || null,
  listFleetUnits: (fleetId) => scanAllPages((startKey) => ddb.send(new QueryCommand({
    TableName:                 UNITS_TABLE,
    IndexName:                 'fleet_id-index',
    KeyConditionExpression:    'fleet_id = :fleet',
    ExpressionAttributeValues: { ':fleet': fleetId },
    ExclusiveStartKey:         startKey,
  }))),
  listAllUnits: () => scanAllPages((startKey) =>
    ddb.send(new ScanCommand({ TableName: UNITS_TABLE, ExclusiveStartKey: startKey }))),
};

// Map of fleet_id -> name, covering every fleet a list for this caller can name:
// all of them for an admin, otherwise the caller's own.
async function fleetNames(access) {
  let items = [];
  if (access.all) {
    items = await scanAllPages((startKey) =>
      ddb.send(new ScanCommand({ TableName: FLEETS_TABLE, ExclusiveStartKey: startKey })));
  } else if (access.fleetId) {
    const res = await ddb.send(new GetCommand({ TableName: FLEETS_TABLE, Key: { fleet_id: access.fleetId } }));
    if (res.Item) items = [res.Item];
  }
  return new Map(items.map((f) => [f.fleet_id, f.name]));
}

// For cutting a list down with filterUnits: the units a non-admin can see. An
// admin keeps every row, so nothing is read for one.
const listScope = async (access) => (access.all ? null : visibleUnits(access, accessIo));
const seesNothing = (scope) => scope?.size === 0;

// ── Sign-in identity ──────────────────────────────────────────────────────────

// Cognito's ID token -> whose it is. The email is kept exactly as Cognito gives
// it: it is the users-table key. Only for a token that came straight from
// Cognito, because the signature is not checked.
function identityFromIdToken(idToken) {
  let claims;
  try { claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')); }
  catch { /* the parse error quotes the token, so it goes no further */ }
  if (typeof claims?.email !== 'string' || !claims.email)
    throw new Error('Cognito ID token is unreadable or has no email');
  return { email: claims.email, verified: claims.email_verified === true };
}

// The API's own token for the person Cognito just signed in (login or refresh).
// Its role is only for the dashboard's menus; every request looks the role up.
async function issueToken(idToken) {
  const { email, verified } = identityFromIdToken(idToken);
  if (!verified) throw new ApiError(403, 'Email not verified');
  const { role } = await resolveAccess(email, accessIo);
  const secret = await getJwtSecret();
  return jwt.sign({ email, sub: email, role }, secret, { expiresIn: JWT_EXPIRY });
}

// ── Route handlers ────────────────────────────────────────────────────────────
// (event, access, unit) => response, called by dispatch() below. `access` is the
// caller, from resolveAccess, and `unit` the one the caller was cleared to see.

// POST /auth/login
async function handleLogin(event) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { password } = body;
  const email = typedEmail(body.email);
  if (!email || !password) return err(400, 'email and password required');

  let cognitoResult;
  try {
    const res = await cognito.send(new InitiateAuthCommand({
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: email, PASSWORD: password },
      ClientId: CLIENT_ID,
    }));
    cognitoResult = res.AuthenticationResult;
  } catch (e) {
    if (e.name === 'NotAuthorizedException' || e.name === 'UserNotFoundException')
      return err(401, 'Invalid credentials');
    if (e.name === 'UserNotConfirmedException')
      return err(403, 'Email not verified — check your inbox');
    if (e.name === 'PasswordResetRequiredException')
      return err(403, 'Password reset required');
    console.error('Cognito auth error:', e.message);
    throw e;
  }

  const token = await issueToken(cognitoResult.IdToken);
  return resp(200, {
    token,
    refresh_token: cognitoResult.RefreshToken,
    expires_in: 3600,
  });
}

// POST /auth/refresh
async function handleRefresh(event) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { refresh_token } = body;
  if (!refresh_token) return err(400, 'refresh_token required');

  let cognitoResult;
  try {
    const res = await cognito.send(new InitiateAuthCommand({
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: refresh_token },
      ClientId: CLIENT_ID,
    }));
    cognitoResult = res.AuthenticationResult;
  } catch (e) {
    if (e.name === 'NotAuthorizedException') return err(401, 'Refresh token expired or invalid');
    console.error('Cognito refresh error:', e.message);
    throw e;
  }

  const token = await issueToken(cognitoResult.IdToken);
  return resp(200, { token, expires_in: 3600 });
}

// POST /auth/forgot-password — Cognito emails the person a reset code
async function handleForgotPassword(event) {
  const parsed = parseForgotBody(event.body);
  if (parsed.error) return err(400, parsed.error);
  try {
    await cognito.send(new ForgotPasswordCommand({ ClientId: CLIENT_ID, Username: parsed.email }));
  } catch (e) {
    const r = forgotErrorReply(e);
    if (!r) throw e;
    if (r.status === 200) console.warn('forgot-password not sent:', e.name);
    return resp(r.status, r.body);
  }
  return resp(200, FORGOT_SENT);
}

// POST /auth/reset-password — the emailed code + a new password
async function handleResetPassword(event) {
  const parsed = parseResetBody(event.body);
  if (parsed.error) return err(400, parsed.error);
  try {
    await cognito.send(new ConfirmForgotPasswordCommand({
      ClientId:         CLIENT_ID,
      Username:         parsed.email,
      ConfirmationCode: parsed.code,
      Password:         parsed.password,
    }));
  } catch (e) {
    const r = resetErrorReply(e);
    if (!r) throw e;
    return resp(r.status, r.body);
  }
  return resp(200, { message: 'Password changed.' });
}

// GET /fleet/units — units that reported recently or are in the units table
async function handleListUnits(event, access) {
  // Only an admin can see a unit that isn't in the table, so only an admin needs
  // the telemetry.
  const [reporting, visible, names] = await Promise.all([
    access.all ? reportingUnits() : [],
    visibleUnits(access, accessIo),
    fleetNames(access),
  ]);
  const demo = listDemoUnits();
  const real = [...new Set([...visible.keys(), ...reporting])].filter((u) => !demo.includes(u)).sort();
  const row = (unit, isDemo, fleetId) =>
    ({ unit, demo: isDemo, fleet_id: fleetId, fleet_name: names.get(fleetId) ?? null });
  return resp(200, { units: [
    ...real.map((u) => row(u, false, visible.get(u) ?? null)),
    ...(access.all ? demo.map((u) => row(u, true, null)) : []),
  ] });
}

async function reportingUnits() {
  await getInfluxToken();
  const rows = await getInfluxClient().getQueryApi(INFLUX_ORG).collectRows(unitsFlux());
  return rows.map((r) => r._value).filter(Boolean);
}

// GET /fleet/units/{unit}/telemetry?start=-1h&limit=200      newest raw snapshots
// GET /fleet/units/{unit}/telemetry?start=-7d&every=1h       chart fields, one mean per bucket
async function handleGetTelemetry(event, access, unit) {
  const qs    = event.queryStringParameters || {};
  const start = qs.start  || '-1h';
  const limit = clampLimit(qs.limit, 200, 1000);

  if (!RELATIVE_RANGE.test(start)) return err(400, 'start must be a relative range like -1h or -7d');
  if (qs.every !== undefined) return getTelemetrySeries(unit, start, qs.every);
  if (isDemoUnit(unit)) {
    const n = Math.min(parseInt(qs.limit || '48', 10), 168);
    const series = demoSeries(unit, n);
    return resp(200, { unit, count: series.length, telemetry: series });
  }

  await getInfluxToken();
  const queryApi = getInfluxClient().getQueryApi(INFLUX_ORG);

  const rows = await queryApi.collectRows(telemetryFlux(unit, start, limit));
  const telemetry = rows.map(mapTelemetryRow);

  return resp(200, { unit, count: telemetry.length, telemetry });
}

async function getTelemetrySeries(unit, start, every) {
  let flux;
  try { flux = seriesFlux(unit, start, every); }
  catch (e) { return err(400, e.message); }
  if (isDemoUnit(unit)) {
    const series = demoSeries(unit, Math.min(seriesPoints(start, every), 168));
    return resp(200, { unit, every, count: series.length, telemetry: series });
  }

  await getInfluxToken();
  const rows = await getInfluxClient().getQueryApi(INFLUX_ORG).collectRows(flux);
  const telemetry = bucketMeans(rows, start, every, Date.now());

  return resp(200, { unit, every, count: telemetry.length, telemetry });
}

// GET /fleet/units/{unit}/latest — most recent full snapshot
async function handleGetLatest(event, access, unit) {
  if (isDemoUnit(unit)) return resp(200, { unit, latest: demoLatest(unit), link: null });
  await getInfluxToken();
  const queryApi = getInfluxClient().getQueryApi(INFLUX_ORG);
  // See flux.js: last() before pivot, and group() before sort/limit because
  // the enum fields are tags (state changes split the data into series).
  const [rows, link] = await Promise.all([queryApi.collectRows(latestFlux(unit)), readLink(unit)]);
  return resp(200, { unit, latest: rows.length ? mapTelemetryRow(rows[0]) : null, link });
}

// APU-link report from the unit's shadow (see link-view.js), or null. Never
// fails /latest: the telemetry is the main payload, and without the link the
// dashboard just falls back to telemetry age.
async function readLink(unit) {
  try {
    const res = await iotdata.send(new GetThingShadowCommand({ thingName: `gobi-apu-${unit}` }));
    const shadow = JSON.parse(Buffer.from(res.payload).toString('utf8'));
    return linkView(shadow.state?.reported);
  } catch (e) {
    if (e.name !== 'ResourceNotFoundException') console.warn(`latest: shadow read for ${unit} failed: ${e.message}`);
    return null;
  }
}

// GET /fleet/units/{unit}/faults?start=-7d&limit=100
async function handleGetFaults(event, access, unit) {
  const qs    = event.queryStringParameters || {};
  const start = qs.start || '-7d';
  const limit = clampLimit(qs.limit, 100, 500);

  if (!RELATIVE_RANGE.test(start)) return err(400, 'start must be a relative range like -1h or -7d');

  await getInfluxToken();
  const queryApi = getInfluxClient().getQueryApi(INFLUX_ORG);

  const rows   = await queryApi.collectRows(faultsFlux(unit, start, limit));
  const faults = rows.map(r => ({
    ts:          new Date(r._time).getTime(),
    fault:       r.fault,
    state:       r.state,
    description: r.description,
  }));

  return resp(200, { unit, count: faults.length, faults });
}

// GET /fleet/shadow?unit=TRUCK-001
async function handleGetShadow(event, access, unit) {
  const thingName = `gobi-apu-${unit}`;

  let shadowRaw;
  try {
    const res = await iotdata.send(new GetThingShadowCommand({ thingName }));
    shadowRaw = JSON.parse(Buffer.from(res.payload).toString('utf8'));
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') {
      return resp(200, {
        unit,
        shadow_exists: false,
        message: 'Shadow not yet created — device has not connected since provisioning.',
      });
    }
    throw e;
  }

  const state    = shadowRaw.state    || {};
  const reported = state.reported     || {};
  const desired  = state.desired      || {};
  const delta    = state.delta        || {};

  const lastSeenTs = reported.last_seen_ts || null;
  const staleSec   = lastSeenTs
    ? Math.round((Date.now() - lastSeenTs) / 1000)
    : null;

  return resp(200, {
    unit,
    shadow_exists: true,
    version: shadowRaw.version,
    reported: {
      ...reported,
      stale_seconds: staleSec,
      online: staleSec !== null && staleSec < 30,
    },
    desired,
    delta,
    last_updated: shadowRaw.timestamp || null,
  });
}

// POST /fleet/config
// apu_command is a control action, NOT config: it only goes through
// POST /fleet/units/{unit}/command (handleCommand), which checks the role for it
// and refuses demo units.
const ALLOWED_CONFIG_KEYS = new Set(['poll_interval_s', 'report_mode', 'firmware_target', 'reboot', 'clmt_setpoint_f', 'batt_setpoint_v']);

async function handleSetConfig(event, access, unit) {
  const { config } = JSON.parse(event.body); // parsed once already, for its unit
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.keys(config).length)
    return err(400, 'config object required');

  const badKeys = Object.keys(config).filter(k => !ALLOWED_CONFIG_KEYS.has(k));
  if (badKeys.length) return err(400, `Unknown config key(s): ${badKeys.join(', ')}`);

  // Role-gate: /config writes the device shadow (firmware_target/reboot = OTA,
  // setpoints, cadence). Every implied action must be permitted for the role;
  // eu (read-only) is denied any config write. Mirrors handleCommand's authz.
  const authz = authorizeConfig(access.role, config);
  if (!authz.ok) return err(403, authz.error);

  if (config.poll_interval_s !== undefined) {
    const v = config.poll_interval_s;
    if (typeof v !== 'number' || v < 5 || v > 60)
      return err(400, 'poll_interval_s must be a number 5–60');
  }
  if (config.report_mode !== undefined) {
    if (!['normal', 'eco', 'debug'].includes(config.report_mode))
      return err(400, 'report_mode must be one of: normal, eco, debug');
  }
  if (config.reboot !== undefined && typeof config.reboot !== 'boolean')
    return err(400, 'reboot must be a boolean');

  const thingName = `gobi-apu-${unit}`;

  // Remote reboot only for units with the reboot-loop guard: an older agent
  // would reboot again on every start.
  if (config.reboot === true) {
    let fw;
    try {
      const cur = await iotdata.send(new GetThingShadowCommand({ thingName }));
      fw = JSON.parse(Buffer.from(cur.payload).toString('utf8'))?.state?.reported?.firmware_version;
    } catch (e) {
      if (e.name === 'ResourceNotFoundException')
        return err(404, `Shadow not found for ${unit} — has the device connected yet?`);
      throw e;
    }
    if (!supportsRemoteReboot(fw))
      return err(409, `Remote reboot needs unit firmware ${REBOOT_MIN_FW} or newer (${unit} reports ${fw || 'unknown'}) — update the unit first.`);
  }
  const payload   = JSON.stringify({ state: { desired: config } });

  try {
    const res     = await iotdata.send(new UpdateThingShadowCommand({
      thingName,
      payload: Buffer.from(payload, 'utf8'),
    }));
    const updated = JSON.parse(Buffer.from(res.payload).toString('utf8'));

    return resp(200, {
      unit,
      shadow_version: updated.version,
      desired: config,
      message: 'Config queued. Device will apply on next connection or within one poll cycle.',
    });
  } catch (e) {
    if (e.name === 'ResourceNotFoundException')
      return err(404, `Shadow not found for ${unit} — has the device connected yet?`);
    throw e;
  }
}

// POST /fleet/units/{unit}/command — role-guarded remote control (shadow desired)
async function handleCommand(event, access, unit) {
  if (isDemoUnit(unit)) return err(400, 'demo units cannot be controlled');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const v = validateCommand(body);
  if (!v.ok) return err(400, v.error);

  const authz = authorizeCommand(access.role, v.desired);
  if (!authz.ok) return err(403, authz.error);

  const thingName = `gobi-apu-${unit}`;
  const payload   = JSON.stringify({ state: { desired: v.desired } });
  try {
    const res     = await iotdata.send(new UpdateThingShadowCommand({
      thingName, payload: Buffer.from(payload, 'utf8'),
    }));
    const updated = JSON.parse(Buffer.from(res.payload).toString('utf8'));
    return resp(200, { unit, shadow_version: updated.version, desired: v.desired,
      message: 'Command queued. Device applies on next poll; watch shadow reported for ack.' });
  } catch (e) {
    if (e.name === 'ResourceNotFoundException')
      return err(404, `Shadow not found for ${unit} — has the device connected yet?`);
    throw e;
  }
}

// ── Maintenance ───────────────────────────────────────────────────────────────

// GET /fleet/units/{unit}/maintenance?limit=20
async function handleGetMaintenance(event, access, unit) {
  const qs    = event.queryStringParameters || {};
  const limit = Math.min(parseInt(qs.limit || '20', 10), 100);

  const res = await ddb.send(new QueryCommand({
    TableName:              MAINTENANCE_TABLE,
    KeyConditionExpression: '#u = :unit',
    ExpressionAttributeNames:  { '#u': 'unit' },
    ExpressionAttributeValues: { ':unit': unit },
    ScanIndexForward: false,
    Limit: limit,
  }));

  return resp(200, { unit, count: res.Items.length, records: res.Items });
}

// POST /fleet/maintenance
const MAINT_TYPES = ['oil_change', 'filter', 'inspection', 'repair', 'firmware', 'other'];

async function handleAddMaintenance(event, access, unit) {
  const { type, notes, technician } = JSON.parse(event.body); // parsed once already, for its unit
  if (!type) return err(400, 'type required');
  if (!MAINT_TYPES.includes(type))
    return err(400, `type must be one of: ${MAINT_TYPES.join(', ')}`);

  const ts     = Date.now();
  const record = {
    unit,
    ts,
    id:         randomUUID(),
    type,
    notes:      notes       || '',
    technician: technician  || access.email,
    created_by: access.email,
  };

  await ddb.send(new PutCommand({ TableName: MAINTENANCE_TABLE, Item: record }));
  return resp(201, { record });
}

// ── User management ───────────────────────────────────────────────────────────

// GET /fleet/users  (admin, fm) — an fm gets the people in their own fleet,
// without admins, and of their assigned units only those the fm can see
async function handleListUsers(event, access) {
  const [signIns, records, names, scope] = await Promise.all([
    listSignIns(),
    // Consistent, because a person's fleet decides which fm sees them.
    scanAllPages((startKey) => ddb.send(new ScanCommand({
      TableName: USERS_TABLE, ConsistentRead: true, ExclusiveStartKey: startKey,
    }))),
    fleetNames(access),
    listScope(access),
  ]);
  const recordOf = new Map(records.map((r) => [r.email, r]));

  let users = signIns.map((u) => {
    const { role, fleetId, assigned } = normalizePerson(recordOf.get(u.email));
    const units = filterUnits(access, scope, [...assigned], (unit) => unit);
    return { ...u, role, fleet_id: fleetId, fleet_name: names.get(fleetId) ?? null, units };
  });
  if (!access.all) {
    users = users.filter((u) => access.fleetId && u.fleet_id === access.fleetId && u.role !== 'admin');
  }
  return resp(200, { count: users.length, users });
}

// Every Cognito sign-in that has an email, as { email, status, created }.
async function listSignIns() {
  const signIns = [];
  let token;
  do {
    const res = await cognito.send(new ListUsersCommand({
      UserPoolId:      POOL_ID,
      Limit:           60,
      AttributesToGet: ['email'],
      PaginationToken: token,
    }));
    for (const u of res.Users || []) {
      const email = (u.Attributes || []).find((a) => a.Name === 'email')?.Value;
      if (email) signIns.push({ email, status: u.UserStatus, created: u.UserCreateDate });
    }
    token = res.PaginationToken;
  } while (token);
  return signIns;
}

// The {email} in the path, as sent. Cognito also takes an account's id as its
// username, which would get past the checks on the email, so only an email will do.
function pathEmail(event) {
  let email;
  try { email = decodeURIComponent((event.pathParameters || {}).email || ''); }
  catch { throw new ApiError(400, 'email is not valid'); }
  if (!email.includes('@')) throw new ApiError(400, 'email path parameter required');
  return email;
}

const isOwnEmail = (access, email) => email.toLowerCase() === access.email.toLowerCase();

const getFleet = async (fleetId) => (await ddb.send(new GetCommand({
  TableName: FLEETS_TABLE, Key: { fleet_id: fleetId }, ConsistentRead: true,
}))).Item || null;

// The access someone will have after a change. Refused with a 400 if it isn't valid.
async function plannedAccess(current, patch) {
  const plan = await planUserAccess(current, patch, {
    fleetExists: async (fleetId) => !!await getFleet(fleetId),
    unitFleet:   async (unit) => (await accessIo.getUnit(unit))?.fleet_id ?? null,
  });
  if (!plan.ok) throw new ApiError(400, plan.error);
  return plan.next;
}

// The attributes that hold { role, fleet_id, units } in the users table: no
// fleet_id without a fleet, and units only for an eu, as a list.
const accessAttributes = ({ role, fleet_id, units }) => ({
  role,
  ...(fleet_id ? { fleet_id } : {}),
  ...(role === 'eu' ? { units } : {}),
});

// The access in a users-table item, in the same form as a plan; null without one.
const storedAccess = (item) => (item
  ? { role: item.role ?? null, fleet_id: item.fleet_id ?? null, units: item.units ?? [] }
  : null);

// POST /fleet/users  { email, password, role, fleet_id, units }  (admin only)
async function handleCreateUser(event, access) {
  const body = jsonBody(event);
  const { password } = body;
  const email = typedEmail(body.email);
  if (!email) return err(400, 'email required');
  // No %, because the {email} in a path is decoded and could then name someone else.
  if (!/^[^\s@%]+@[^\s@%]+$/.test(email)) return err(400, 'email is not valid');
  if (typeof password !== 'string' || !password) return err(400, 'password required');
  const next = await plannedAccess(null, body);

  try {
    await cognito.send(new AdminCreateUserCommand({
      UserPoolId:        POOL_ID,
      Username:          email,
      TemporaryPassword: password,
      MessageAction:     'SUPPRESS',
      UserAttributes: [
        { Name: 'email',          Value: email },
        { Name: 'email_verified', Value: 'true' },
      ],
    }));
  } catch (e) {
    if (e.name === 'UsernameExistsException') return err(409, 'User already exists');
    return refusedSignIn(e);
  }

  // The account is this request's own from here on, so a failure removes it.
  let replaced; // a record left behind without an account
  try {
    // Make permanent so no FORCE_CHANGE_PASSWORD challenge on first login
    await cognito.send(new AdminSetUserPasswordCommand({
      UserPoolId: POOL_ID,
      Username:   email,
      Password:   password,
      Permanent:  true,
    }));
    ({ Attributes: replaced } = await ddb.send(new PutCommand({
      TableName: USERS_TABLE,
      Item: { email, ...accessAttributes(next), created_by: access.email, created_at: Date.now() },
      ReturnValues: 'ALL_OLD',
    })));
  } catch (e) {
    await undoCreateUser(email);
    return refusedSignIn(e);
  }

  audit(access, 'create_user', email, storedAccess(replaced), next);
  return resp(201, { email, ...next, message: 'User created.' });
}

// The reply when Cognito doesn't take a new account's email or password. Any
// other error is thrown again.
function refusedSignIn(e) {
  if (e.name === 'InvalidPasswordException') return err(400, PASSWORD_RULES);
  // Cognito's pattern check, such as a space in the password
  if (e.name === 'InvalidParameterException')
    return err(400, `Check the email and the password. ${PASSWORD_RULES}`);
  throw e;
}

// Record first, then the account, as in a delete. Both are always tried, and a
// failure is only logged, so the caller still gets the error that led here.
async function undoCreateUser(email) {
  const attempt = async (what, remove) => {
    try { await remove(); }
    catch (e) { console.error(`create user: clean-up failed, ${what} of ${email} may remain: ${e.name}`); }
  };
  await attempt('the record', () => deleteUserRecord(email));
  await attempt('the account', () => deleteSignIn(email));
}

// Deletes the users-table item -> the item, or null if there was none.
const deleteUserRecord = async (email) => (await ddb.send(new DeleteCommand({
  TableName: USERS_TABLE, Key: { email }, ReturnValues: 'ALL_OLD',
}))).Attributes || null;

// Deletes the Cognito account -> whether there was one.
async function deleteSignIn(email) {
  try {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: POOL_ID, Username: email }));
    return true;
  } catch (e) {
    if (e.name === 'UserNotFoundException') return false;
    throw e;
  }
}

async function signInExists(email) {
  try {
    await cognito.send(new AdminGetUserCommand({ UserPoolId: POOL_ID, Username: email }));
    return true;
  } catch (e) {
    if (e.name === 'UserNotFoundException') return false;
    throw e;
  }
}

// POST /fleet/users/{email}/password  (admin only) — set someone's password
async function handleSetUserPassword(event, access) {
  const email = pathEmail(event);
  const parsed = parseSetPasswordBody(event.body);
  if (parsed.error) return err(400, parsed.error);

  try {
    await cognito.send(new AdminSetUserPasswordCommand({
      UserPoolId: POOL_ID,
      Username:   email,
      Password:   parsed.password,
      Permanent:  true,
    }));
  } catch (e) {
    const r = setPasswordErrorReply(e);
    if (!r) throw e;
    return resp(r.status, r.body);
  }
  audit(access, 'set_password', email, null, null);
  return resp(200, { email, message: 'Password updated.' });
}

// DELETE /fleet/users/{email}  (admin only)
// The record goes first: it is what gives access, and a token already issued
// lasts an hour. If the account then can't be deleted, the same request again
// finishes the job. Each request logs what it removed.
async function handleDeleteUser(event, access) {
  const email = pathEmail(event);
  if (isOwnEmail(access, email)) return err(400, 'Cannot delete your own account');

  const record = await deleteUserRecord(email);
  if (record) audit(access, 'delete_user', email, storedAccess(record), null);
  const hadSignIn = await deleteSignIn(email);
  if (!record && !hadSignIn) return err(404, 'User not found');
  if (!record) audit(access, 'delete_user', email, null, null);
  return resp(200, { email, message: 'User deleted.' });
}

// PATCH /fleet/users/{email}  { role, fleet_id, units }, any of them  (admin only)
async function handleUpdateUser(event, access) {
  const email = pathEmail(event);
  const body = jsonBody(event);
  if (['role', 'fleet_id', 'units'].every((field) => body[field] === undefined))
    return err(400, 'role, fleet_id or units required');
  const changesOwnRole = (role) =>
    isOwnEmail(access, email) && body.role !== undefined && body.role !== role;
  if (changesOwnRole(access.role)) return err(400, "You can't change your own role");

  if (!await signInExists(email)) return err(404, 'User not found');
  const current = await accessIo.getUser(email);
  // Again with the role as it is now: someone may have changed it since.
  if (changesOwnRole(current?.role)) return err(400, "You can't change your own role");
  const before = storedAccess(current);
  const next = await plannedAccess(current, body);

  if (!isDeepStrictEqual(before, next)) {
    await updateUserAccess(email, current, next);
    audit(access, 'update_user', email, before, next);
  }
  return resp(200, { email, ...next, message: 'User updated.' });
}

// Writes only the access attributes, and only if they are still what `current`
// (the item, or null) holds. `next` was worked out from those, so writing it over
// another admin's change would undo that change.
async function updateUserAccess(email, current, next) {
  const attributes = accessAttributes(next);
  const all = ['role', 'fleet_id', 'units'];
  const fields = Object.keys(attributes);
  const absent = all.filter((f) => !fields.includes(f));
  const stored = all.filter((f) => current?.[f] !== undefined);
  const list = (items, text) => items.map(text).join(', ');
  const unchanged = [
    current ? 'attribute_exists(email)' : 'attribute_not_exists(email)',
    ...all.map((f) => (stored.includes(f) ? `#${f} = :old_${f}` : `attribute_not_exists(#${f})`)),
  ].join(' AND ');
  try {
    await ddb.send(new UpdateCommand({
      TableName:                 USERS_TABLE,
      Key:                       { email },
      UpdateExpression:          `SET ${list(fields, (f) => `#${f} = :${f}`)}`
                                 + (absent.length ? ` REMOVE ${list(absent, (f) => `#${f}`)}` : ''),
      ConditionExpression:       unchanged,
      ExpressionAttributeNames:  Object.fromEntries(all.map((f) => [`#${f}`, f])),
      ExpressionAttributeValues: Object.fromEntries([
        ...fields.map((f) => [`:${f}`, attributes[f]]),
        ...stored.map((f) => [`:old_${f}`, current[f]]),
      ]),
    }));
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException')
      throw new ApiError(409, 'This user just changed. Try again.');
    throw e;
  }
}

// ── Fleets ────────────────────────────────────────────────────────────────────
const FLEET_NAME_MAX = 60;
const fleetView = ({ fleet_id, name, created_at }) => ({ fleet_id, name, created_at });

// GET /fleet/fleets  (admin only)
async function handleListFleets() {
  // Consistent, so a fleet is listed as soon as it is made.
  const fleets = await scanAllPages((startKey) => ddb.send(new ScanCommand({
    TableName: FLEETS_TABLE, ConsistentRead: true, ExclusiveStartKey: startKey,
  })));
  fleets.sort((a, b) => (a.fleet_id < b.fleet_id ? -1 : 1));
  return resp(200, { fleets: fleets.map(fleetView) });
}

// POST /fleet/fleets  { fleet_id, name }  (admin only)
async function handleCreateFleet(event, access) {
  const body = jsonBody(event);
  if (!isFleetId(body.fleet_id))
    return err(400, 'fleet_id must be 2-64 capital letters, digits and dashes, and not start with a dash');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > FLEET_NAME_MAX) return err(400, `name must be 1-${FLEET_NAME_MAX} characters`);

  const fleet = { fleet_id: body.fleet_id, name, created_by: access.email, created_at: Date.now() };
  try {
    await ddb.send(new PutCommand({
      TableName: FLEETS_TABLE, Item: fleet, ConditionExpression: 'attribute_not_exists(fleet_id)',
    }));
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return err(409, 'Fleet already exists');
    throw e;
  }
  audit(access, 'create_fleet', fleet.fleet_id, null, { name });
  return resp(201, { fleet: fleetView(fleet) });
}

// PUT /fleet/units/{unit}/fleet  { fleet_id }, or null to unassign  (admin only)
// The unit doesn't have to have reported yet.
async function handleAssignUnit(event, access, unit) {
  if (isDemoUnit(unit)) return err(400, 'demo units cannot be in a fleet');
  if (!isUnitName(unit))
    return err(400, 'a unit name is 1-24 capital letters, digits and dashes, and starts with a letter');
  const { fleet_id: fleetId } = jsonBody(event);
  if (fleetId === undefined) return err(400, 'fleet_id required, or null to unassign');
  if (fleetId !== null && !(isFleetId(fleetId) && await getFleet(fleetId))) return err(400, 'Unknown fleet');

  const fleetOf = (item) => item?.fleet_id ?? null;
  if (fleetOf(await accessIo.getUnit(unit)) !== fleetId) {
    const { Attributes: replaced } = await ddb.send(fleetId === null
      ? new DeleteCommand({ TableName: UNITS_TABLE, Key: { unit }, ReturnValues: 'ALL_OLD' })
      : new PutCommand({
        TableName: UNITS_TABLE,
        Item: { unit, fleet_id: fleetId, assigned_by: access.email, assigned_at: Date.now() },
        ReturnValues: 'ALL_OLD',
      }));
    // From the write itself: another admin may have moved the unit since the read.
    const before = fleetOf(replaced);
    if (before !== fleetId) audit(access, 'assign_unit', unit, before, fleetId);
  }
  return resp(200, { unit, fleet_id: fleetId });
}

// ── Own email-alerts preference (any role; always the caller's own email) ────

// GET /fleet/me/alerts — off unless the person turned it on
async function handleGetMyAlerts(event, access) {
  const r = await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { email: access.email } }));
  return resp(200, { email: access.email, email_alerts: r.Item?.email_alerts === true });
}

// PUT /fleet/me/alerts  { email_alerts: boolean }
// Sets only this attribute, on a record an admin has already made.
async function handlePutMyAlerts(event, access) {
  const parsed = parseAlertsBody(event.body);
  if (parsed.error) return err(400, parsed.error);
  try {
    await ddb.send(new UpdateCommand({
      TableName:                 USERS_TABLE,
      Key:                       { email: access.email },
      UpdateExpression:          'SET #a = :on',
      ConditionExpression:       'attribute_exists(email)',
      ExpressionAttributeNames:  { '#a': 'email_alerts' },
      ExpressionAttributeValues: { ':on': parsed.email_alerts },
    }));
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return err(403, 'Your account has no access yet');
    throw e;
  }
  return resp(200, { email: access.email, email_alerts: parsed.email_alerts });
}

// ── Reports ───────────────────────────────────────────────────────────────────

// GET /fleet/reports?start=-7d — totals over the units the caller can see
async function handleGetReports(event, access) {
  const qs        = event.queryStringParameters || {};
  const start     = qs.start || '-7d';
  const safeStart = start.replace(/[^-0-9a-z]/gi, '');
  const reply = (rows) => resp(200, { start: safeStart, generated_at: Date.now(), ...buildReports(rows) });

  const scope = await listScope(access);
  if (seesNothing(scope)) return reply({});

  await getInfluxToken();
  const queryApi = getInfluxClient().getQueryApi(INFLUX_ORG);

  // engine_hrs is a cumulative counter; runtime accrued in the window is
  // (last - first) per unit, so fetch both ends of the window.
  const [engineHrsFirstRows, engineHrsLastRows, faultRows] = await Promise.all([
    queryApi.collectRows(`
      from(bucket: "telemetry")
        |> range(start: ${safeStart})
        |> filter(fn: (r) => r._measurement == "telemetry" and r._field == "engine_hrs")
        |> group(columns: ["unit"])
        |> first()
    `),
    queryApi.collectRows(`
      from(bucket: "telemetry")
        |> range(start: ${safeStart})
        |> filter(fn: (r) => r._measurement == "telemetry" and r._field == "engine_hrs")
        |> group(columns: ["unit"])
        |> last()
    `),
    // Non-cleared fault onsets per unit (excludes fault-cleared events); see
    // reports-view.js faultCountFlux for why it counts `active`, not `fault`.
    queryApi.collectRows(faultCountFlux(safeStart)),
  ]);

  const seen = (rows) => filterUnits(access, scope, rows, (r) => r.unit);
  return reply({
    engineHrsFirstRows: seen(engineHrsFirstRows),
    engineHrsLastRows:  seen(engineHrsLastRows),
    faultRows:          seen(faultRows),
  });
}

// GET /fleet/releases — real OTA bundles available in S3 (for the Firmware tab)
async function handleGetReleases() {
  const res = await s3.send(new ListObjectsV2Command({
    Bucket: OTA_BUCKET,
    Prefix: 'releases/',
    Delimiter: '/',
  }));
  const prefixes = (res.CommonPrefixes || []).map((p) => p.Prefix);
  const { releases, latest } = parseReleases(prefixes);
  return resp(200, { releases, latest });
}

// ── Unit locations (Fleet map) ────────────────────────────────────────────────
// GET /fleet/locations — assigned locations of the units the caller can see. An
// admin also gets the fixed demo spots and who set each location.
async function handleListLocations(event, access) {
  const scope = await listScope(access);
  if (seesNothing(scope)) return resp(200, { locations: [] });
  const items = await scanAllPages((startKey) =>
    ddb.send(new ScanCommand({ TableName: LOCATIONS_TABLE, ExclusiveStartKey: startKey })));
  const locations = mergeLocations(filterUnits(access, scope, items, (i) => i.unit),
    access.all ? listDemoUnits() : []);
  return resp(200, {
    locations: access.all ? locations : locations.map(({ updated_by, ...rest }) => rest),
  });
}

// Shared guard for location writes: role, demo units. The refusal, or null.
function locationWriteRefusal(access, unit) {
  if (!canWrite(access.role, 'location'))
    return err(403, `role "${access.role}" not permitted to set unit locations`);
  if (isDemoUnit(unit)) return err(400, 'demo units have fixed demo locations');
  return null;
}

// Mirror an assigned location (or a clear) into the unit's shadow as
// desired.location, so the unit uses it for its forecast and time zone.
// Best-effort: the location is already saved. Only units on an image that
// reports reported.location back get it (see unitSupportsLocation); a unit that
// has never connected (no shadow yet), an older unit, or an IoT error means the
// unit isn't updated — the caller reports unit_synced:false.
async function syncLocationShadow(unit, value) {
  const thingName = `gobi-apu-${unit}`;
  try {
    const cur = await iotdata.send(new GetThingShadowCommand({ thingName }));
    const doc = JSON.parse(Buffer.from(cur.payload).toString('utf8'));
    const fw  = doc?.state?.reported?.firmware_version;
    if (!unitSupportsLocation(fw)) {
      console.warn(`location not sent to ${unit}: firmware ${fw || 'unknown'} < ${LOCATION_MIN_FW}`);
      return false;
    }
    const payload = JSON.stringify({ state: { desired: { location: locationShadowDesired(value) } } });
    await iotdata.send(new UpdateThingShadowCommand({ thingName, payload: Buffer.from(payload, 'utf8') }));
    return true;
  } catch (e) {
    console.warn(`location shadow sync failed for ${unit}: ${e.name || e.message}`);
    return false;
  }
}

// PATCH /fleet/units/{unit}/location — set or move a unit's assigned location
async function handleSetLocation(event, access, unit) {
  const refusal = locationWriteRefusal(access, unit);
  if (refusal) return refusal;
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }
  const v = validateLocation(body);
  if (!v.ok) return err(400, v.error);

  const item = {
    unit,
    lat: v.value.lat,
    lon: v.value.lon,
    updated_by: access.email,
    updated_at: Date.now(),
  };
  if (v.value.label) item.label = v.value.label;
  await ddb.send(new PutCommand({ TableName: LOCATIONS_TABLE, Item: item }));
  const unit_synced = await syncLocationShadow(unit, v.value);
  return resp(200, { location: { ...item, label: item.label || null, source: 'assigned' }, unit_synced });
}

// DELETE /fleet/units/{unit}/location — remove a unit's assigned location
async function handleClearLocation(event, access, unit) {
  const refusal = locationWriteRefusal(access, unit);
  if (refusal) return refusal;
  const res = await ddb.send(new DeleteCommand({
    TableName: LOCATIONS_TABLE,
    Key: { unit },
    ReturnValues: 'ALL_OLD',
  }));
  if (!res.Attributes) return err(404, 'no location set for this unit');
  const unit_synced = await syncLocationShadow(unit, null);
  return resp(200, { unit, cleared: true, unit_synced });
}

// ── Main handler ──────────────────────────────────────────────────────────────
// One handler for each route in ROUTE_RULES.
const HANDLERS = {
  'POST /auth/login':           handleLogin,
  'POST /auth/refresh':         handleRefresh,
  'POST /auth/forgot-password': handleForgotPassword,
  'POST /auth/reset-password':  handleResetPassword,

  'GET /fleet/units':                    handleListUnits,
  'GET /fleet/units/{unit}/latest':      handleGetLatest,
  'GET /fleet/units/{unit}/telemetry':   handleGetTelemetry,
  'GET /fleet/units/{unit}/faults':      handleGetFaults,
  'GET /fleet/units/{unit}/maintenance': handleGetMaintenance,
  'POST /fleet/units/{unit}/command':    handleCommand,
  'PATCH /fleet/units/{unit}/location':  handleSetLocation,
  'DELETE /fleet/units/{unit}/location': handleClearLocation,
  'PUT /fleet/units/{unit}/fleet':       handleAssignUnit,
  'GET /fleet/shadow':                   handleGetShadow,
  'POST /fleet/config':                  handleSetConfig,
  'POST /fleet/maintenance':             handleAddMaintenance,

  'GET /fleet/reports':   handleGetReports,
  'GET /fleet/locations': handleListLocations,
  'GET /fleet/releases':  handleGetReleases,
  'GET /fleet/fleets':    handleListFleets,
  'POST /fleet/fleets':   handleCreateFleet,

  'GET /fleet/users':                   handleListUsers,
  'POST /fleet/users':                  handleCreateUser,
  'PATCH /fleet/users/{email}':         handleUpdateUser,
  'DELETE /fleet/users/{email}':        handleDeleteUser,
  'POST /fleet/users/{email}/password': handleSetUserPassword,

  'GET /fleet/me/alerts': handleGetMyAlerts,
  'PUT /fleet/me/alerts': handlePutMyAlerts,
};

// Checks the request against its rule, then runs its handler. The unit check
// comes before the role check and everything in the handler, so a unit the
// caller can't see gets the same reply whether or not it exists.
async function dispatch(event) {
  const { routeKey } = event;
  const rule = Object.hasOwn(ROUTE_RULES, routeKey) ? ROUTE_RULES[routeKey] : null;
  if (rule?.public) return HANDLERS[routeKey](event);

  const claims = await authenticate(event);
  const access = await resolveAccess(claims.email, accessIo);
  if (!rule) return err(403, 'Route not allowed');

  let unit;
  if (rule.unit) {
    const requested = requestedUnit(rule.unit, event);
    if (requested.error) return err(400, requested.error);
    unit = requested.unit;
    if (!await canSeeUnit(access, unit, accessIo)) return err(404, 'Unit not found');
  }
  if (rule.roles && !rule.roles.includes(access.role))
    return err(403, `Role '${access.role}' cannot perform this action`);

  return HANDLERS[routeKey](event, access, unit);
}

// The daily EventBridge call that keeps this Lambda from going Inactive
// (terraform/keep_awake.tf). API Gateway sets the top level of its events itself
// and always adds a requestContext, so no request can look like this.
const KEEP_AWAKE_SOURCE = 'ecofleet.keep-awake';
const isKeepAwake = (event) =>
  event.source === KEEP_AWAKE_SOURCE && event.requestContext === undefined;

exports.handler = async (event) => {
  try {
    if (isKeepAwake(event)) return { ok: true };
    return await dispatch(event);
  } catch (e) {
    if (e instanceof ApiError) return err(e.status, e.message);
    console.error('Unhandled error:', e);
    return err(500, 'Internal server error');
  }
};

exports.HANDLERS = HANDLERS;
exports.accessIo = accessIo;
exports.identityFromIdToken = identityFromIdToken;
