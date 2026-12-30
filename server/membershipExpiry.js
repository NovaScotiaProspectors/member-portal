// Membership years follow the association's Atlantic calendar.
function membershipCalendar(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Halifax', year: 'numeric', month: 'numeric',
  }).formatToParts(now);
  return {
    year: Number(parts.find(p => p.type === 'year').value),
    month: Number(parts.find(p => p.type === 'month').value),
  };
}

function membershipExpiryDate({ newMember = false, renewal = false, previousExpiry, now = new Date() } = {}) {
  const { year, month } = membershipCalendar(now);
  const expiryYear = year + ((newMember && month >= 7) || (renewal && (month === 12 || (year === 2026 && month === 11))) ? 1 : 0);
  // Halifax is on Atlantic Standard Time (UTC−04:00) on December 31.
  const target = new Date(Date.UTC(expiryYear + 1, 0, 1, 4) - 1);
  const previous = previousExpiry ? new Date(previousExpiry) : null;
  // A renewal must never reduce an already-paid membership's validity.
  return previous && Number.isFinite(previous.getTime()) && previous > target
    ? previous.toISOString() : target.toISOString();
}

function membershipOffer(user, { active = false, now = new Date() } = {}) {
  const { year, month } = membershipCalendar(now);
  const renewalWindow = month === 12 || (year === 2026 && month === 11);
  const newMember = !user?.memberSince;
  const expiry = membershipExpiryDate({ newMember, renewal: true, now });
  const expiryYear = membershipCalendar(new Date(expiry)).year;
  const previous = user?.membershipExpiry ? new Date(user.membershipExpiry) : null;
  const canRenew = active && renewalWindow && previous && Number.isFinite(previous.getTime())
    && membershipCalendar(previous).year < expiryYear;
  return { expiryYear, newMemberBonus: newMember && month >= 7,
    earlyRenewal: !newMember && renewalWindow, canRenew: !!canRenew };
}

module.exports = { membershipCalendar, membershipExpiryDate, membershipOffer };
