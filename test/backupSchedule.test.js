const test = require('node:test');
const assert = require('node:assert/strict');
const { backupDay, createBackupDayStore, createDailyBackupRunner } = require('../server/services/backupSchedule');
const { createBackupService } = require('../server/services/backups');
const { registerBackupRoutes } = require('../server/routes/backups');

const duplicate = () => new Error('Supabase 409: {"code":"23505","message":"duplicate key value violates unique constraint"}');
function fakeRemote() {
  const rows = new Map();
  return {
    rows,
    eq: (column, value) => column + '=eq.' + value,
    async insert(table, row) {
      assert.equal(table, 'portal_settings');
      if (rows.has(row.key)) throw duplicate();
      rows.set(row.key, row.value);
      return [row];
    },
    async remove(table, query) {
      assert.equal(table, 'portal_settings');
      rows.delete(query.replace('key=eq.', ''));
    },
  };
}
function setup({ remote = fakeRemote(), last = null, result = { emailed: true } } = {}) {
  let date = new Date('2027-01-02T15:00:00Z');
  let count = 0;
  const portal = { getSetting: async () => last };
  const newRunner = () => createDailyBackupRunner({
    dayStore: createBackupDayStore({ portal, supabase: remote, useSupabase: true }),
    portal, now: () => date,
    runBackup: async opts => {
      assert.deepEqual(opts, { kind: 'core' });
      count++;
      return typeof result === 'function' ? result() : result;
    },
  });
  return { remote, newRunner, setDate: value => { date = new Date(value); }, count: () => count };
}

test('daily claim follows Atlantic midnight through winter and daylight saving time', () => {
  for (const [time, day] of [
    ['2027-01-02T03:59:59Z','2027-01-01'],
    ['2027-01-02T04:00:00Z','2027-01-02'],
    ['2027-07-02T02:59:59Z','2027-07-01'],
    ['2027-07-02T03:00:00Z','2027-07-02'],
  ]) assert.equal(backupDay(new Date(time)), day);
});

test('repeated checks and simulated server restarts produce one automatic backup per day', async () => {
  const h = setup();
  assert.equal((await h.newRunner()()).emailed, true);
  assert.equal((await h.newRunner()()).skipped, true);
  h.setDate('2027-01-03T03:59:00Z');
  assert.equal((await h.newRunner()()).skipped, true);
  assert.equal(h.count(), 1);
  h.setDate('2027-01-03T04:00:00Z');
  assert.equal((await h.newRunner()()).emailed, true);
  assert.equal(h.count(), 2);
});

test('overlapping workers use the unique database key so only one gets the claim', async () => {
  const h = setup();
  const results = await Promise.all(Array.from({ length: 10 }, () => h.newRunner()()));
  assert.equal(results.filter(result => result.emailed).length, 1);
  assert.equal(results.filter(result => result.skipped).length, 9);
  assert.equal(h.count(), 1);
});

test('a same-day successful emailed manual or legacy backup satisfies the daily goal', async () => {
  const h = setup({ last: { emailed: true, finishedAt: '2027-01-02T06:00:00Z' } });
  assert.equal((await h.newRunner()()).reason, 'backup already emailed today');
  assert.equal((await h.newRunner()()).skipped, true);
  assert.equal(h.count(), 0);
  h.setDate('2027-01-03T04:00:00Z');
  assert.equal((await h.newRunner()()).emailed, true);
});

test('prior-day, unemailed and invalid backup records do not suppress the daily backup', async () => {
  for (const last of [
    { emailed: true, finishedAt: '2027-01-02T03:59:59Z' },
    { emailed: false, finishedAt: '2027-01-02T05:00:00Z' },
    { emailed: true, finishedAt: 'invalid' },
  ]) assert.equal((await setup({ last }).newRunner()()).emailed, true);
});

test('a known pre-email backup failure releases the claim for a later retry', async () => {
  let attempt = 0;
  const h = setup({ result: () => ++attempt === 1 ? { error: 'disk error', safeToRetry: true } : { emailed: true } });
  assert.equal((await h.newRunner()()).error, 'disk error');
  assert.equal((await h.newRunner()()).emailed, true);
  assert.equal((await h.newRunner()()).skipped, true);
  assert.equal(h.count(), 2);
});

