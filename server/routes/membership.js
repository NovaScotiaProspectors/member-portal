const crypto = require('crypto');
const { membershipOffer } = require('../membershipExpiry');

const MAX_CODE_ATTEMPTS = 5;
const CODE_TTL = 15 * 60 * 1000;
const hashParts = value => {
  const match = /^([a-f0-9]{64})(?::([0-5]))?$/.exec(String(value || ''));
  return match ? { hash: match[1], attempts: Number(match[2] || 0) } : null;
};

function registerMembershipRoutes(app, ctx) {
  const {
    requireAuth,
    reconcileRegistryAccount,
    registryCheckoutHold,
    portal,
    mailer,
    mailFrom,
    normalizeEmail,
    emailDomain,
    studentDomainAllowed,
    hashStudentCode,
    publicStudentVerification,
    clampText,
    studentVerificationOk,
    zeffyStudentUrl,
    zeffyRegularUrl,
    studentEmailDomains,
  } = ctx;

  // Serialize requests for one account in this process; conditional database
  // updates also prevent concurrent confirmations from accepting an old code.
  const busy = new Set();
  function studentRequest(handler) {
    return async (req, res) => {
      const id = String(req.user.memberId);
      if (busy.has(id)) return res.status(429).json({ error: 'A verification request is already running. Please wait.' });
      busy.add(id);
      try { return await handler(req, res); } finally { busy.delete(id); }
    };
  }

  app.get('/api/student-verification', requireAuth, async (req, res) => {
    res.json({
      verification: publicStudentVerification(await portal.getStudentVerification(req.user.memberId)),
      allowedDomainsConfigured: studentEmailDomains.length > 0,
    });
  });

  app.post('/api/student-verification/send', requireAuth, studentRequest(async (req, res) => {
    let phase = 'lookup';
    try {
      if (!mailer || !mailFrom) {
        return res.status(503).json({ error: 'Student email verification is temporarily unavailable. Please contact NSPA for assistance.' });
      }

      const schoolEmail = normalizeEmail(req.body.schoolEmail);
      const institution = clampText(req.body.institution, 120);
      const domain = emailDomain(schoolEmail);
      if (!institution) return res.status(400).json({ error: 'School or institution name is required.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(schoolEmail)) {
        return res.status(400).json({ error: 'A valid school email is required.' });
      }
      if (!studentEmailDomains.length) return res.status(503).json({ error: 'Student verification is not configured. Please contact NSPA for assistance.' });
      if (!studentDomainAllowed(domain)) {
        return res.status(400).json({ error: 'That school email domain is not enabled for student verification.' });
      }

      const existing = await portal.getStudentVerification(req.user.memberId);
      if (existing?.status === 'verified' && studentDomainAllowed(existing.emailDomain || emailDomain(existing.schoolEmail))) {
        return res.json({ ok: true, alreadyVerified: true, verification: publicStudentVerification(existing) });
      }
      if (existing && existing.requestedAt && Date.now() - new Date(existing.requestedAt).getTime() < 60 * 1000) {
        return res.status(429).json({ error: 'Wait a minute before requesting another code.' });
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(Date.now() + CODE_TTL).toISOString();
      phase = 'store';
      const record = await portal.saveStudentVerification({
        memberId: req.user.memberId,
        institution,
        schoolEmail,
        emailDomain: domain,
        codeHash: hashStudentCode(req.user.memberId, schoolEmail, code),
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt,
        verifiedAt: null,
      });

      phase = 'mail';
      await mailer.sendMail({
        from: mailFrom,
        to: schoolEmail,
        subject: 'NSPA student membership verification code',
        text:
          `Your NSPA student membership verification code is ${code}.\n\n` +
          `It expires in 15 minutes. If you did not request this, ignore this email.\n`,
      });

      res.json({ ok: true, verification: publicStudentVerification(record), expiresAt });
    } catch (error) {
      // Do not log recipient addresses, verification codes or provider payloads.
      console.error('student verification send:', phase, error.status || error.code || 'failed');
      res.status(phase === 'mail' ? 502 : 503).json({ error: phase === 'mail'
        ? 'The email provider could not send your code. Please wait a minute and retry, or contact NSPA.'
        : 'Could not save your verification request. Please try again or contact NSPA.' });
    }
  }));

  app.post('/api/student-verification/confirm', requireAuth, studentRequest(async (req, res) => {
    try {
      const code = String(req.body.code || '').trim();
      const record = await portal.getStudentVerification(req.user.memberId);
      if (!record || record.status !== 'pending') {
        return res.status(400).json({ error: 'Request a verification code first.' });
      }
      if (!/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Enter the 6-digit code.' });
      }
      if (!record.expiresAt || !Number.isFinite(Date.parse(record.expiresAt)) || Date.now() >= Date.parse(record.expiresAt)) {
        return res.status(400).json({ error: 'That code has expired. Request a new one.' });
      }
      if (!studentDomainAllowed(record.emailDomain || emailDomain(record.schoolEmail))) {
        return res.status(403).json({ error: 'This school domain is not currently approved. Contact NSPA.' });
      }
      const parts = hashParts(record.codeHash);
      if (!parts || parts.attempts >= MAX_CODE_ATTEMPTS) {
        return res.status(429).json({ error: 'Too many attempts. Request a new code.' });
      }
      const candidate = hashStudentCode(req.user.memberId, record.schoolEmail, code);
      if (!crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(parts.hash, 'hex'))) {
        const changed = await portal.updateStudentCode(req.user.memberId, record.codeHash, record.requestedAt, `${parts.hash}:${parts.attempts + 1}`);
        if (!changed) return res.status(409).json({ error: 'Verification changed. Request a new code or try again.' });
        return res.status(400).json({ error: parts.attempts + 1 >= MAX_CODE_ATTEMPTS
          ? 'Too many attempts. Request a new code.' : 'Incorrect verification code.' });
      }

      const verified = await portal.confirmStudentVerification(req.user.memberId, record.codeHash, record.requestedAt);
      if (!verified) return res.status(409).json({ error: 'Verification changed. Please try again.' });
      if (reconcileRegistryAccount) await reconcileRegistryAccount(req.user);
      res.json({ ok: true, verification: publicStudentVerification(verified) });
    } catch (error) {
      console.error('student verification confirm:', error.status || error.code || 'failed');
      res.status(500).json({ error: 'Could not verify student email.' });
    }
  }));

  app.post('/api/checkout', requireAuth, async (req, res) => {
    try {
      const plan = String(req.body.plan || '').toLowerCase();
      const expiry = req.user.membershipExpiry ? new Date(req.user.membershipExpiry) : null;
      const active = req.user.membershipStatus === 'active' && (!expiry || !Number.isFinite(expiry.getTime()) || expiry > new Date());
      if (active && !membershipOffer(req.user, { active }).canRenew) {
        return res.status(409).json({ error: 'Your membership is already active for the available membership year.' });
      }
      if (registryCheckoutHold && await registryCheckoutHold(req.user)) {
        return res.status(409).json({ error: 'Your membership or payment needs review. Please do not pay again; contact NSPA if your access is not yet active.' });
      }
      const plans = {
        student: { url: zeffyStudentUrl, label: 'Student Member', price: 'CA$15' },
        regular: { url: zeffyRegularUrl, label: 'Regular Member', price: 'CA$35' },
      };
      const selected = plans[plan];
      if (!selected) {
        return res.status(400).json({ error: 'Choose Student Member or Regular Member.' });
      }
      if (!selected.url) {
        return res.status(503).json({ error: `Zeffy ${selected.label} checkout is not configured yet.` });
      }
      if (plan === 'student' && !(await studentVerificationOk(req.user.memberId))) {
        return res.status(403).json({ error: 'Verify your school email before choosing Student Member.' });
      }

      res.json({ url: selected.url, plan, label: selected.label, price: selected.price });
    } catch (error) {
      console.error('checkout:', error.message);
      res.status(500).json({ error: 'Could not start checkout.' });
    }
  });
}

module.exports = { registerMembershipRoutes };
