const { membershipOffer } = require('../membershipExpiry');
const { createZeffyService } = require('../services/zeffy');
const { preparePayment } = require('../services/membershipRegistry');


// Temporary verification uses a separate credential, never the webhook/checkout key.
// Return only redacted diagnostics; do not log provider data or write to Supabase.
async function checkZeffyConnection({ apiKey, campaignId, fetchImpl = fetch }) {
  if (!apiKey || !campaignId) return { ok: false, reason: 'verification_not_configured' };
  let lastStatus = null;
  const readOnlyFetch = async (url, opts = {}) => {
    const target = new URL(url);
    if (target.origin !== 'https://api.zeffy.com' || !target.pathname.startsWith('/api/v1/payments')
      || (opts.method && opts.method !== 'GET')) throw new Error('invalid verification request');
    const response = await fetchImpl(url, {
      ...opts, method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    lastStatus = response.status;
    return response;
  };
  try {
    const params = new URLSearchParams({ campaign: campaignId, status: 'succeeded', limit: '1' });
    const response = await readOnlyFetch('https://api.zeffy.com/api/v1/payments?' + params, {
      headers: { Authorization: 'Bearer ' + apiKey.trim(), Accept: 'application/json' },
    });
    if (!response.ok) return { ok: false, providerStatus: response.status, reason: 'payment_list_rejected' };
    const data = await response.json();
    if (!Array.isArray(data.data)) return { ok: false, providerStatus: 200, reason: 'unexpected_list_schema' };
    const id = data.data[0]?.id;
    if (!id) return { ok: true, providerStatus: 200, paymentSampleFound: false };
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))
      return { ok: false, providerStatus: 200, reason: 'unexpected_payment_id' };
    const service = createZeffyService({ apiKey, campaigns: { regular: campaignId }, fetchImpl: readOnlyFetch });
    const result = await service.verifyCompletedWebhook({ type: 'payment.completed', data: { id } });
    return {
      ok: true, providerStatus: 200, paymentSampleFound: true,
      paymentVerified: result.ok === true,
      eligibleForAutomaticReview: result.ok === true && preparePayment(result, { auto: true }).p_candidate === true,
      // A review-only sample may be multi-member, refunded or incomplete.
      // No receipt, identity, amount, date or provider body is returned.
    };
  } catch {
    return { ok: false, providerStatus: lastStatus, reason: 'verification_request_failed' };
  }
}

function zeffyVerificationConfig(env = process.env) {
  if (env.APP_BASE_URL?.replace(/\/$/, '') !== 'https://nspa-portal-dev.onrender.com' ||
      env.MEMBERSHIP_REGISTRY_ENABLED !== 'on' ||
      env.MEMBERSHIP_REGISTRY_AUTO_RECONCILE !== 'off' ||
      env.ZEFFY_API_KEY || env.ZEFFY_WEBHOOK_SECRET) return null;
  const apiKey = (env.ZEFFY_VERIFICATION_KEY || '').trim();
  const campaignId = (env.ZEFFY_REGULAR_CAMPAIGN_ID || '').trim();
  return apiKey && campaignId ? { apiKey, campaignId } : null;
}

