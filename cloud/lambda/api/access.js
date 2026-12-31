'use strict';

// Who is calling the API and which units they can see. The rule itself is in
// unit-access.js, linked in beside this file; every AWS read comes in through `io`.
//
//   io = { getUser(email) -> the users-table item, or null,
//          getUnit(unit) -> the units-table item, or null,
//          listFleetUnits(fleetId) -> every { unit, fleet_id } row in the fleet,
//          listAllUnits() -> every { unit, fleet_id } row in the table }
//
// getUser and getUnit must be strongly consistent: they decide access. The list
// reads may lag behind a change, so they only build lists; to decide about one
// unit, call canSeeUnit. A read that fails rejects the call.

const { normalizePerson, personCanSee } = require('./unit-access');

// DynamoDB refuses a longer partition key, so no unit has a longer name.
const UNIT_NAME_MAX_BYTES = 2048;

const fleetIdOf = (item) => (item && item.fleet_id) || null;

async function resolveAccess(email, io) {
  const item = await io.getUser(email);
  const person = normalizePerson(item);
  return { email, ...person, all: person.role === 'admin', hasRecord: !!item };
}

async function canSeeUnit(access, unit, io) {
  if (Buffer.byteLength(unit) > UNIT_NAME_MAX_BYTES) return false;
  if (access.all) return true;
  return personCanSee(access, unit, fleetIdOf(await io.getUnit(unit)));
}

const assignedRows = (access, io) => Promise.all(
  [...access.assigned].map(async (unit) => ({ unit, fleet_id: fleetIdOf(await io.getUnit(unit)) })),
);

// The rows that could be in the person's list, before the rule is applied.
async function candidateRows(access, io) {
  if (access.all) return io.listAllUnits();
  if (!access.fleetId) return [];
  if (access.role === 'eu') return assignedRows(access, io);
  return io.listFleetUnits(access.fleetId);
}

// Map of unit -> fleet_id (null when unassigned).
async function visibleUnits(access, io) {
  const rows = await candidateRows(access, io);
  return new Map(rows
    .filter((r) => r.unit && personCanSee(access, r.unit, fleetIdOf(r)))
    .map((r) => [r.unit, fleetIdOf(r)]));
}

// Admins keep every row: a unit can report before it is in the table.
function filterUnits(access, visible, rows, unitOf) {
  return access.all ? rows : rows.filter((row) => visible.has(unitOf(row)));
}

module.exports = { resolveAccess, canSeeUnit, visibleUnits, filterUnits };
