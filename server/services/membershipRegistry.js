// Only called with results independently retrieved from Zeffy's authenticated API.
// Unknown fields are deliberately review-only, rather than inferred from payment totals.
const { membershipCalendar, membershipExpiryDate } = require('../membershipExpiry');
const normalize = value => String(value ?? '').trim().toLowerCase();
const normalizeName = value => normalize(value).replace(/\s+/g, ' ');
const validCents = value => Number.isSafeInteger(value) && value >= 0;
const fee = { regular: 3500, student: 1500 };

function preparePayment(result, { auto = false, now = new Date() } = {}) {
  const p = result.payment || {};
  const contact = [p.buyer, p.contact, p.customer].find(v => v && typeof v === 'object') || {};
  const items = p.items;
  const paid = p.created;
  const date = typeof paid === 'number' && Number.isSafeInteger(paid) ? new Date(paid * 1000) : new Date(NaN);
  const validDate = Number.isFinite(date.getTime()) && date <= now;
  const amount = validCents(p.amount) ? p.amount : null;
  const first = normalize(contact.first_name);
  const last = normalize(contact.last_name);

  // The connected Zeffy detail response represents each ticket as an item
  // and its recipient as per-ticket question answers. Do not guess identities
  // or quantities from totals. Unknown/legacy shapes stay review-only.
  const ticketItems = Array.isArray(items) ? items.filter(i => i && i.type === 'ticket') : [];
  const quantity = ticketItems.length && ticketItems.every(i =>
    i.quantity == null || i.quantity === 1) ? ticketItems.length : null;
  const ticket = ticketItems.length === 1 ? ticketItems[0] : null;
  const questions = Array.isArray(ticket?.questions) ? ticket.questions : [];
  function answer(label, type) {
    const rows = questions.filter(q => q && normalize(q.question) === label && q.type === type);
    return rows.length === 1 && typeof rows[0].answer === 'string' ? rows[0].answer : '';
  }
  const name = answer('full name', 'name');
  const email = answer('email', 'email');
  const sameBeneficiary = !!(first && last && email && normalize(email) === normalize(result.email) &&
    normalize(contact.email) === normalize(result.email) &&
    normalizeName(name) === normalizeName(first + ' ' + last));

  const candidate = String(p.id || '') === String(result.id) && p.status === 'succeeded' &&
    sameBeneficiary && validDate && normalize(p.currency) === 'cad' && p.type === 'online' &&
    p.campaign_type === 'ticketing' && p.campaign_category === 'membership' &&
    p.refund_status === 'none' && Array.isArray(p.refunds) && p.refunds.length === 0 &&
    p.dispute === null && p.discount === null && p.recurring === null &&
    Array.isArray(items) && items.length === 1 && quantity === 1 &&
    amount === fee[result.plan] && ticket?.amount === amount && ticket?.currency === 'cad';
  return {
    p_reference: result.id, p_email: normalize(result.email), p_plan: result.plan,
    p_customer: String(result.customerId || ''), p_first: first, p_last: last,
    p_paid_on: validDate ? date.toISOString() : null, p_amount: amount,
    p_currency: normalize(p.currency) || null, p_quantity: quantity,
    p_candidate: Boolean(candidate && auto),
    p_reason: candidate ? (auto ? 'pending_account' : 'automatic_approval_disabled') : 'details_require_review',
  };
}

function paidYear(date, newMember) {
  const cal = membershipCalendar(date);
  if (cal.year === 2026 && cal.month >= 11) return 2027;
  return membershipCalendar(new Date(membershipExpiryDate({ now: date, newMember, renewal: true }))).year;
}

