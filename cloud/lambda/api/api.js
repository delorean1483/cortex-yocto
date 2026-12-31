'use strict';

const { SecretsManagerClient, GetSecretValueCommand }             = require('@aws-sdk/client-secrets-manager');
const { CognitoIdentityProviderClient, InitiateAuthCommand,
        ForgotPasswordCommand, ConfirmForgotPasswordCommand,
        AdminCreateUserCommand, AdminDeleteUserCommand,
        AdminSetUserPasswordCommand, ListUsersCommand }            = require('@aws-sdk/client-cognito-identity-provider');
const { IoTDataPlaneClient, GetThingShadowCommand,
        UpdateThingShadowCommand }                                  = require('@aws-sdk/client-iot-data-plane');
const { S3Client, ListObjectsV2Command }                           = require('@aws-sdk/client-s3');
const { DynamoDBClient }                                           = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, QueryCommand,
        GetCommand, DeleteCommand, UpdateCommand, ScanCommand }    = require('@aws-sdk/lib-dynamodb');
const { InfluxDB }                                                 = require('@influxdata/influxdb-client');
const jwt                                                          = require('jsonwebtoken');
const { randomUUID }                                               = require('crypto');
const { mapTelemetryRow }                                          = require('./telemetry-view');
const { linkView }                                                 = require('./link-view');
const { validateCommand, authorizeCommand, authorizeConfig, canWrite,
        MATRIX }                                                    = require('./permissions');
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
        typedEmail, FORGOT_SENT }                                   = require('./password-reset');

// ── Environment ───────────────────────────────────────────────────────────────
const REGION            = process.env.AWS_REGION || 'us-east-1';
const INFLUX_URL        = `http://${process.env.INFLUX_PRIVATE_IP}:8086`;
const INFLUX_ORG        = process.env.INFLUX_ORG || 'ecofleet';
const POOL_ID           = process.env.COGNITO_USER_POOL_ID;
const CLIENT_ID         = process.env.COGNITO_CLIENT_ID;
const MAINTENANCE_TABLE = process.env.MAINTENANCE_TABLE || 'ecofleet-prod-maintenance';
const USERS_TABLE       = process.env.USERS_TABLE       || 'ecofleet-prod-users';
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

