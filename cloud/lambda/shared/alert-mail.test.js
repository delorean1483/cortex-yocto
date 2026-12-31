'use strict';
// Run: node cloud/lambda/shared/alert-mail.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  recipientsFrom, withFooter, sendAlert, sesEmailInput, centralTime, ALERT_FAILED,
} = require('./alert-mail');

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  [PASS] ${name}`); }
  catch (e) { failed++; console.error(`  [FAIL] ${name}: ${e.message}`); }
};

// The console.error lines logged while fn runs.
async function errorsDuring(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { await fn(); } finally { console.error = original; }
  return lines;
}

// Records every call; `reject` lists addresses whose sendEmail fails, and
// `fleets` maps each unit to the fleet it is in.
function fakeIo(users = [], reject = [], fleets = {}) {
  const calls = { scanUsers: 0, unitFleet: [], sendEmail: [], publish: [] };
  return {
    calls,
    io: {
      scanUsers: async () => { calls.scanUsers++; return users; },
      unitFleet: async (unit) => { calls.unitFleet.push(unit); return fleets[unit] ?? null; },
      sendEmail: async (m) => {
        calls.sendEmail.push(m);
        if (reject.includes(m.to)) throw new Error('MessageRejected');
      },
      publish: async (m) => { calls.publish.push(m); },
    },
  };
}

const CFG = { alertFrom: 'EcoFleet Alerts <alerts@goecofleet.com>', dashboardUrl: 'https://d' };
// An admin unless `extra` says otherwise, so every unit is theirs to see.
const optedIn = (email, extra = { role: 'admin' }) => ({ email, email_alerts: true, ...extra });

const PEOPLE = [
  optedIn('admin@x'),
  optedIn('fm-A@x', { role: 'fm', fleet_id: 'A' }),
  optedIn('maint-A@x', { role: 'maint', fleet_id: 'A' }),
  optedIn('eu-A1@x', { role: 'eu', fleet_id: 'A', units: ['A1'] }),
  optedIn('eu-A2@x', { role: 'eu', fleet_id: 'A', units: ['A2'] }),
  optedIn('fm-B@x', { role: 'fm', fleet_id: 'B' }),
  optedIn('norole@x', { fleet_id: 'A', units: ['A1'] }),
];
const FLEETS = { A1: 'A', B1: 'B', U1: null };

// The addresses one alert is emailed to.
async function sentTo(unit, io, calls) {
  await sendAlert({ unit, subject: 'S', text: 'T' }, io, CFG);
  return calls.sendEmail.map((m) => m.to);
}

(async () => {
  await check('recipientsFrom keeps only opted-in people', () => {
    assert.deepStrictEqual(recipientsFrom([
      optedIn('a@x'), { email: 'b@x', email_alerts: false, role: 'admin' }, { email: 'c@x', role: 'admin' },
      optedIn(''), optedIn('a@x'),
    ], 'A1', 'A'), ['a@x']);
  });

  for (const [unit, want] of [
    ['A1', ['admin@x', 'eu-A1@x', 'fm-A@x', 'maint-A@x']],
    ['B1', ['admin@x', 'fm-B@x']],
    ['U1', ['admin@x']],
  ]) {
    await check(`an alert for ${unit} goes only to the people who can see it`, async () => {
      const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
      assert.deepStrictEqual(await sentTo(unit, io, calls), want);
      assert.deepStrictEqual(calls.unitFleet, [unit]);
    });
  }

  await check('a failed fleet lookup emails admins only and logs it, without throwing', async () => {
    const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
    io.unitFleet = async () => { throw new Error('throttled'); };
    let to;
    const errors = await errorsDuring(async () => { to = await sentTo('A1', io, calls); });
    assert.deepStrictEqual(to, ['admin@x']);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].startsWith(ALERT_FAILED), errors[0]);
    assert.ok(errors[0].includes('A1') && errors[0].includes('throttled'), errors[0]);
  });

  await check('the users and the unit\'s fleet are read at the same time', async () => {
    const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
    let release;
    io.scanUsers = () => new Promise((resolve) => { release = () => resolve(PEOPLE); });
    const sending = sendAlert({ unit: 'A1', subject: 'S', text: 'T' }, io, CFG);
    await new Promise(setImmediate);
    const lookedUp = [...calls.unitFleet];
    release();
    await sending;
    assert.deepStrictEqual(lookedUp, ['A1']);
  });

  await check('a failed users scan rejects and emails nobody', async () => {
    const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
    io.scanUsers = async () => { throw new Error('scan failed'); };
    await assert.rejects(sendAlert({ unit: 'A1', subject: 'S', text: 'T' }, io, CFG), /scan failed/);
    assert.deepStrictEqual(calls.sendEmail, []);
  });

  // The fleet lookup fails last here, so it is still running when the scan fails.
  await check('both reads failing: the scan error, the fleet log line, nothing unhandled', async () => {
    const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
    io.scanUsers = async () => { throw new Error('scan failed'); };
    io.unitFleet = async () => { await new Promise(setImmediate); throw new Error('lookup failed'); };
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let errors;
    try {
      errors = await errorsDuring(async () => {
        await assert.rejects(sendAlert({ unit: 'A1', subject: 'S', text: 'T' }, io, CFG), /scan failed/);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally { process.off('unhandledRejection', onUnhandled); }
    assert.deepStrictEqual(unhandled, []);
    assert.deepStrictEqual(calls.sendEmail, []);
    assert.strictEqual(errors.length, 1, `logged: ${errors}`);
    assert.ok(errors[0].startsWith(ALERT_FAILED) && errors[0].includes('lookup failed'), errors[0]);
  });

  await check('an alert without a unit goes to admins only, with no fleet lookup', async () => {
    const { io, calls } = fakeIo(PEOPLE, [], FLEETS);
    assert.deepStrictEqual(await sentTo(undefined, io, calls), ['admin@x']);
    assert.deepStrictEqual(calls.unitFleet, []);
  });

  await check('empty alertFrom publishes once to SNS with the text unchanged', async () => {
    const { io, calls } = fakeIo([optedIn('a@x')]);
    const res = await sendAlert({ unit: 'A1', subject: 'S', text: 'T' }, io, { ...CFG, alertFrom: '' });
    assert.deepStrictEqual(calls.publish, [{ subject: 'S', text: 'T' }]);
    assert.strictEqual(calls.scanUsers, 0);
    assert.deepStrictEqual(calls.unitFleet, []);
    assert.deepStrictEqual(calls.sendEmail, []);
    assert.deepStrictEqual(res, { via: 'sns', sent: 1, failed: [] });
  });

  await check('with alertFrom, one email per opted-in person, with the footer', async () => {
    const { io, calls } = fakeIo([optedIn('b@x'), optedIn('a@x')]);
    const res = await sendAlert({ subject: 'S', text: 'T' }, io, CFG);
    assert.deepStrictEqual(calls.sendEmail, [
      { from: CFG.alertFrom, to: 'a@x', subject: 'S', text: withFooter('T', 'https://d') },
      { from: CFG.alertFrom, to: 'b@x', subject: 'S', text: withFooter('T', 'https://d') },
    ]);
    assert.deepStrictEqual(calls.publish, []);
    assert.deepStrictEqual(res, { via: 'ses', sent: 2, failed: [] });
  });

  await check('one rejected address does not stop the others', async () => {
    const { io, calls } = fakeIo([optedIn('bad@x'), optedIn('good@x')], ['bad@x']);
    let res;
    const errors = await errorsDuring(async () => { res = await sendAlert({ subject: 'S', text: 'T' }, io, CFG); });
    assert.strictEqual(calls.sendEmail.length, 2);
    assert.deepStrictEqual(res, { via: 'ses', sent: 1, failed: ['bad@x'] });
    assert.deepStrictEqual(errors, ['ALERT EMAIL FAILED: to bad@x: MessageRejected']);
  });

  // terraform/monitoring.tf counts log lines carrying this tag and alarms on
  // any; if the two drift apart the alarm silently stops firing.
  await check('the CloudWatch metric filter counts the same tag the code logs', () => {
    assert.strictEqual(ALERT_FAILED, 'ALERT EMAIL FAILED');
    const tf = fs.readFileSync(path.join(__dirname, '../../terraform/monitoring.tf'), 'utf8');
    const marker = tf.match(/alert_failed_marker\s*=\s*"([^"]*)"/);
    assert.ok(marker, 'alert_failed_marker not found in monitoring.tf');
    assert.strictEqual(marker[1], ALERT_FAILED);
    assert.match(tf, /pattern\s*=\s*"\\"\$\{local\.alert_failed_marker\}\\""/);
  });

  await check('nobody opted in sends nothing', async () => {
    const { io, calls } = fakeIo([{ email: 'a@x', email_alerts: false, role: 'admin' }]);
    const res = await sendAlert({ subject: 'S', text: 'T' }, io, CFG);
    assert.deepStrictEqual(calls.sendEmail, []);
    assert.deepStrictEqual(res, { via: 'ses', sent: 0, failed: [] });
  });

  await check('withFooter says why and how to turn alerts off', () => {
    assert.strictEqual(withFooter('T', 'https://d'),
      'T\n\n—\nYou get this because you turned on email alerts in EcoFleet.\nTurn them off: https://d');
  });

  // Every subject and footer has "—" (U+2014). SES assumes 7-bit ASCII unless a
  // charset is given, so without UTF-8 the per-person emails arrive garbled.
  await check('the SES request marks subject and body as UTF-8', () => {
    assert.deepStrictEqual(
      sesEmailInput({ from: CFG.alertFrom, to: 'a@x', subject: '[EcoFleet] Low battery — U: 11.42 V', text: 'T —' }),
      {
        FromEmailAddress: CFG.alertFrom,
        Destination: { ToAddresses: ['a@x'] },
        Content: { Simple: {
          Subject: { Data: '[EcoFleet] Low battery — U: 11.42 V', Charset: 'UTF-8' },
          Body: { Text: { Data: 'T —', Charset: 'UTF-8' } },
        } },
      });
  });

  await check('centralTime: US Central with the zone, plain space before AM/PM', () => {
    assert.strictEqual(centralTime(Date.UTC(2026, 9, 25, 6, 42)), 'Oct 25, 2026, 1:42 AM CDT');
    assert.strictEqual(centralTime(Date.UTC(2026, 11, 1, 18, 5)), 'Dec 1, 2026, 12:05 PM CST');
  });

  if (failed) { console.error(`alert-mail.test.js: ${failed} failed`); process.exit(1); }
  console.log('alert-mail.test.js: all checks passed');
})();
