const test = require('node:test');
const assert = require('node:assert/strict');
const { membershipExpiryDate } = require('../server/membershipExpiry');

test('NSPA activation expiry stays in the current calendar year', () => {
  const now = new Date('2026-08-21T12:00:00.000Z');
  assert.equal(
    membershipExpiryDate({ newMember: false, now }),
    '2026-12-31T23:59:59.000Z'
  );
});

test('paid first-time enrolments after July receive the next membership year', () => {
  const now = new Date('2026-08-21T12:00:00.000Z');
  assert.equal(
    membershipExpiryDate({ newMember: true, now }),
    '2027-12-31T23:59:59.000Z'
  );
});

const { membershipOffer } = require('../server/membershipExpiry');
const december = new Date('2026-12-28T14:00:00Z');

test('December renewal extends through next year for existing members', () => {
  assert.equal(membershipExpiryDate({ renewal: true, now: december }), '2027-12-31T23:59:59.000Z');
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

test('normal renewals before December keep current year; July new-member bonus remains', () => {
  const november = new Date('2026-11-30T22:00:00Z');
  assert.equal(membershipExpiryDate({ renewal: true, now: november }), '2026-12-31T23:59:59.000Z');
  assert.equal(membershipExpiryDate({ renewal: true, newMember: true, now: november }), '2027-12-31T23:59:59.000Z');
});

test('December switches according to Halifax local time', () => {
  assert.equal(membershipExpiryDate({ renewal: true, now: new Date('2026-12-01T03:59:59Z') }), '2026-12-31T23:59:59.000Z');
  assert.equal(membershipExpiryDate({ renewal: true, now: new Date('2026-12-01T04:00:00Z') }), '2027-12-31T23:59:59.000Z');
});
