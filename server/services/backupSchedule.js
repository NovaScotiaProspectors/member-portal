// A Nova Scotia calendar day, independent of Render's UTC clock and DST.
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Halifax', year: 'numeric', month: '2-digit', day: '2-digit',
});
function backupDay(date) {
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Claim the day in the existing durable settings table *before* taking a backup.
// The primary key makes this atomic across overlapping processes and restarts.
function createBackupDayStore({ portal, supabase, useSupabase }) {
  const keyFor = day => 'automaticBackup:' + day;
  return {
    async claim(day, claimedAt) {
      const key = keyFor(day);
      const value = { day, claimedAt };
      if (useSupabase) {
        try {
          await supabase.insert('portal_settings', { key, value });
          return true;
        } catch (error) {
          // PostgREST returns SQLSTATE 23505 on a primary-key conflict.
          if (/^Supabase 409:.*"code"\s*:\s*"23505"/s.test(error.message)) return false;
          throw error;
        }
      }
      return portal.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
        .run(key, JSON.stringify(value)).changes === 1;
    },
    async release(day) {
      const key = keyFor(day);
      if (useSupabase) await supabase.remove('portal_settings', supabase.eq('key', key));
      else portal.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    },
  };
}

function createDailyBackupRunner({ dayStore, portal, runBackup, now = () => new Date() }) {
  return async function runAutomaticBackup() {
    const date = now();
    const day = backupDay(date);
    let claimed = false;
    let backupStarted = false;
    try {
      if (!(await dayStore.claim(day, date.toISOString()))) return { skipped: true, reason: 'already claimed', day };
      claimed = true;

      // A successful emailed backup today (including an explicit manual backup
      // or one made before this change) already meets the daily backup goal.
      const last = await portal.getSetting('lastBackup', null);
      const lastTime = new Date(last?.finishedAt || '');
      if (last?.emailed && Number.isFinite(lastTime.getTime()) && backupDay(lastTime) === day) {
        console.log('automatic backup: already emailed today; skipping');
        return { skipped: true, reason: 'backup already emailed today', day };
      }

      backupStarted = true;
      const result = await runBackup({ kind: 'core' });
      // Retry only after a known pre-email failure. If delivery was attempted
      // or the process stopped unexpectedly, keep the claim to avoid duplicates.
      if (result.error && result.safeToRetry === true) await dayStore.release(day);
      return result;
    } catch (error) {
      if (claimed && !backupStarted) {
        try { await dayStore.release(day); } catch (releaseError) {
          console.error('automatic backup claim release failed:', releaseError.message);
        }
      }
      console.error('automatic backup:', error.message);
      return { error: error.message, day };
    }
  };
}

module.exports = { backupDay, createBackupDayStore, createDailyBackupRunner };
