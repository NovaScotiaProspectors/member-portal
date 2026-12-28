const test = require('node:test');
const assert = require('node:assert/strict');
const { membershipExpiryDate } = require('../server/membershipExpiry');

test('NSPA activation expiry stays in the current calendar year', () => {
  const now = new Date('2026-08-21T12:00:00.000Z');
  assert.equal(
    membershipExpiryDate({ newMember: false, now }),
    '2027-01-01T03:59:59.999Z'
  );
});

test('paid first-time enrolments after July receive the next membership year', () => {
  const now = new Date('2026-08-21T12:00:00.000Z');
  assert.equal(
    membershipExpiryDate({ newMember: true, now }),
    '2028-01-01T03:59:59.999Z'
  );
});

const { membershipOffer } = require('../server/membershipExpiry');
const december = new Date('2026-12-28T14:00:00Z');

test('December renewal extends through next year for existing members', () => {
  assert.equal(membershipExpiryDate({ renewal: true, now: december }), '2028-01-01T03:59:59.999Z');
  assert.equal(membershipOffer({ memberSince: '2025-01-01', membershipExpiry: '2026-12-31' }, { active: true, now: december }).canRenew, true);
});

test('lapsed members renewing in December receive next-year term', () => {
  const offer = membershipOffer({ memberSince: '2025-01-01' }, { active: false, now: december });
  assert.equal(offer.expiryYear, 2027);
  assert.equal(offer.canRenew, false);
});

test('an already paid next-year member is not offered another early renewal', () => {
  assert.equal(membershipOffer({ memberSince: '2025-01-01', membershipExpiry: '2027-12-31' }, { active: true, now: december }).canRenew, false);
  assert.equal(membershipExpiryDate({ renewal: true, previousExpiry: '2028-12-31T23:59:59Z', now: december }), '2028-12-31T23:59:59.000Z');
});

test('November 2026 renewals count for 2027; July new-member bonus remains', () => {
  const november = new Date('2026-11-30T22:00:00Z');
  assert.equal(membershipExpiryDate({ renewal: true, now: november }), '2028-01-01T03:59:59.999Z');
  assert.equal(membershipExpiryDate({ renewal: true, newMember: true, now: november }), '2028-01-01T03:59:59.999Z');
});

test('November 2026 renewal window switches according to Halifax local time', () => {
  assert.equal(membershipExpiryDate({ renewal: true, now: new Date('2026-11-01T02:59:59Z') }), '2027-01-01T03:59:59.999Z');
  assert.equal(membershipExpiryDate({ renewal: true, now: new Date('2026-11-01T03:00:00Z') }), '2028-01-01T03:59:59.999Z');
});

test('a member paid through Atlantic year-end is not offered a repeat renewal', () => {
  assert.equal(membershipOffer({ memberSince: '2025-01-01', membershipExpiry: '2028-01-01T03:59:59.999Z' }, { active: true, now: december }).canRenew, false);
  assert.equal(membershipOffer({ memberSince: '2025-01-01', membershipExpiry: '2027-01-01T03:59:59.999Z' }, { active: true, now: december }).canRenew, true);
});