test('an uncertain delivery or email failure is not automatically repeated the same day', async () => {
  for (const result of [{ error: 'uncertain delivery', safeToRetry: false }, { emailed: false }]) {
    const h = setup({ result });
    await h.newRunner()();
    assert.equal((await h.newRunner()()).skipped, true);
    assert.equal(h.count(), 1);
  }
});

test('database failures are not mistaken for an already-taken backup or bypassed', async () => {
  const remote = fakeRemote();
  remote.insert = async () => { throw new Error('Supabase 503: database unavailable'); };
  const h = setup({ remote });
  assert.match((await h.newRunner()()).error, /database unavailable/);
  assert.equal(h.count(), 0);
});

test('a failed persisted last-backup lookup releases the claim, so the next check can retry', async () => {
  const remote = fakeRemote();
  let fail = true, runs = 0;
  const portal = { getSetting: async () => { if (fail) throw new Error('lookup failed'); return null; } };
  const runner = createDailyBackupRunner({
    dayStore: createBackupDayStore({ portal, supabase: remote, useSupabase: true }),
    portal, runBackup: async () => { runs++; return { emailed: true }; },
    now: () => new Date('2027-01-02T12:00:00Z'),
  });
  assert.match((await runner()).error, /lookup failed/);
  assert.equal(remote.rows.size, 0);
  fail = false;
  assert.equal((await runner()).emailed, true);
  assert.equal(runs, 1);
});

test('SQLite setting inserts share the same atomic claim semantics', async () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const makeStore = () => createBackupDayStore({ portal: { db }, useSupabase: false });
    assert.equal(await makeStore().claim('2027-01-02', '2027-01-02T12:00:00Z'), true);
    assert.equal(await makeStore().claim('2027-01-02', '2027-01-02T13:00:00Z'), false);
    assert.equal(await makeStore().claim('2027-01-03', '2027-01-03T12:00:00Z'), true);
    await makeStore().release('2027-01-02');
    assert.equal(await makeStore().claim('2027-01-02', '2027-01-02T13:00:00Z'), true);
  } finally { db.close(); }
});

test('manual core and full backup routes bypass the daily claim, retaining configured recipients', async () => {
  const remote = fakeRemote();
  let count = 0;
  const settings = new Map();
  const mails = [];
  const service = createBackupService({
    backup: {
      createSupabaseBackup: async ({kind}) => ({ name: kind + '-' + ++count + '.zip', path: '/mock.zip', bytes: 10 }),
      pruneBackups: async () => ({ removed: 0 }),
    },
    portal: { getSetting: async key => settings.get(key), setSetting: async (key, value) => settings.set(key, value) },
    supabase: remote, useSupabase: true, dataDir: '/mock', keep: 7,
    adminEmails: ['admin1@example.com','admin2@example.com'], emailMaxBytes: 100,
    sendMailAwaited: async mail => { mails.push(mail); return { sent: true }; },
    safely: async (_, fn) => fn(),
  });
  assert.equal((await service.runAutomaticBackup()).emailed, true);
  assert.equal((await service.runAutomaticBackup()).skipped, true);

  let handler;
  registerBackupRoutes({ get() {}, post(path, auth, fn) { assert.equal(path, '/api/admin/backups/run'); handler = fn; } }, {
    backupService: service, dataDir: '/mock', requireAdminApi() {}, emailConfigured: true,
  });
  for (const kind of ['core', 'full']) {
    let record;
    await handler({ body: { kind } }, { json(value) { record = value; } });
    assert.equal(record.ok, true);
    assert.equal(record.emailed, true);
  }
  assert.equal(count, 3);
  assert.equal(mails.length, 3);
  assert.ok(mails.every(mail => mail.to === 'admin1@example.com,admin2@example.com'));
  assert.equal((await service.runAutomaticBackup()).skipped, true);
  assert.equal(remote.rows.size, 1);
});