// ── Auth middleware ───────────────────────────────────────────────────────────
async function authenticate(event) {
  const authHeader = (event.headers || {})['authorization'] ||
                     (event.headers || {})['Authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) throw Object.assign(new Error('Missing Bearer token'), { statusCode: 401 });

  const secret = await getJwtSecret();
  try {
    return jwt.verify(token, secret); // returns { email, role, sub, iat, exp }
  } catch (e) {
    throw Object.assign(new Error('Invalid or expired token'), { statusCode: 401 });
  }
}

function requireRole(claims, ...allowed) {
  if (!allowed.includes(claims.role)) {
    throw Object.assign(
      new Error(`Role '${claims.role}' cannot perform this action`),
      { statusCode: 403 }
    );
  }
}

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

// No record, or a role that isn't one of ours, is an end user. A failed read
// rejects, so nobody signs in with a guessed role.
async function storedRole(email) {
  const { Item } = await ddb.send(new GetCommand({
    TableName: USERS_TABLE, Key: { email }, ConsistentRead: true,
  }));
  return Object.hasOwn(MATRIX, Item?.role) ? Item.role : 'eu';
}

// The API's own token for the person Cognito just signed in (login or refresh).
async function issueToken(idToken) {
  const { email, verified } = identityFromIdToken(idToken);
  if (!verified) throw Object.assign(new Error('Email not verified'), { statusCode: 403 });
  const role   = await storedRole(email);
  const secret = await getJwtSecret();
  return jwt.sign({ email, sub: email, role }, secret, { expiresIn: JWT_EXPIRY });
}

// ── Route handlers ────────────────────────────────────────────────────────────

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

// GET /fleet/units
async function handleListUnits() {
  await getInfluxToken();
  const queryApi = getInfluxClient().getQueryApi(INFLUX_ORG);

  const rows  = await queryApi.collectRows(unitsFlux());
  const units = rows.map(r => r._value).filter(Boolean).sort();
  const all   = [
    ...units.map(u => ({ unit: u, demo: false })),
    ...listDemoUnits().map(u => ({ unit: u, demo: true })),
  ];
  return resp(200, { units: all });
}

// GET /fleet/units/{unit}/telemetry?start=-1h&limit=200      newest raw snapshots
// GET /fleet/units/{unit}/telemetry?start=-7d&every=1h       chart fields, one mean per bucket
async function handleGetTelemetry(event) {
  const unit  = (event.pathParameters || {}).unit;
  const qs    = event.queryStringParameters || {};
  const start = qs.start  || '-1h';
  const limit = clampLimit(qs.limit, 200, 1000);

  if (!unit) return err(400, 'unit path parameter required');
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
async function handleGetLatest(event) {
  const unit = (event.pathParameters || {}).unit;
  if (!unit) return err(400, 'unit path parameter required');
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
async function handleGetFaults(event) {
  const unit  = (event.pathParameters || {}).unit;
  const qs    = event.queryStringParameters || {};
  const start = qs.start || '-7d';
  const limit = clampLimit(qs.limit, 100, 500);

  if (!unit) return err(400, 'unit path parameter required');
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
async function handleGetShadow(event) {
  const qs   = event.queryStringParameters || {};
  const unit = qs.unit || '';
  if (!unit) return err(400, 'unit query parameter required');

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
// apu_command is a control action, NOT config: it must go through the
// role-authorized, demo-guarded POST /fleet/units/{unit}/command path
// (handleCommand). /fleet/config performs no role check or demo guard, so
// accepting apu_command here would let any authenticated user (including a
// read-only 'eu') crank the engine — deliberately excluded.
const ALLOWED_CONFIG_KEYS = new Set(['poll_interval_s', 'report_mode', 'firmware_target', 'reboot', 'clmt_setpoint_f', 'batt_setpoint_v']);

async function handleSetConfig(event, claims) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { unit, config } = body;
  if (!unit)   return err(400, 'unit required');
  if (!config || typeof config !== 'object') return err(400, 'config object required');

  const badKeys = Object.keys(config).filter(k => !ALLOWED_CONFIG_KEYS.has(k));
  if (badKeys.length) return err(400, `Unknown config key(s): ${badKeys.join(', ')}`);

  // Role-gate: /config writes the device shadow (firmware_target/reboot = OTA,
  // setpoints, cadence). Every implied action must be permitted for the role;
  // eu (read-only) is denied any config write. Mirrors handleCommand's authz.
  const authz = authorizeConfig(claims.role || 'eu', config);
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
async function handleCommand(event, claims) {
  const unit = (event.pathParameters || {}).unit;
  if (!unit) return err(400, 'unit path parameter required');
  if (isDemoUnit(unit)) return err(400, 'demo units cannot be controlled');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const v = validateCommand(body);
  if (!v.ok) return err(400, v.error);

  const authz = authorizeCommand(claims.role || 'eu', v.desired);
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
async function handleGetMaintenance(event) {
  const unit  = (event.pathParameters || {}).unit;
  const qs    = event.queryStringParameters || {};
  const limit = Math.min(parseInt(qs.limit || '20', 10), 100);

  if (!unit) return err(400, 'unit path parameter required');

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

async function handleAddMaintenance(event, claims) {
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { unit, type, notes, technician } = body;
  if (!unit) return err(400, 'unit required');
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
    technician: technician  || claims.email,
    created_by: claims.email,
  };

  await ddb.send(new PutCommand({ TableName: MAINTENANCE_TABLE, Item: record }));
  return resp(201, { record });
}

// ── User management ───────────────────────────────────────────────────────────

// GET /fleet/users  (admin, fm)
async function handleListUsers(claims) {
  requireRole(claims, 'admin', 'fm');

  const cognitoRes = await cognito.send(new ListUsersCommand({
    UserPoolId:      POOL_ID,
    Limit:           60,
    AttributesToGet: ['email'],
  }));

  const cognitoEmails = (cognitoRes.Users || []).map(u => {
    const emailAttr = (u.Attributes || []).find(a => a.Name === 'email');
    return { email: emailAttr?.Value || '', status: u.UserStatus, created: u.UserCreateDate };
  }).filter(u => u.email);

  const roleMap = {};
  try {
    const scanRes = await ddb.send(new ScanCommand({ TableName: USERS_TABLE }));
    (scanRes.Items || []).forEach(item => { roleMap[item.email] = item.role; });
  } catch { /* non-fatal */ }

  const users = cognitoEmails.map(u => ({ ...u, role: roleMap[u.email] || 'eu' }));
  return resp(200, { count: users.length, users });
}

// POST /fleet/users  (admin only)
async function handleCreateUser(event, claims) {
  requireRole(claims, 'admin');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { email, role, password } = body;
  if (!email)    return err(400, 'email required');
  if (!password) return err(400, 'password required');
  if (!['admin', 'fm', 'maint', 'eu'].includes(role || ''))
    return err(400, 'role must be one of: admin, fm, maint, eu');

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
    throw e;
  }

  // Make permanent so no FORCE_CHANGE_PASSWORD challenge on first login
  await cognito.send(new AdminSetUserPasswordCommand({
    UserPoolId: POOL_ID,
    Username:   email,
    Password:   password,
    Permanent:  true,
  }));

  await ddb.send(new PutCommand({
    TableName: USERS_TABLE,
    Item: { email, role, created_by: claims.email, created_at: Date.now() },
  }));

  return resp(201, { email, role, message: 'User created.' });
}

// POST /fleet/users/{email}/password  (admin only) — set someone's password
async function handleSetUserPassword(event, claims) {
  requireRole(claims, 'admin');

  const email = decodeURIComponent((event.pathParameters || {}).email || '');
  if (!email) return err(400, 'email path parameter required');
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
  return resp(200, { email, message: 'Password updated.' });
}

// DELETE /fleet/users/{email}  (admin only)
async function handleDeleteUser(event, claims) {
  requireRole(claims, 'admin');

  const email = decodeURIComponent((event.pathParameters || {}).email || '');
  if (!email) return err(400, 'email path parameter required');
  if (email === claims.email) return err(400, 'Cannot delete your own account');

  try {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: POOL_ID, Username: email }));
  } catch (e) {
    if (e.name === 'UserNotFoundException') return err(404, 'User not found');
    throw e;
  }

  await ddb.send(new DeleteCommand({ TableName: USERS_TABLE, Key: { email } }));
  return resp(200, { email, message: 'User deleted.' });
}

// PATCH /fleet/users/{email}  (admin only)
async function handleUpdateUser(event, claims) {
  requireRole(claims, 'admin');

  const email = decodeURIComponent((event.pathParameters || {}).email || '');
  if (!email) return err(400, 'email path parameter required');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }

  const { role } = body;
  if (!['admin', 'fm', 'maint', 'eu'].includes(role || ''))
    return err(400, 'role must be one of: admin, fm, maint, eu');

  await ddb.send(new UpdateCommand({
    TableName:                 USERS_TABLE,
    Key:                       { email },
    UpdateExpression:          'SET #r = :role',
    ExpressionAttributeNames:  { '#r': 'role' },
    ExpressionAttributeValues: { ':role': role },
  }));

  return resp(200, { email, role, message: 'Role updated.' });
}

// ── Own email-alerts preference (any role; always the caller's own email) ────

// GET /fleet/me/alerts — off unless the person turned it on
async function handleGetMyAlerts(claims) {
  const r = await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { email: claims.email } }));
  return resp(200, { email: claims.email, email_alerts: r.Item?.email_alerts === true });
}

