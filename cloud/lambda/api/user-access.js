'use strict';

// What an admin may give someone: one role, the fleet it covers and, for an end
// user, the units. The rule for what each role then sees is in unit-access.js.

const { ROLES } = require('./unit-access');

// The boards' own rule for a unit name (identity.c).
const UNIT_NAME = /^[A-Z][A-Z0-9-]{0,23}$/;
const FLEET_ID = /^[A-Z0-9][A-Z0-9-]{1,63}$/;
const isUnitName = (v) => typeof v === 'string' && UNIT_NAME.test(v);
const isFleetId = (v) => typeof v === 'string' && FLEET_ID.test(v);

// A person's access after `patch` ({ role, fleet_id, units }, any of them left
// out) is applied to `current`, their users-table item or null. A field that
// isn't sent keeps its stored value, and the result is validated as a whole.
//   -> { ok: true, next: { role, fleet_id, units } } or { ok: false, error }
//
//   fleetExists(fleetId) -> boolean; unitFleet(unit) -> its fleet_id, or null
//
// Both must be strongly consistent. One that fails rejects the call.
async function planUserAccess(current, patch, { fleetExists, unitFleet }) {
  const refuse = (error) => ({ ok: false, error });
  const valueOf = (field) => (patch[field] !== undefined ? patch[field] : current?.[field]);

  const role = valueOf('role');
  if (!ROLES.includes(role)) return refuse(`role must be one of: ${ROLES.join(', ')}`);
  if (patch.units !== undefined && role !== 'eu') return refuse('units can only be set for role eu');
  if (role === 'admin') return { ok: true, next: { role, fleet_id: null, units: [] } };

  const fleetId = valueOf('fleet_id');
  if (!fleetId) return refuse(`role ${role} needs a fleet`);
  if (!isFleetId(fleetId) || !await fleetExists(fleetId)) return refuse('Unknown fleet');
  if (role !== 'eu') return { ok: true, next: { role, fleet_id: fleetId, units: [] } };

  const sent = valueOf('units');
  if (sent !== undefined && !Array.isArray(sent)) return refuse('units must be a list');
  const units = [...new Set(sent)];
  const misnamed = units.find((unit) => !isUnitName(unit));
  if (misnamed !== undefined) return refuse(`Not a unit name: ${JSON.stringify(misnamed)}`);
  const fleets = await Promise.all(units.map(unitFleet));
  const outside = units.filter((_, i) => fleets[i] !== fleetId);
  if (outside.length) return refuse(`Not in fleet ${fleetId}: ${outside.join(', ')}`);
  return { ok: true, next: { role, fleet_id: fleetId, units } };
}

module.exports = { planUserAccess, isUnitName, isFleetId };
