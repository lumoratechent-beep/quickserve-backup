import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateNextSubscriptionPeriod, calculatePaidSubscriptionPeriod } from './subscriptionPeriod';

test('extends an active monthly plan from its future expiry', () => {
  const now = new Date('2026-06-12T01:01:04.333Z');
  const { periodStart, periodEnd } = calculateNextSubscriptionPeriod(
    '2026-06-24T12:38:13.926Z',
    false,
    now
  );

  assert.equal(periodStart.toISOString(), '2026-06-24T12:38:13.926Z');
  assert.equal(periodEnd.toISOString(), '2026-07-24T12:38:13.926Z');
});

test('starts an expired monthly renewal at the renewal time', () => {
  const now = new Date('2026-06-12T01:01:04.333Z');
  const { periodStart, periodEnd } = calculateNextSubscriptionPeriod(
    '2026-05-25T12:38:13.926Z',
    false,
    now
  );

  assert.equal(periodStart.toISOString(), '2026-06-12T01:01:04.333Z');
  assert.equal(periodEnd.toISOString(), '2026-07-12T01:01:04.333Z');
});

test('uses the renewal time when no valid expiry exists', () => {
  const now = new Date('2026-06-12T01:01:04.333Z');
  const { periodStart, periodEnd } = calculateNextSubscriptionPeriod('invalid', true, now);

  assert.equal(periodStart.toISOString(), '2026-06-12T01:01:04.333Z');
  assert.equal(periodEnd.toISOString(), '2027-06-12T01:01:04.333Z');
});

test('starts a paid monthly Stripe retry from the actual paid time', () => {
  const { periodStart, periodEnd } = calculatePaidSubscriptionPeriod(
    '2026-06-25T14:30:00.000Z',
    false
  );

  assert.equal(periodStart.toISOString(), '2026-06-25T14:30:00.000Z');
  assert.equal(periodEnd.toISOString(), '2026-07-25T14:30:00.000Z');
});

test('clamps month end and preserves Malaysia local time across UTC midnight', () => {
  const january = new Date('2027-01-30T16:15:00.000Z'); // 31 Jan MYT
  assert.equal(calculateNextSubscriptionPeriod(null,false,january).periodEnd.toISOString(),
    '2027-02-27T16:15:00.000Z');
  const leap = new Date('2028-02-28T17:00:00.000Z');
  assert.equal(calculateNextSubscriptionPeriod(null,true,leap).periodEnd.toISOString(),
    '2029-02-27T17:00:00.000Z');
});

test('calendar terms include the 31st day and leap day', () => {
  const start = new Date('2027-07-12T02:00:00Z');
  assert.equal(calculateNextSubscriptionPeriod(null,false,start).periodEnd.toISOString(),'2027-08-12T02:00:00.000Z');
  assert.equal(calculateNextSubscriptionPeriod(null,true,start).periodEnd.toISOString(),'2028-07-12T02:00:00.000Z');
});
