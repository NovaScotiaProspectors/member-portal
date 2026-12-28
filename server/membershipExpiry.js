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
  const expiryYear = year + ((newMember && month >= 7) || (renewal && month === 12) ? 1 : 0);
  const target = new Date(Date.UTC(expiryYear, 11, 31, 23, 59, 59));
  const previous = previousExpiry ? new Date(previousExpiry) : null;
  // A renewal must never reduce an already-paid membership's validity.
  return previous && Number.isFinite(previous.getTime()) && previous > target
    ? previous.toISOString() : target.toISOString();
}

function membershipOffer(user, { active = false, now = new Date() } = {}) {
  const { month } = membershipCalendar(now);
  const newMember = !user?.memberSince;
  const expiry = membershipExpiryDate({ newMember, renewal: true, now });
  const expiryYear = new Date(expiry).getUTCFullYear();
  const previous = user?.membershipExpiry ? new Date(user.membershipExpiry) : null;
  const canRenew = active && month === 12 && previous && Number.isFinite(previous.getTime())
    && previous.getUTCFullYear() < expiryYear;
  return { expiryYear, newMemberBonus: newMember && month >= 7,
    earlyRenewal: !newMember && month === 12, canRenew: !!canRenew };
}

module.exports = { membershipCalendar, membershipExpiryDate, membershipOffer };
