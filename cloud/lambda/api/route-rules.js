'use strict';

// Who may call each route. api.js checks a request against this table before any
// handler runs, and refuses a route that isn't in it. The keys are API Gateway's
// route keys, the same as in cloud/terraform/api.tf.
//
//   public: true   no sign-in needed
//   unit:          where the request names its unit: 'path', 'query' or 'body'.
//                  The caller must be able to see that unit.
//   roles:         the roles that may call it. Without it, any signed-in person
//                  may; command, config and location check the role themselves,
//                  because it depends on what the request changes.
const ROUTE_RULES = {
  'POST /auth/login':           { public: true },
  'POST /auth/refresh':         { public: true },
  'POST /auth/forgot-password': { public: true },
  'POST /auth/reset-password':  { public: true },

  'GET /fleet/units':                    {},
  'GET /fleet/units/{unit}/latest':      { unit: 'path' },
  'GET /fleet/units/{unit}/telemetry':   { unit: 'path' },
  'GET /fleet/units/{unit}/faults':      { unit: 'path' },
  'GET /fleet/units/{unit}/maintenance': { unit: 'path' },
  'POST /fleet/units/{unit}/command':    { unit: 'path' },
  'PATCH /fleet/units/{unit}/location':  { unit: 'path' },
  'DELETE /fleet/units/{unit}/location': { unit: 'path' },
  'PUT /fleet/units/{unit}/fleet':       { unit: 'path', roles: ['admin'] },
  'GET /fleet/shadow':                   { unit: 'query' },
  'POST /fleet/config':                  { unit: 'body' },
  'POST /fleet/maintenance':             { unit: 'body', roles: ['admin', 'fm', 'maint'] },

  'GET /fleet/reports':   {},
  'GET /fleet/locations': {},
  'GET /fleet/releases':  {},
  'GET /fleet/fleets':    { roles: ['admin'] },
  'POST /fleet/fleets':   { roles: ['admin'] },

  'GET /fleet/users':                   { roles: ['admin', 'fm'] },
  'POST /fleet/users':                  { roles: ['admin'] },
  'PATCH /fleet/users/{email}':         { roles: ['admin'] },
  'DELETE /fleet/users/{email}':        { roles: ['admin'] },
  'POST /fleet/users/{email}/password': { roles: ['admin'] },

  'GET /fleet/me/alerts': {},
  'PUT /fleet/me/alerts': {},
};

const named = (unit, error) => (typeof unit === 'string' && unit ? { unit } : { error });

const UNIT_FROM = {
  path:  (event) => named(event.pathParameters?.unit, 'unit path parameter required'),
  query: (event) => named(event.queryStringParameters?.unit, 'unit query parameter required'),
  body:  (event) => {
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return { error: 'Invalid JSON' }; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid JSON' };
    return named(body.unit, 'unit required');
  },
};

// The unit a request names, exactly as sent -> { unit } or { error }. `source` is
// the rule's `unit`; one that isn't listed above throws.
const requestedUnit = (source, event) => UNIT_FROM[source](event);

module.exports = { ROUTE_RULES, requestedUnit };
