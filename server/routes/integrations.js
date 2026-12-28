/* ── Zeffy payment webhook ──────────────────────────────────────────────────
 * Zeffy calls this when a payment completes. The callback body is treated as a
 * notification only — nothing in it is trusted. Authorisation comes from the
 * independent lookup in services/zeffy.js, made with the organisation's private
 * API key, which is what decides whether a membership is activated.
 *
 * Deliveries are retried by senders and can arrive more than once, so every
 * payment id is recorded once it has been acted on and a repeat is answered
 * without touching the membership again. Without that, a redelivery arriving
 * after a membership lapsed would silently reinstate it.
 * ──────────────────────────────────────────────────────────────────────────── */

const { verifyZeffySignature } = require('../services/zeffy');

const EVENT_KEY_PREFIX = 'zeffy_payment:';

function registerIntegrationRoutes(app, ctx) {
  const {
    zeffy, findUserByEmail, activateMembership, invalidateSessionUser,
    studentVerificationOk, portal, wixEvents, appBaseUrl, membershipRegistry, zeffyWebhookSecret,
  } = ctx;

  const eventKey = paymentId => `${EVENT_KEY_PREFIX}${paymentId}`;

  // Serialize imports within this service; the durable source identifier also
  // lets a retried delivery recover an event saved before its receipt.
  let wixQueue = Promise.resolve();
  app.post('/api/webhooks/wix-events', async (req, res) => {
    if (!wixEvents?.configured) return res.status(503).json({ error: 'Wix event sync is not configured.' });
    let result;
    try {
      result = wixEvents.process(req.body);
    } catch {
      return res.status(401).json({ error: 'Invalid Wix webhook.' });
    }
    if (result.ignored) return res.json({ ok: true, ignored: result.reason });
    const job = wixQueue.then(async () => {
      const key = 'wix_event_delivery:' + result.instanceId + ':' + result.deliveryId;
      const seen = await portal.getSetting(key, null);
      if (seen) return res.json({ ok: true, duplicate: true, eventId: seen.eventId });
      if (result.needsFetch) result = await wixEvents.getEvent(result);
      if (result.ignored) return res.json({ ok: true, ignored: result.reason });
      const event = { ...result.event, files: [] };
      // The current portal is display-only for events; keep Wix registration
      // unchanged unless a future explicitly enabled integration supports it.
      let eventId = await portal.findEventByWixEventId(event.wixEventId);
      const created = !eventId;
      if (created) eventId = await portal.createEvent(event);
      if (wixEvents.registrationLinkConfigured) {
        const url = new URL('/events.html', appBaseUrl);
        url.searchParams.set('wixEventId', event.wixEventId);
        await wixEvents.linkRegistration({ instanceId: result.instanceId, wixEventId: event.wixEventId, registrationUrl: url.href });
      }
      if (created) await portal.recordActivity({ type: 'event_created', actorName: 'NSPA', summary: 'New event: ' + event.title });
      await portal.setSetting(key, { eventId, at: new Date().toISOString() });
      return res.status(created ? 201 : 200).json({ ok: true, eventId, duplicate: !created });
    });
    wixQueue = job.catch(() => {});
    try { await job; } catch {
      console.error('Wix event sync failed');
      return res.status(502).json({ error: 'Could not import Wix event.' });
    }
  });

  app.post('/api/webhooks/zeffy', async (req, res) => {
    if (!zeffy.configured) return res.status(503).json({ error: 'Zeffy verification is not configured.' });
    // Registry intake must be signed. Legacy deployments can introduce the
    // secret before switching the registry on; no production settings changed.
    if (membershipRegistry && !zeffyWebhookSecret) return res.status(503).json({ error: 'Zeffy webhook signing is not configured.' });
    if (zeffyWebhookSecret && !verifyZeffySignature(req.rawBody, req.get?.('Zeffy-Signature'), zeffyWebhookSecret)) {
      return res.status(401).json({ error: 'Invalid Zeffy webhook signature.' });
    }
    try {
      const result = await zeffy.verifyCompletedWebhook(req.body);
      if (!result.ok) {
        if (result.ignored) return res.json({ ok: true, ignored: result.reason });
        return res.status(result.status || 400).json({ error: result.reason });
      }

      if (membershipRegistry) {
        const receipt = await membershipRegistry.capture(result);
        // Receipt is durable even when the member has not registered yet.
        // Avoid disclosing purchaser info in the public webhook response.
        return res.json({ ok: true, recorded: true, activated: receipt.state === 'applied' });
      }

      // Already acted on. Answer 200 so the sender stops retrying, and change
      // nothing — a second delivery must never extend a membership.
      const seen = await portal.getSetting(eventKey(result.id), null);
      if (seen) return res.json({ ok: true, duplicate: true, activated: !!seen.activated });

      const user = await findUserByEmail(result.email);
      if (!user) {
        // Do not acknowledge this as processed. Zeffy retries non-2xx webhook
        // deliveries, which gives a payer who used the direct checkout link a
        // chance to create their portal account without requiring an admin.
        console.warn(`Verified Zeffy payment ${result.id} has no matching portal account for ${result.email}.`);
        return res.status(409).json({ error: 'No portal account matches the payer email.', pendingAccountMatch: true });
      }
      if (user.subscriptionId === result.id) {
        // Recovery path for the narrow failure window where activation was
        // saved but recording the webhook event failed.
        await portal.setSetting(eventKey(result.id), {
          memberId: user.memberId,
          plan: result.plan,
          activated: true,
          recovered: true,
          at: new Date().toISOString(),
        });
        return res.json({ ok: true, duplicate: true, activated: true });
      }
      if (result.plan === 'student' && !(await studentVerificationOk(user.memberId))) {
        console.warn(`Verified Zeffy student payment ${result.id} does not have a verified student account.`);
        return res.json({ ok: true, activated: false, reason: 'student_not_verified' });
      }

      if (user.accountStatus === 'deactivated') {
        return res.status(409).json({ error: 'Account deactivated; staff review required.' });
      }
      const activated = await activateMembership(user.email, result.customerId, result.id);
      if (activated === false) return res.status(409).json({ error: 'Membership activation requires staff review.' });
      invalidateSessionUser(user.email);

      // Recorded after the fact: a failed activation must stay retryable.
      await portal.setSetting(eventKey(result.id), {
        memberId: user.memberId,
        plan: result.plan,
        activated: true,
        at: new Date().toISOString(),
      });

      return res.json({ ok: true, activated: true });
    } catch (error) {
      console.error('Zeffy webhook verification failed');
      return res.status(502).json({ error: 'Could not verify the Zeffy payment.' });
    }
  });
}

module.exports = { registerIntegrationRoutes, EVENT_KEY_PREFIX };
