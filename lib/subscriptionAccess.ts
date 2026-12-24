export interface SubscriptionAccessDates {
  status?: string;
  access_locked?: boolean;
  current_period_end?: string | null;
  trial_end?: string | null;
  access_lock_at?: string | null;
}

function parseValidDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function getEffectiveSubscriptionExpiry(input: SubscriptionAccessDates): Date | null {
  if (input.status === 'trialing') return parseValidDate(input.trial_end);
  return parseValidDate(input.current_period_end ?? input.trial_end);
}

export function isSubscriptionLockDue(
  input: SubscriptionAccessDates,
  now: Date = new Date()
): boolean {
  if (input.access_locked || (input.status && !['active', 'trialing', 'past_due'].includes(input.status))) return true;
  const scheduledLock = parseValidDate(input.access_lock_at);
  if (scheduledLock && scheduledLock <= now) return true;
  if (scheduledLock && scheduledLock > now && input.status !== 'trialing') return false;

  const expiry = getEffectiveSubscriptionExpiry(input);
  return !expiry || expiry <= now;
}