// PUT /fleet/me/alerts  { email_alerts: boolean }
// Sets only this attribute, on a record an admin has already made.
async function handlePutMyAlerts(event, claims) {
  const parsed = parseAlertsBody(event.body);
  if (parsed.error) return err(400, parsed.error);
  try {
    await ddb.send(new UpdateCommand({
      TableName:                 USERS_TABLE,
      Key:                       { email: claims.email },
      UpdateExpression:          'SET #a = :on',
      ConditionExpression:       'attribute_exists(email)',
      ExpressionAttributeNames:  { '#a': 'email_alerts' },
      ExpressionAttributeValues: { ':on': parsed.email_alerts },
    }));
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return err(403, 'Your account has no access yet');
    throw e;
  }
  return resp(200, { email: claims.email, email_alerts: parsed.email_alerts });
}

// ── Reports ───────────────────────────────────────────────────────────────────

// GET /fleet/reports?start=-7d
async function handleGetReports(event) {
  const qs        = event.queryStringParameters || {};
  const start     = qs.start || '-7d';
  const safeStart = start.replace(/[^-0-9a-z]/gi, '');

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

  const report = buildReports({ engineHrsFirstRows, engineHrsLastRows, faultRows });
  return resp(200, { start: safeStart, generated_at: Date.now(), ...report });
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
// GET /fleet/locations — assigned locations for every unit (+ fixed demo spots)
async function handleListLocations() {
  const items = await scanAllPages((startKey) =>
    ddb.send(new ScanCommand({ TableName: LOCATIONS_TABLE, ExclusiveStartKey: startKey })));
  return resp(200, { locations: mergeLocations(items, listDemoUnits()) });
}

// Shared guard for location writes: path param, role, demo units.
function locationWriteGuard(event, claims) {
  const unit = (event.pathParameters || {}).unit;
  if (!unit) return { error: err(400, 'unit path parameter required') };
  if (!canWrite(claims.role || 'eu', 'location'))
    return { error: err(403, `role "${claims.role || 'eu'}" not permitted to set unit locations`) };
  if (isDemoUnit(unit)) return { error: err(400, 'demo units have fixed demo locations') };
  return { unit };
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
async function handleSetLocation(event, claims) {
  const g = locationWriteGuard(event, claims);
  if (g.error) return g.error;
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return err(400, 'Invalid JSON'); }
  const v = validateLocation(body);
  if (!v.ok) return err(400, v.error);

  const item = {
    unit: g.unit,
    lat: v.value.lat,
    lon: v.value.lon,
    updated_by: claims.email || null,
    updated_at: Date.now(),
  };
  if (v.value.label) item.label = v.value.label;
  await ddb.send(new PutCommand({ TableName: LOCATIONS_TABLE, Item: item }));
  const unit_synced = await syncLocationShadow(g.unit, v.value);
  return resp(200, { location: { ...item, label: item.label || null, source: 'assigned' }, unit_synced });
}

// DELETE /fleet/units/{unit}/location — remove a unit's assigned location
async function handleClearLocation(event, claims) {
  const g = locationWriteGuard(event, claims);
  if (g.error) return g.error;
  const res = await ddb.send(new DeleteCommand({
    TableName: LOCATIONS_TABLE,
    Key: { unit: g.unit },
    ReturnValues: 'ALL_OLD',
  }));
  if (!res.Attributes) return err(404, 'no location set for this unit');
  const unit_synced = await syncLocationShadow(g.unit, null);
  return resp(200, { unit: g.unit, cleared: true, unit_synced });
}

// ── Main handler ──────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  const method = event.requestContext?.http?.method || event.httpMethod || '';
  const path   = event.requestContext?.http?.path   || event.path       || '';

  try {
    // Public routes
    if (method === 'POST' && path.endsWith('/auth/login'))   return await handleLogin(event);
    if (method === 'POST' && path.endsWith('/auth/refresh')) return await handleRefresh(event);
    if (method === 'POST' && path.endsWith('/auth/forgot-password')) return await handleForgotPassword(event);
    if (method === 'POST' && path.endsWith('/auth/reset-password'))  return await handleResetPassword(event);

    // Protected routes
    const claims = await authenticate(event);

    if (path.endsWith('/fleet/me/alerts')) {
      if (method === 'GET') return await handleGetMyAlerts(claims);
      if (method === 'PUT') return await handlePutMyAlerts(event, claims);
    }
    if (method === 'GET'  && path.endsWith('/fleet/units'))    return await handleListUnits();
    if (method === 'GET'  && path.endsWith('/fleet/shadow'))   return await handleGetShadow(event);
    if (method === 'POST' && path.endsWith('/fleet/config'))   return await handleSetConfig(event, claims);
    if (method === 'POST' && path.endsWith('/fleet/maintenance')) return await handleAddMaintenance(event, claims);
    if (method === 'GET'  && path.endsWith('/fleet/users'))    return await handleListUsers(claims);
    if (method === 'POST' && path.endsWith('/fleet/users'))    return await handleCreateUser(event, claims);
    if (method === 'GET'  && path.endsWith('/fleet/reports'))  return await handleGetReports(event);
    if (method === 'GET'  && path.endsWith('/fleet/releases')) return await handleGetReleases();
    if (method === 'GET'  && path.endsWith('/fleet/locations')) return await handleListLocations();

    if (path.includes('/fleet/units/')) {
      if (path.endsWith('/location')) {
        if (method === 'PATCH')  return await handleSetLocation(event, claims);
        if (method === 'DELETE') return await handleClearLocation(event, claims);
      }
      if (path.endsWith('/latest'))       return await handleGetLatest(event);
      if (path.endsWith('/telemetry'))    return await handleGetTelemetry(event);
      if (path.endsWith('/faults'))       return await handleGetFaults(event);
      if (path.endsWith('/maintenance'))  return await handleGetMaintenance(event);
      if (method === 'POST' && path.endsWith('/command')) return await handleCommand(event, claims);
    }

    if (path.includes('/fleet/users/')) {
      if (method === 'POST' && path.endsWith('/password')) return await handleSetUserPassword(event, claims);
      if (method === 'DELETE') return await handleDeleteUser(event, claims);
      if (method === 'PATCH')  return await handleUpdateUser(event, claims);
    }

    return err(404, `No route for ${method} ${path}`);

  } catch (e) {
    if (e.statusCode) return err(e.statusCode, e.message);
    console.error('Unhandled error:', e);
    return err(500, 'Internal server error');
  }
};

exports.identityFromIdToken = identityFromIdToken;
