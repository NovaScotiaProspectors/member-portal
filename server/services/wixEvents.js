const crypto = require('node:crypto');
const WIX_EVENT_CREATED = 'wix.events.v3.event_created';
const WIX_EVENT_PUBLISHED = 'wix.events.v3.event_published';
const API = 'https://www.wixapis.com';

function verifyWixJwt(token, publicKey) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error('Invalid Wix JWT');
  const [header, body, signature] = parts;
  const metadata = JSON.parse(Buffer.from(header, 'base64url'));
  if (metadata.alg !== 'RS256') throw new Error('Invalid Wix JWT algorithm');
  if (!crypto.verify('RSA-SHA256', Buffer.from(header + '.' + body), publicKey, Buffer.from(signature, 'base64url'))) {
    throw new Error('Wix JWT signature is invalid');
  }
  const payload = JSON.parse(Buffer.from(body, 'base64url'));
  const now = Date.now() / 1000;
  if (payload.exp != null && (!Number.isFinite(payload.exp) || payload.exp <= now)) throw new Error('Expired Wix JWT');
  if (payload.nbf != null && (!Number.isFinite(payload.nbf) || payload.nbf > now)) throw new Error('Wix JWT not yet valid');
  return payload;
}
const object = value => typeof value === 'string' ? JSON.parse(value) : value;
const clean = (value, limit = 500) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
function normalizeEvent(event) {
  if (!event || !validId(event.id)) throw new Error('Invalid Wix event ID');
  if (event.status === 'DRAFT') return { ignored: true, reason: 'draft_event' };
  if (event.status !== 'UPCOMING') return { ignored: true, reason: 'not_upcoming' };
  const title = clean(event.title, 200);
  const starts = Date.parse(event.dateAndTimeSettings?.startDate);
  const ends = Date.parse(event.dateAndTimeSettings?.endDate);
  if (!title || !Number.isFinite(starts)) throw new Error('Wix event title or start date missing');
  const capacity = Number(event.registration?.rsvp?.limit);
  return { event: {
    wixEventId: event.id,
    title,
    category: /field\s*trip/i.test(title) ? 'field_trip' : /workshop/i.test(title) ? 'workshop' : /conference|roundup|convention/i.test(title) ? 'conference' : 'meeting',
    description: clean(event.shortDescription, 4000),
    location: clean(event.location?.name),
    startsAt: new Date(starts).toISOString(),
    endsAt: Number.isFinite(ends) && ends >= starts ? new Date(ends).toISOString() : null,
    capacity: Number.isSafeInteger(capacity) && capacity > 0 ? capacity : null,
    registrationOpen: event.registration?.status === 'OPEN_RSVP',
    createdBy: 'wix:' + event.id,
    files: [],
  } };
}

function createWixEventsService({ publicKey, instanceId, appId, appSecret, allowRegistrationLink = false, fetchImpl = fetch } = {}) {
  const key = String(publicKey || '').replace(/\\n/g, '\n').trim();
  const credentials = !!(appId && appSecret);
  async function request(url, options) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Wix request failed (HTTP ' + response.status + ')');
    return response.json();
  }
  async function token(id) {
    if (!credentials || !validId(id) || (instanceId && id !== instanceId)) throw new Error('Wix app credentials or instance ID invalid');
    const data = await request(API + '/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: appId, client_secret: appSecret, instance_id: id }),
    });
    if (!data.access_token) throw new Error('Wix did not return an access token');
    return data.access_token;
  }
  return {
    configured: !!(key && instanceId),
    registrationLinkConfigured: !!(allowRegistrationLink && credentials),
    process(jwt) {
      const envelope = object(verifyWixJwt(jwt, key).data);
      if (!validId(envelope?.instanceId) || (instanceId && envelope.instanceId !== instanceId)) throw new Error('Wrong Wix app instance');
      if (![WIX_EVENT_CREATED, WIX_EVENT_PUBLISHED].includes(envelope.eventType)) return { ignored: true, reason: 'unsupported_event' };
      const payload = object(envelope.data);
      if (!validId(payload?.id) || !validId(payload?.entityId)) throw new Error('Invalid Wix event envelope');
      const result = { instanceId: envelope.instanceId, deliveryId: payload.id, wixEventId: payload.entityId };
      if (envelope.eventType === WIX_EVENT_PUBLISHED) return { ...result, needsFetch: true };
      const event = object(payload.createdEvent?.currentEntityAsJson);
      if (!event || event.id !== payload.entityId) throw new Error('Wix event ID mismatch');
      return { ...result, ...normalizeEvent(event) };
    },
    async getEvent(result) {
      const access = await token(result.instanceId);
      const data = await request(API + '/events/v3/events/' + encodeURIComponent(result.wixEventId) + '?fieldset=DETAILS&fieldset=REGISTRATION', {
        headers: { Authorization: access },
      });
      if (data.event?.id !== result.wixEventId) throw new Error('Wix event ID mismatch');
      return { ...result, needsFetch: false, ...normalizeEvent(data.event) };
    },
    async linkRegistration({ instanceId: id, wixEventId, registrationUrl }) {
      if (!validId(wixEventId) || new URL(registrationUrl).protocol !== 'https:') throw new Error('Invalid Wix registration link');
      const access = await token(id);
      await request(API + '/events/v3/events/' + encodeURIComponent(wixEventId), {
        method: 'PATCH', headers: { Authorization: access, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: ['REGISTRATION'], event: { id: wixEventId, registration: { external: { url: registrationUrl } } } }),
      });
      return { linked: true };
    },
  };
}
module.exports = { WIX_EVENT_CREATED, WIX_EVENT_PUBLISHED, createWixEventsService, verifyWixJwt };
