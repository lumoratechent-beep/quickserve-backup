// Malaysia is UTC+08 throughout the year. Work on shifted UTC fields
// so browser and server time zones cannot change the billing day.
export function addBillingTerm(start: Date, annual: boolean): Date {
  const offset = 8 * 3600000;
  const local = new Date(start.getTime() + offset);
  const day = local.getUTCDate();
  local.setUTCMonth(local.getUTCMonth() + (annual ? 12 : 1) + 1, 0);
  local.setUTCDate(Math.min(day, local.getUTCDate()));
  return new Date(local.getTime() - offset);
}

function parseDate(value: Date | string | number | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function calculateNextSubscriptionPeriod(
  currentEnd: string | null | undefined,
  isAnnual: boolean,
  now: Date = new Date()
): { periodStart: Date; periodEnd: Date } {
  const renewalDate = currentEnd ? new Date(currentEnd) : null;
  const hasValidFutureEnd = renewalDate
    && !Number.isNaN(renewalDate.getTime())
    && renewalDate > now;
  const periodStart = new Date(hasValidFutureEnd ? renewalDate.getTime() : now.getTime());
  const periodEnd = addBillingTerm(periodStart, isAnnual);

  return { periodStart, periodEnd };
}

export function calculatePaidSubscriptionPeriod(
  paidAt: Date | string | number | null | undefined,
  isAnnual: boolean,
  fallback: Date = new Date()
): { periodStart: Date; periodEnd: Date } {
  const periodStart = parseDate(paidAt) || fallback;
  const periodEnd = addBillingTerm(periodStart, isAnnual);

  return { periodStart, periodEnd };
}