function createMembershipRegistry({ db, zeffy, findUserByEmail, studentVerificationOk,
  invalidate = () => {}, auto = false, clock = () => new Date() }) {
  async function capture(result) {
    const payment = preparePayment(result, { auto, now: clock() });
    // This RPC is a durable idempotent receipt, including when no account exists.
    const receipt = await db.rpc('capture_membership_payment', payment);
    if (receipt.state !== 'pending_account') return receipt;
    return apply(result.id, payment.p_email);
  }

  async function apply(reference, email) {
    const user = await findUserByEmail(email);
    if (!user || !user.wixMemberId || !user.firstName || !user.lastName) {
      return { state: 'pending_account' };
    }
    const rows = await db.select('membership_payments',
      db.eq('external_reference', reference) + '&payment_method=eq.zeffy&limit=1');
    const p = rows[0];
    if (!p || p.state !== 'pending_account') return { state: p?.state || 'review' };
    const year = paidYear(new Date(p.paid_at), !user.memberSince);
    const studentOk = p.category !== 'student' || await studentVerificationOk(user.memberId);
    const outcome = await db.rpc('apply_membership_payment', {
      p_reference: reference, p_member: user.memberId, p_year: year,
      p_student_ok: studentOk,
    });
    if (outcome.state === 'applied') invalidate(user.email);
    return outcome;
  }

  async function reconcileAccount(user) {
    if (!user?.wixMemberId || !user.firstName || !user.lastName) return;
    // All names/emails are taken from the authenticated account's saved profile.
    // Do not link existing historical people automatically.
    const match = await db.rpc('find_membership_registry_member', { p_member: user.memberId });
    if (match.state === 'review') return match;
    if (!auto || !zeffy.configured) return match;
    const payments = await db.select('membership_payments',
      db.eq('payer_email', normalize(user.email)) +
      '&payment_method=eq.zeffy&state=eq.pending_account&order=paid_at.asc&limit=50');
    for (const p of payments) {
      // Recheck the receipt, including refunds, directly with Zeffy before claiming.
      const result = await zeffy.verifyCompletedWebhook({ type: 'payment.completed', data: { id: p.external_reference } });
      if (!result.ok || normalize(result.email) !== normalize(user.email)) {
        await db.rpc('review_membership_payment', { p_reference: p.external_reference, p_reason: 'provider_changed' });
        continue;
      }
      await capture(result);
    }
    return match;
  }
  // A verified portal profile must be classified before checkout. An unlinked
  // historical match or an unresolved receipt should never prompt a second
  // payment. Only return a boolean; never expose another member's details.
  async function checkoutHold(user) {
    if (!user?.memberId || !user.wixMemberId || !user.firstName || !user.lastName) return true;
    const linked = await db.select('membership_registry',
      'select=registry_id&' + db.eq('portal_member_id', user.memberId) + '&limit=1');
    if (!linked.length) return true;
    const receipts = await db.select('membership_payments',
      'select=payment_id&' + db.eq('payer_email', normalize(user.email)) +
      '&state=in.(pending_account,review)&limit=1');
    return receipts.length > 0;
  }

  // Rescan from the approved cut-over date. The existing receipt ledger is
  // the durable dedupe record; known settled/review receipts are not reapplied.
  let syncRunning = false;
  async function syncPayments(since, { dryRun = false } = {}) {
    if ((!auto && !dryRun) || !zeffy.configured) throw new Error('Automatic payment reconciliation disabled.');
    if (syncRunning) return { state: 'busy' };
    const from = Date.parse(since);
    const through = clock().getTime();
    if (!Number.isFinite(from) || from > through) throw new Error('Invalid reconciliation start date.');
    syncRunning = true;
    const counts = { scanned: 0, applied: 0, pending: 0, review: 0, skipped: 0, ignored: 0 };
    try {
      for await (const reference of zeffy.membershipPaymentIds({ from: Math.floor(from / 1000), through: Math.floor(through / 1000) })) {
        counts.scanned++;
        const rows = await db.select('membership_payments', 'select=state&' + db.eq('external_reference', reference) + '&payment_method=eq.zeffy&limit=1');
        if (!dryRun && rows.length && rows[0].state !== 'pending_account') { counts.skipped++; continue; }
        // Never trust the listing alone: fetch the full payment independently.
        const result = await zeffy.verifyCompletedWebhook({ type: 'payment.completed', data: { id: reference } });
        if (!result.ok) {
          if (!result.ignored) throw new Error('Zeffy payment verification needs review.');
          if (!dryRun && rows[0]?.state === 'pending_account') await db.rpc('review_membership_payment', { p_reference: reference, p_reason: 'provider_changed' });
          counts.ignored++;
          continue;
        }
        if (!Number.isSafeInteger(result.payment.created) || result.payment.created * 1000 < Math.floor(from / 1000) * 1000 ||
            result.payment.created * 1000 > through) throw new Error('Zeffy payment outside reconciliation range.');
        if (dryRun) {
          if (rows.length && rows[0].state !== 'pending_account') counts.skipped++;
          else if (preparePayment(result, {auto:true, now:clock()}).p_candidate) counts.pending++;
          else counts.review++;
          continue;
        }
        const outcome = await capture(result);
        if (outcome.state === 'applied') counts.applied++;
        else if (outcome.state === 'pending_account') counts.pending++;
        else if (outcome.state === 'review') counts.review++;
        else counts.skipped++;
      }
      return { state: 'complete', ...(dryRun ? { dryRun: true } : {}), ...counts };
    } finally { syncRunning = false; }
  }
  return { capture, reconcileAccount, checkoutHold, syncPayments };
}

module.exports = { createMembershipRegistry, preparePayment, paidYear };
