'use strict';

// Alert delivery shared by the ingest and fault-handler Lambdas. Symlinked into
// each Lambda's directory (the deploy zip follows the link). Its only require is
// unit-access.js, linked in beside it; every AWS call comes in through `io`.
//
//   io  = { scanUsers() -> users-table items,
//           unitFleet(unit) -> the fleet the unit is in now, or null,
//           sendEmail({ from, to, subject, text }),   // SES
//           publish({ subject, text }) }               // SNS alerts topic
//   cfg = { alertFrom, dashboardUrl }
//
// Until ALERT_FROM is set (goecofleet.com verified and the account out of the
// SES sandbox), alerts go to the SNS topic exactly as fault emails always have.
// Once it is set, each person who turned email alerts on and can see the unit
// (unit-access.js) gets their own copy.

const { normalizePerson, personCanSee } = require('./unit-access');

// Every log line about an alert email that may not have gone out starts with
// this tag. A CloudWatch metric filter counts those lines in both Lambdas'
// logs and alarms on any (terraform/monitoring.tf, alert_failed_marker).
const ALERT_FAILED = 'ALERT EMAIL FAILED';

function recipientsFrom(items, unit, unitFleetId) {
  const emails = (items || [])
    .filter((u) => u && u.email_alerts === true && typeof u.email === 'string' && u.email)
    .filter((u) => personCanSee(normalizePerson(u), unit, unitFleetId))
    .map((u) => u.email);
  return [...new Set(emails)].sort();
}

function withFooter(text, dashboardUrl) {
  return `${text}\n\n—\nYou get this because you turned on email alerts in EcoFleet.\nTurn them off: ${dashboardUrl}`;
}

// The unit's fleet, or null if it can't be told. With null only admins match, so
// a failed lookup still reaches them and nobody who might not see the unit.
async function fleetOf(unit, io) {
  if (!unit) return null;
  try {
    return await io.unitFleet(unit);
  } catch (e) {
    console.error(`${ALERT_FAILED}: fleet lookup for ${unit}, emailing admins only: ${e.message}`);
    return null;
  }
}

async function sendAlert({ unit, subject, text }, io, cfg) {
  if (!cfg.alertFrom) {
    await io.publish({ subject, text });
    return { via: 'sns', sent: 1, failed: [] };
  }
  // Both reads at once. Waiting for both, even when the scan fails, leaves
  // nothing running after this returns.
  const [users, fleet] = await Promise.allSettled([io.scanUsers(), fleetOf(unit, io)]);
  if (users.status === 'rejected') throw users.reason;
  const to = recipientsFrom(users.value, unit, fleet.value);
  const body = withFooter(text, cfg.dashboardUrl);
  const results = await Promise.allSettled(
    to.map((addr) => io.sendEmail({ from: cfg.alertFrom, to: addr, subject, text: body })),
  );
  const failed = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      failed.push(to[i]);
      console.error(`${ALERT_FAILED}: to ${to[i]}: ${r.reason && r.reason.message}`);
    }
  });
  return { via: 'ses', sent: to.length - failed.length, failed };
}

// SESv2 SendEmail input for one alert. Subjects and footers contain "—", and
// SES assumes 7-bit ASCII unless told otherwise, so both parts are UTF-8.
function sesEmailInput({ from, to, subject, text }) {
  return {
    FromEmailAddress: from,
    Destination: { ToAddresses: [to] },
    Content: { Simple: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: { Text: { Data: text, Charset: 'UTF-8' } },
    } },
  };
}

// "Oct 25, 2026, 1:42 AM CDT". Newer ICU puts U+202F before AM/PM; use a space.
function centralTime(ms) {
  return new Date(ms).toLocaleString('en-US', {
    timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).replace(/ /g, ' ');
}

module.exports = { recipientsFrom, withFooter, sendAlert, sesEmailInput, centralTime, ALERT_FAILED };
