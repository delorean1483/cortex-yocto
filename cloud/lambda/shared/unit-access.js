'use strict';

// Who can see a unit: one rule for the API and the alert Lambdas. Symlinked into
// each Lambda's directory (the deploy zip follows the link), so it has no
// requires of its own.
//
// An admin sees every unit. A fleet manager ('fm') or maintenance ('maint')
// sees the units in their own fleet. An end user ('eu') sees the units assigned
// to them that are still in their own fleet. Anything else is denied.

const ROLES = ['admin', 'fm', 'maint', 'eu'];

const textOrNull = (v) => (typeof v === 'string' && v ? v : null);

// A users-table item (or none) -> { role, fleetId, assigned }. No record or an
// unknown role is an end user with no units.
function normalizePerson(item) {
  const known = !!item && ROLES.includes(item.role);
  const units = known && Array.isArray(item.units) ? item.units : [];
  return {
    role: known ? item.role : 'eu',
    fleetId: textOrNull(item && item.fleet_id),
    assigned: new Set(units.filter(textOrNull)),
  };
}

// `person` comes from normalizePerson; `unitFleetId` is the fleet the unit is in
// now, or null.
function personCanSee(person, unit, unitFleetId) {
  if (person.role === 'admin') return true;
  // A person with no fleet must not match a unit with no fleet.
  if (!person.fleetId || person.fleetId !== unitFleetId) return false;
  if (person.role === 'fm' || person.role === 'maint') return true;
  return person.role === 'eu' && person.assigned.has(unit);
}

module.exports = { ROLES, normalizePerson, personCanSee };
