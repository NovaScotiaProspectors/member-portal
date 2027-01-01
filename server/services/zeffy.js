const crypto = require('node:crypto');
const ZEFFY_API_BASE = 'https://api.zeffy.com/api/v1';

const text = value => String(value == null ? '' : value).trim();

function webhookEvent(body) {
  const event = body && body.event;
  return text(body && (
    body.type || body.eventType || body.event_type ||
    (event && typeof event === 'object' ? event.type : event)
  ));
}

function webhookPayment(body) {
  if (!body || typeof body !== 'object') return {};
  if (body.payment && typeof body.payment === 'object') return body.payment;
  if (body.data && body.data.payment && typeof body.data.payment === 'object') return body.data.payment;
  if (body.data && typeof body.data === 'object') return body.data;
  return {};
}

function paymentId(payment) {
  return text(payment && (payment.id || payment.paymentId || payment.payment_id));
}

function paymentEmail(payment) {
  const contact = payment && [payment.buyer, payment.contact, payment.customer].find(value => value && typeof value === 'object') || {};
  return text(
    (contact && (contact.email || contact.emailAddress || contact.email_address)) ||
    (payment && (payment.email || payment.buyerEmail || payment.buyer_email))
  ).toLowerCase();
}

function paymentCampaignId(payment) {
  const campaign = payment && payment.campaign;
  return text(
    (campaign && typeof campaign === 'object' && (campaign.id || campaign.campaignId || campaign.campaign_id)) ||
    (typeof campaign === 'string' && campaign) ||
    (payment && (payment.campaignId || payment.campaign_id))
  );
}

function paymentStatus(payment) {
  return text(payment && (payment.status || payment.paymentStatus || payment.payment_status)).toLowerCase();
}

function paymentCustomerId(payment) {
  const contact = payment && [payment.buyer, payment.contact, payment.customer].find(value => value && typeof value === 'object') || {};
  return text(
    (contact && (contact.id || contact.contactId || contact.contact_id)) ||
    (payment && (typeof payment.contact === 'string' ? payment.contact : payment.contactId || payment.contact_id || payment.customerId || payment.customer_id))
  );
}

function approvedPlan(payment, campaigns = {}) {
  const id = paymentCampaignId(payment);
  if (id && id === text(campaigns.student)) return 'student';
  if (id && id === text(campaigns.regular)) return 'regular';
  return '';
}

// Verify the exact bytes before any parsing or provider lookup.
function verifyZeffySignature(rawBody, header, secret, now = Date.now()) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !secret) return false;
  const pieces = header.split(',').map(x => x.trim());
  const timestamps = pieces.filter(x => /^t=\d+$/.test(x));
  const signatures = pieces.filter(x => /^v1=[a-f0-9]{64}$/i.test(x));
  if (timestamps.length !== 1 || signatures.length !== 1) return false;
  const t = timestamps[0].slice(2);
  if (!Number.isSafeInteger(Number(t)) || Math.abs(now / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(t + '.').update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signatures[0].slice(3), 'hex'));
}

function createZeffyService({ apiKey, campaigns = {}, fetchImpl = fetch } = {}) {
  const key = text(apiKey);

  async function getPayment(id) {
    if (!key) throw new Error('ZEFFY_API_KEY is not configured.');
    const response = await fetchImpl(`${ZEFFY_API_BASE}/payments/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
    if (!response.ok) {
      throw new Error(`Zeffy payment verification failed (${response.status}).`);
    }
    return data.payment || data.data || data;
  }

  // Read-only enumeration of a fixed date range, following Zeffy's cursor.
  // Never infer successful completion of a partial or malformed listing.
  async function* membershipPaymentIds({ from, through }) {
    if (!key || !Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from > through) {
      throw new Error('Zeffy reconciliation configuration invalid.');
    }
    const campaignIds = [...new Set([text(campaigns.regular), text(campaigns.student)].filter(Boolean))];
    if (!campaignIds.length) throw new Error('No Zeffy membership campaigns configured.');
    for (const campaign of campaignIds) {
      let cursor;
      const seen = new Set();
      do {
        const params = new URLSearchParams({ campaign, status: 'succeeded', limit: '100',
          'created[gte]': String(from), 'created[lte]': String(through) });
        if (cursor) params.set('starting_after', cursor);
        const response = await fetchImpl(ZEFFY_API_BASE + '/payments?' + params, {
          headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error('Zeffy list payments failed (' + response.status + ').');
        const page = await response.json();
        if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') throw new Error('Invalid Zeffy payment page.');
        for (const payment of page.data) {
          const id = paymentId(payment);
          if (!id || paymentCampaignId(payment) !== campaign || paymentStatus(payment) !== 'succeeded' ||
              !Number.isSafeInteger(payment.created) || payment.created < from || payment.created > through) {
            throw new Error('Unexpected Zeffy payment in listing.');
          }
          yield id;
        }
        if (!page.has_more) break;
        cursor = text(page.next_cursor);
        if (!cursor || seen.has(cursor) || !page.data.length || seen.size >= 1000) throw new Error('Invalid or excessive Zeffy pagination.');
        seen.add(cursor);
      } while (true);
    }
  }

  async function verifyCompletedWebhook(body) {
    if (webhookEvent(body) !== 'payment.completed') {
      return { ok: false, ignored: true, reason: 'unsupported_event' };
    }
    const id = paymentId(webhookPayment(body));
    if (!id) return { ok: false, status: 400, reason: 'missing_payment_id' };

    // The callback body is only a notification. Authorization comes from this
    // independent API lookup with the organization's private Zeffy API key.
    const payment = await getPayment(id);
    if (paymentId(payment) !== id) {
      return { ok: false, status: 400, reason: 'payment_id_mismatch' };
    }
    if (paymentStatus(payment) !== 'succeeded') {
      return { ok: false, ignored: true, reason: 'payment_not_succeeded' };
    }
    const plan = approvedPlan(payment, campaigns);
    if (!plan) return { ok: false, ignored: true, reason: 'not_membership_campaign' };
    const email = paymentEmail(payment);
    if (!email) return { ok: false, status: 422, reason: 'missing_buyer_email' };

    return {
      ok: true,
      id,
      email,
      plan,
      customerId: paymentCustomerId(payment),
      payment,
    };
  }

  return { configured: !!(key && (text(campaigns.student) || text(campaigns.regular))), getPayment, verifyCompletedWebhook, membershipPaymentIds };
}

module.exports = {
  createZeffyService,
  verifyZeffySignature,
  webhookEvent,
  webhookPayment,
  paymentId,
  paymentEmail,
  paymentCampaignId,
  paymentStatus,
  approvedPlan,
};
