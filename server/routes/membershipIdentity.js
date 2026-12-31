const crypto = require('node:crypto');

function registerMembershipIdentityRoutes(app, { enabled, requireAuth, db, secret, mailer, mailFrom, invalidate }) {
  const hash = (memberId, code) => crypto.createHmac('sha256', secret)
    .update(JSON.stringify(['membership-identity-v1', memberId, code])).digest('hex');
  const generic = 'If your existing paid membership matches, a code has been sent to your account email. Check spam. If no code arrives, contact NSPA; do not pay again.';
  const guard = (req, res, next) => {
    if (!enabled || !mailer) return res.status(503).json({ error: 'Automatic verification is unavailable. Please contact NSPA.' });
    // Same-origin JSON only; cross-site HTML forms cannot trigger email.
    if (!req.is('application/json') || req.get('sec-fetch-site') === 'cross-site') return res.status(415).json({ error: 'Invalid request.' });
    next();
  };
  app.post('/api/membership-identity/send', requireAuth, guard, async (req, res) => {
    try {
      const code = String(crypto.randomInt(10000000, 100000000));
      const result = await db.rpc('issue_membership_identity_code', { p_member: req.user.memberId, p_hash: hash(req.user.memberId, code) });
      if (result?.state === 'issued') {
        await mailer.sendMail({ from: mailFrom, to: result.email,
          subject: 'Verify your existing NSPA membership',
          text: 'Your NSPA membership verification code is ' + code + '. It expires in 15 minutes. If you did not request it, ignore this message.' });
      }
      res.json({ message: generic });
    } catch {
      console.warn('Membership identity verification email failed.');
      res.status(503).json({ error: 'Verification is temporarily unavailable. Please contact NSPA if you have already paid.' });
    }
  });
  app.post('/api/membership-identity/confirm', requireAuth, guard, async (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!/^\d{8}$/.test(code)) return res.status(400).json({ error: 'Enter the eight-digit code.' });
    try {
      const result = await db.rpc('confirm_membership_identity_code', { p_member: req.user.memberId, p_hash: hash(req.user.memberId, code) });
      if (result?.state !== 'linked') return res.status(400).json({ error: 'Code invalid, expired or membership requires staff review. Contact NSPA if needed.' });
      invalidate(result.email);
      res.json({ ok: true });
    } catch {
      console.warn('Membership identity confirmation failed.');
      res.status(503).json({ error: 'Verification is temporarily unavailable. Please contact NSPA.' });
    }
  });
}

module.exports = { registerMembershipIdentityRoutes };