function csvValue(value) {
  const text = String(value == null ? '' : value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function sendCsv(res, fileName, headers, rows) {
  const csv = [
    headers.map(csvValue).join(','),
    ...rows.map(row => headers.map(header => csvValue(row[header])).join(',')),
  ].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(csv);
}

function registerAdminRoutes(app, ctx) {
  const {
    requireAdminApi,
    membershipRegistryEnabled = false,
    verifyMailer,
    mailer,
    mailFrom,
    listUsers,
    listProjects,
    isActiveMember,
    projectStatuses,
    zeffyStudentUrl,
    zeffyRegularUrl,
    zeffyConfigured,
    getMailStatus,
    portal,
    activateMembership,
    updateMembership,
  } = ctx;

  let verificationInFlight = false;
  app.get('/api/admin/zeffy-connection-check', requireAdminApi, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const config = zeffyVerificationConfig();
    if (!config) return res.status(503).json({ ok: false, reason: 'verification_disabled' });
    if (verificationInFlight) return res.status(429).json({ ok: false, reason: 'verification_in_progress' });
    verificationInFlight = true;
    try {
      const result = await checkZeffyConnection(config);
      res.status(result.ok ? 200 : 502).json(result);
    } finally { verificationInFlight = false; }
  });

  app.post('/api/admin/mail/test', requireAdminApi, async (req, res) => {
    const status = await verifyMailer();
    if (!status.configured) {
      return res.status(503).json({
        ...status,
        error: 'Email is not configured. Set MAILERSEND_API_KEY and MAIL_FROM in the environment, then restart.',
      });
    }
    if (!status.verified) {
      return res.status(502).json({
        ...status,
        error: `The mail provider rejected the connection: ${status.error}`,
      });
    }

    const to = String(req.body.to || req.user.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(400).json({ error: 'Give a valid recipient address to test with.', ...status });
    }
    try {
      const result = await mailer.sendMail({
        from: mailFrom,
        to,
        subject: 'NSPA test email',
        text: 'This is a test from the NSPA member portal. If you received it, claim alerts will be emailed.\n',
      });
      res.json({ ok: true, sentTo: to, providerId: (result && result.id) || null, ...status });
    } catch (error) {
      // mail.js has already scrubbed the API key out of this message.
      console.warn('admin mail test: send failed —', error.message);
      res.status(502).json({ ...status, error: `Could not send: ${error.message}` });
    }
  });

  app.get('/api/admin/members', requireAdminApi, async (req, res) => {
    try {
      const users = await listUsers();
      const activeMembers = users.filter(u => isActiveMember(u) && (u.accountStatus || 'active') !== 'deactivated').length;
      res.json({ total: users.length, activeMembers, membershipRegistryEnabled, users: users.map(user => ({
        ...user, membershipOffer: membershipOffer(user, { active: isActiveMember(user) && user.accountStatus !== 'deactivated' }),
      })) });
    } catch (error) {
      console.error('admin members:', error.message);
      res.status(500).json({ error: 'Could not load members.' });
    }
  });

  app.get('/api/admin/overview', requireAdminApi, async (req, res) => {
    try {
      const [users, projects] = await Promise.all([listUsers(), listProjects()]);
      const activeMembers = users.filter(u => isActiveMember(u) && (u.accountStatus || 'active') !== 'deactivated').length;
      const networkMembers = users.filter(u => (u.networkStatus || 'out') === 'joined').length;
      const archivedProjects = projects.filter(p => p.archived).length;
      const statusCounts = Object.fromEntries(projectStatuses.map(s => [s, 0]));
      for (const project of projects) {
        statusCounts[project.status || 'Pending'] = (statusCounts[project.status || 'Pending'] || 0) + 1;
      }

      res.json({
        members: { total: users.length, active: activeMembers, network: networkMembers },
        projects: { total: projects.length, archived: archivedProjects, statuses: statusCounts },
        paymentsEnabled: !!(zeffyStudentUrl && zeffyRegularUrl && zeffyConfigured),
        mail: getMailStatus(),
        claimWatch: await portal.getSetting('lastClaimWatch', null),
        eventsArchiveEnabled: !!(await portal.getSetting('eventsArchiveEnabled', false)),
      });
    } catch (error) {
      console.error('admin overview:', error.message);
      res.status(500).json({ error: 'Could not load admin overview.' });
    }
  });

  app.post('/api/admin/members/:memberId/status', requireAdminApi, async (req, res) => {
    try {
      const memberId = String(req.params.memberId);
      const action = String(req.body.action || '');
      const users = await listUsers();
      const user = users.find(u => u.memberId === memberId);
      if (!user) return res.status(404).json({ error: 'Member not found.' });

      if (action === 'activate' || action === 'renew') {
        if (membershipRegistryEnabled) return res.status(409).json({error: 'Record and allocate the payment in Membership Registry instead.'});
        if (user.accountStatus === 'deactivated') return res.status(409).json({ error: 'Restore the account before activating membership.' });
        if (action === 'renew' && !membershipOffer(user, { active: isActiveMember(user) }).canRenew) {
          return res.status(409).json({ error: 'This member is not eligible for an early renewal.' });
        }
        if (!(await activateMembership(user.email, '', '', { nspaActivation: true }))) {
          return res.status(409).json({ error: 'Membership could not be activated.' });
        }
      } else if (action === 'lapse') {
        await updateMembership(user.email, { membershipStatus: 'inactive', membershipExpiry: '' });
      } else if (action === 'deactivate') {
        await updateMembership(user.email, { accountStatus: 'deactivated', membershipStatus: 'inactive', networkStatus: 'out' });
      } else if (action === 'restore') {
        await updateMembership(user.email, { accountStatus: 'active' });
      } else {
        return res.status(400).json({ error: 'Unknown member action.' });
      }

      res.json({ ok: true });
    } catch (error) {
      console.error('admin member status:', error.message);
      res.status(500).json({ error: 'Could not update member.' });
    }
  });

  app.get('/api/admin/export/members.csv', requireAdminApi, async (req, res) => {
    try {
      const users = await listUsers();
      const headers = ['memberId', 'firstName', 'lastName', 'email', 'phone', 'membershipStatus', 'memberSince', 'membershipExpiry', 'accountStatus', 'networkStatus', 'studentStatus', 'studentEmail', 'studentInstitution'];
      sendCsv(res, 'nspa-members.csv', headers, users.map(u => ({
        ...u,
        studentStatus: (u.studentVerification || {}).status || 'none',
        studentEmail: (u.studentVerification || {}).schoolEmail || '',
        studentInstitution: (u.studentVerification || {}).institution || '',
      })));
    } catch (error) {
      console.error('export members:', error.message);
      res.status(500).json({ error: 'Could not export members.' });
    }
  });

  app.get('/api/admin/export/projects.csv', requireAdminApi, async (req, res) => {
    try {
      const projects = await listProjects();
      const headers = ['id', 'createdAt', 'memberId', 'firstName', 'lastName', 'email', 'title', 'operator', 'tenures', 'commodities', 'depositTypes', 'projectStage', 'status', 'archived'];
      sendCsv(res, 'nspa-projects.csv', headers, projects);
    } catch (error) {
      console.error('export projects:', error.message);
      res.status(500).json({ error: 'Could not export projects.' });
    }
  });
}

module.exports = { registerAdminRoutes, checkZeffyConnection, zeffyVerificationConfig };
