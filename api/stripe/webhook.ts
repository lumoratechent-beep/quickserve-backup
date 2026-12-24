// Vercel serverless function: POST /api/stripe/webhook
// Handles Stripe webhook events for subscription lifecycle
import type { VercelRequest, VercelResponse } from '@vercel/node';
import Stripe from 'stripe';
import { createClient, isUat } from '../../lib/serverDatabase.js';
import { calculateNextSubscriptionPeriod, calculatePaidSubscriptionPeriod } from '../../lib/subscriptionPeriod.js';
import { upsertSubscriptionPayment } from '../../lib/subscriptionPayments.js';
import { ensureAdminShopQuotationForSession } from '../../lib/adminShopOrders.js';

const stripe = isUat() ? null : new Stripe(process.env.STRIPE_SECRET_KEY || '');
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY || '';

const supabase = createClient(
  process.env.SUPABASE_URL || 'https://anknjpuiklglykguneax.supabase.co',
  supabaseServiceKey
);

const PLAN_KITCHEN_MAP: Record<string, { kitchenEnabled: boolean }> = {
  basic: { kitchenEnabled: false },
  pro: { kitchenEnabled: false },
  pro_plus: { kitchenEnabled: true },
};
const ACCESS_UNLOCK_PATCH = {
  access_locked: false,
  access_lock_at: null,
  access_locked_at: null,
};

function getStripeSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const invoiceAny = invoice as any;
  const parentSubscription = invoice.parent?.subscription_details?.subscription;
  if (typeof parentSubscription === 'string') return parentSubscription;
  if (parentSubscription?.id) return parentSubscription.id;
  if (typeof invoiceAny.subscription === 'string') return invoiceAny.subscription;
  if (invoiceAny.subscription?.id) return invoiceAny.subscription.id;
  return null;
}

function normalizeStripeBillingInterval(value: string | null | undefined): 'monthly' | 'annual' {
  return value === 'annual' || value === 'year' ? 'annual' : 'monthly';
}

function getDateMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

function hasFutureLocalAccess(sub: any, now: Date = new Date()): boolean {
  const currentEndMs = getDateMs(sub?.current_period_end || sub?.trial_end || null);
  return Boolean(currentEndMs && currentEndMs > now.getTime());
}

function getInvoicePaidAt(invoice: Stripe.Invoice, event: Stripe.Event): Date {
  const paidAt = invoice.status_transitions?.paid_at;
  if (paidAt) return new Date(paidAt * 1000);
  return new Date(event.created * 1000);
}

async function recordStripeBillingIncome(input: {
  restaurantId: string;
  planId?: string | null;
  amount: number;
  description: string;
  stripeObjectId: string;
}): Promise<string | null> {
  if (!input.amount || input.amount <= 0 || !input.stripeObjectId) return null;

  const referenceCode = `STRIPE-${input.stripeObjectId}`;
  const { data: existingRecord, error: lookupError } = await supabase
    .from('billing_records')
    .select('id')
    .eq('reference_code', referenceCode)
    .maybeSingle();

  if (lookupError) {
    console.error('Webhook: Failed to check existing Stripe billing record', lookupError);
    return null;
  }
  if (existingRecord) return existingRecord.id;

  const grossAmount = Math.round(input.amount * 100) / 100;
  const stripeFee = Math.round((grossAmount * 0.03 + 1) * 100) / 100;
  const netAmount = Math.round((grossAmount - stripeFee) * 100) / 100;

  const { data: restRow } = await supabase
    .from('restaurants')
    .select('name')
    .eq('id', input.restaurantId)
    .single();

  const { data: billingRecord, error: insertError } = await supabase.from('billing_records').insert({
    restaurant_id: input.restaurantId,
    description: input.description,
    amount: grossAmount,
    type: 'stripe',
    gross: grossAmount,
    fee: stripeFee,
    net: netAmount,
    plan_id: input.planId || 'basic',
    restaurant_name: restRow?.name || 'Unknown',
    created_by: 'stripe',
    reference_code: referenceCode,
  }).select('id').maybeSingle();

  if (insertError) {
    console.error('Webhook: Failed to record Stripe billing income', insertError);
    return null;
  }

  return billingRecord?.id || null;
}

// Vercel requires raw body for Stripe signature verification
export const config = { api: { bodyParser: false } };

async function getRawBody(req: VercelRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!stripe) return res.status(404).end();
  if (!supabaseServiceKey) {
    return res.status(500).json({ error: 'SUPABASE_SERVICE_KEY is not configured.' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!sig || !webhookSecret) {
    return res.status(400).json({ error: 'Missing signature or webhook secret.' });
  }

  let event: Stripe.Event;

  try {
    const rawBody = await getRawBody(req);
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err: any) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed.' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.metadata?.source === 'admin_shop') {
          if (session.payment_status === 'paid') {
            await ensureAdminShopQuotationForSession(supabase, session);
          }
          break;
        }

        const restaurantId = session.metadata?.restaurant_id;
        const planId = session.metadata?.plan_id;
        let shouldUpdateFeaturesNow = true;

        if (!restaurantId) break;

        if (session.metadata?.type !== 'wallet_topup') {
          const {data: converted, error} = await supabase.from('toyyibpay_bills')
            .select('id').eq('restaurant_id',restaurantId).eq('kind','subscription').not('paid_at','is',null).limit(1);
          if (error) throw error;
          if (converted?.length) break;
        }

        if (session.mode === 'subscription' && session.subscription) {
          // Recurring subscription created (with or without trial)
          const subscription = await stripe.subscriptions.retrieve(session.subscription as string);
          
          const isTrialing = subscription.status === 'trialing';
          const trialEnd = subscription.trial_end
            ? new Date(subscription.trial_end * 1000).toISOString()
            : null;

          const billingInterval = session.metadata?.billing_interval || 'monthly';

          const subItem = subscription.items.data[0];
          const periodStart = subItem?.current_period_start
            ? new Date(subItem.current_period_start * 1000).toISOString()
            : new Date(subscription.start_date * 1000).toISOString();
          const periodEnd = subItem?.current_period_end
            ? new Date(subItem.current_period_end * 1000).toISOString()
            : null;

          const subUpdate: Record<string, any> = {
              status: isTrialing ? 'trialing' : 'active',
              stripe_subscription_id: subscription.id,
              stripe_customer_id: session.customer as string,
              billing_interval: billingInterval,
              current_period_start: periodStart,
              current_period_end: periodEnd,
              ...ACCESS_UNLOCK_PATCH,
              updated_at: new Date().toISOString(),
          };
          if (planId) subUpdate.plan_id = planId;
          if (isTrialing) {
            subUpdate.trial_start = new Date().toISOString();
            subUpdate.trial_end = trialEnd;
          }

          subUpdate.restaurant_id = restaurantId;
          const { error: subError } = await supabase
            .from('subscriptions')
            .upsert(subUpdate, { onConflict: 'restaurant_id' });

          if (subError) {
            console.error('Webhook: Failed to upsert subscription for', restaurantId, subError);
          }

          // Activate the vendor user now that card is saved
          await supabase
            .from('users')
            .update({ is_active: true })
            .eq('restaurant_id', restaurantId)
            .eq('role', 'VENDOR');

          // Update Stripe customer metadata for income tracking
          if (session.customer && typeof session.customer === 'string') {
            await stripe.customers.update(session.customer, {
              metadata: {
                restaurant_id: restaurantId,
                plan_id: planId || '',
                billing_interval: billingInterval,
              },
            });
          }

          if ((session.amount_total || 0) > 0) {
            await upsertSubscriptionPayment(supabase, {
              restaurantId,
              provider: 'stripe',
              status: 'succeeded',
              providerReference: session.id,
            });
          }
        } else if (session.mode === 'payment') {
          // Single payment renewal/change
          // If renew_from is set, extend from that date (not from today)
          const renewFrom = session.metadata?.renew_from;
          const billingInterval = session.metadata?.billing_interval || 'monthly';
          const changeType = session.metadata?.change_type || 'renew';
          const renewDate = renewFrom ? new Date(renewFrom) : null;
          const isFutureRenew = renewDate ? renewDate > new Date() : false;

          if (changeType === 'downgrade' && isFutureRenew) {
            shouldUpdateFeaturesNow = false;
          }

          const isScheduledDowngrade = changeType === 'downgrade' && isFutureRenew;

          if (isScheduledDowngrade) {
            // Scheduled downgrade: only set pending fields, don't touch current plan or period
            await supabase
              .from('subscriptions')
              .update({
                pending_plan_id: planId || null,
                pending_billing_interval: billingInterval,
                pending_change_effective_at: (renewDate || new Date()).toISOString(),
                stripe_customer_id: session.customer as string,
                updated_at: new Date().toISOString(),
              })
              .eq('restaurant_id', restaurantId);
          } else {
            // Immediate change (upgrade, renew, or expired downgrade)
            const { periodStart, periodEnd } = calculateNextSubscriptionPeriod(
              renewFrom,
              billingInterval === 'annual'
            );

            const subscriptionUpdate: Record<string, any> = {
              status: 'active',
              stripe_customer_id: session.customer as string,
              current_period_start: periodStart.toISOString(),
              current_period_end: periodEnd.toISOString(),
              ...ACCESS_UNLOCK_PATCH,
              updated_at: new Date().toISOString(),
              billing_interval: billingInterval,
              pending_plan_id: null,
              pending_billing_interval: null,
              pending_change_effective_at: null,
            };
            if (planId) subscriptionUpdate.plan_id = planId;

            subscriptionUpdate.restaurant_id = restaurantId;
            await supabase
              .from('subscriptions')
              .upsert(subscriptionUpdate, { onConflict: 'restaurant_id' });
          }

          // Keep metadata in Stripe for easier support/debugging in dashboard.
          if (session.customer && typeof session.customer === 'string') {
            await stripe.customers.update(session.customer, {
              metadata: {
                restaurant_id: restaurantId,
                plan_id: planId || '',
                billing_interval: billingInterval,
                last_change_type: changeType,
              },
            });
          }
        }

        // Update restaurant features based on plan
        if (shouldUpdateFeaturesNow && planId && PLAN_KITCHEN_MAP[planId]) {
          const { kitchenEnabled } = PLAN_KITCHEN_MAP[planId];
          await supabase
            .from('restaurants')
            .update({ kitchen_enabled: kitchenEnabled })
            .eq('id', restaurantId);
        }

        // Record Stripe payment into billing_records for income tracking
        if (session.mode === 'payment' && session.amount_total && session.amount_total > 0) {
          const grossAmount = (session.amount_total || 0) / 100;
          const planNames: Record<string, string> = { basic: 'Basic', pro: 'Pro', pro_plus: 'Pro Plus' };
          const changeType = session.metadata?.change_type || 'renew';
          const billingInterval = session.metadata?.billing_interval || 'monthly';
          const intervalLabel = billingInterval === 'annual' ? 'Annual' : 'Monthly';

          const billingRecordId = await recordStripeBillingIncome({
            restaurantId,
            planId: planId || 'basic',
            amount: grossAmount,
            description: `Stripe ${planNames[planId || 'basic'] || planId} ${changeType === 'upgrade' ? 'Upgrade' : 'Renewal'} (${intervalLabel})`,
            stripeObjectId: session.id,
          });

          await upsertSubscriptionPayment(supabase, {
            restaurantId,
            provider: 'stripe',
            status: 'succeeded',
            providerReference: session.id,
            billingRecordId,
          });
        }

        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        const restaurantId = subscription.metadata?.restaurant_id;
        if (!restaurantId) break;

        const statusMap: Record<string, string> = {
          active: 'active',
          trialing: 'trialing',
          past_due: 'past_due',
          canceled: 'canceled',
          unpaid: 'unpaid',
          incomplete: 'pending_payment',
          incomplete_expired: 'canceled',
        };

        const subItem = subscription.items.data[0];
        const periodStart = subItem?.current_period_start
          ? new Date(subItem.current_period_start * 1000).toISOString()
          : new Date(subscription.start_date * 1000).toISOString();
        const periodEnd = subItem?.current_period_end
          ? new Date(subItem.current_period_end * 1000).toISOString()
          : null;

        // Also update plan_id from metadata so the webhook acts as a safety net
        const planId = subscription.metadata?.plan_id;
        const periodPatch: Record<string, any> = {
          current_period_start: periodStart,
          current_period_end: periodEnd,
        };

        if ((subscription.status === 'active' || subscription.status === 'trialing') && periodEnd) {
          const { data: currentSub } = await supabase
            .from('subscriptions')
            .select('current_period_start, current_period_end')
            .eq('restaurant_id', restaurantId)
            .maybeSingle();

          const currentEndMs = getDateMs(currentSub?.current_period_end || null);
          const stripeEndMs = getDateMs(periodEnd);

          if (currentEndMs && stripeEndMs && currentEndMs > stripeEndMs) {
            periodPatch.current_period_start = currentSub?.current_period_start || periodStart;
            periodPatch.current_period_end = currentSub?.current_period_end;
          }
        }

        const { data: matched, error: updateError } = await supabase
          .from('subscriptions')
          .update({
            status: statusMap[subscription.status] || subscription.status,
            ...(planId ? { plan_id: planId } : {}),
            ...periodPatch,
            cancel_at_period_end: subscription.cancel_at_period_end,
            ...(subscription.status === 'active' || subscription.status === 'trialing' ? ACCESS_UNLOCK_PATCH : {}),
            updated_at: new Date().toISOString(),
          })
          .eq('restaurant_id', restaurantId)
          .eq('stripe_subscription_id', subscription.id).select('id').maybeSingle();

        if (updateError) throw updateError;
        if (!matched) break;
        // Update restaurant features based on plan
        if (planId && PLAN_KITCHEN_MAP[planId]) {
          const { kitchenEnabled } = PLAN_KITCHEN_MAP[planId];
          await supabase
            .from('restaurants')
            .update({ kitchen_enabled: kitchenEnabled })
            .eq('id', restaurantId);
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        const restaurantId = subscription.metadata?.restaurant_id;
        if (!restaurantId) break;

        await supabase
          .from('subscriptions')
          .update({
            status: 'canceled',
            updated_at: new Date().toISOString(),
          })
          .eq('restaurant_id', restaurantId)
          .eq('stripe_subscription_id', subscription.id);
        break;
      }

      case 'invoice.payment_succeeded':
      case 'invoice.paid': {
        const invoice = event.data.object as Stripe.Invoice;
        if (invoice.status && invoice.status !== 'paid') break;

        const subscriptionId = getStripeSubscriptionIdFromInvoice(invoice);
        if (!subscriptionId) break;

        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const restaurantId = subscription.metadata?.restaurant_id;
        if (!restaurantId) break;

        const statusMap: Record<string, string> = {
          active: 'active',
          trialing: 'trialing',
          past_due: 'past_due',
          canceled: 'canceled',
          unpaid: 'unpaid',
          incomplete: 'pending_payment',
          incomplete_expired: 'canceled',
        };

        const subItem = subscription.items.data[0];
        const periodStart = subItem?.current_period_start
          ? new Date(subItem.current_period_start * 1000).toISOString()
          : new Date(subscription.start_date * 1000).toISOString();
        const periodEnd = subItem?.current_period_end
          ? new Date(subItem.current_period_end * 1000).toISOString()
          : null;
        const planId = subscription.metadata?.plan_id;
        const rawBillingInterval = subscription.metadata?.billing_interval
          || subItem?.price?.recurring?.interval
          || 'monthly';
        const billingInterval = normalizeStripeBillingInterval(rawBillingInterval);
        let localPeriodStart = periodStart;
        let localPeriodEnd = periodEnd;

        if ((invoice.amount_paid || 0) > 0) {
          const paidPeriod = calculatePaidSubscriptionPeriod(
            getInvoicePaidAt(invoice, event),
            billingInterval === 'annual'
          );
          localPeriodStart = paidPeriod.periodStart.toISOString();
          localPeriodEnd = paidPeriod.periodEnd.toISOString();
        }

        const { data: paidSub, error: subError } = await supabase
          .from('subscriptions')
          .update({
            status: statusMap[subscription.status] || subscription.status,
            ...(planId ? { plan_id: planId } : {}),
            billing_interval: billingInterval,
            stripe_subscription_id: subscription.id,
            current_period_start: localPeriodStart,
            current_period_end: localPeriodEnd,
            cancel_at_period_end: subscription.cancel_at_period_end,
            ...ACCESS_UNLOCK_PATCH,
            updated_at: new Date().toISOString(),
          })
          .eq('restaurant_id', restaurantId)
          .eq('stripe_subscription_id', subscription.id).select('id').maybeSingle();

        if (subError) {
          throw subError;
        }
        if (!paidSub) break;

        await supabase
          .from('users')
          .update({ is_active: true })
          .eq('restaurant_id', restaurantId)
          .eq('role', 'VENDOR');

        if (planId && PLAN_KITCHEN_MAP[planId]) {
          await supabase
            .from('restaurants')
            .update({ kitchen_enabled: PLAN_KITCHEN_MAP[planId].kitchenEnabled })
            .eq('id', restaurantId);
        }

        const amountPaid = (invoice.amount_paid || 0) / 100;
        const invoiceId = invoice.id || `invoice-${event.id}`;
        const lineDesc = invoice.lines?.data?.[0]?.description;
        const billingRecordId = await recordStripeBillingIncome({
          restaurantId,
          planId: planId || undefined,
          amount: amountPaid,
          description: lineDesc || 'Stripe subscription renewal',
          stripeObjectId: invoiceId,
        });

        await upsertSubscriptionPayment(supabase, {
          restaurantId,
          provider: 'stripe',
          status: 'succeeded',
          providerReference: invoiceId,
          billingRecordId,
        });
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = getStripeSubscriptionIdFromInvoice(invoice);
        if (!subscriptionId) break;

        // Look up the restaurant for this subscription
        const { data: subRow } = await supabase
          .from('subscriptions')
          .select('restaurant_id, status, current_period_end, trial_end, duitnow_enabled')
          .eq('stripe_subscription_id', subscriptionId)
          .single();

        if (!subRow?.restaurant_id) break;

        const failedReference = invoice.id || `failed-${event.id}`;
        const { data: existingFailedPayment } = await supabase
          .from('subscription_payments')
          .select('id')
          .eq('provider', 'stripe')
          .eq('provider_reference', failedReference)
          .maybeSingle();

        if (subRow.duitnow_enabled || hasFutureLocalAccess(subRow)) {
          await upsertSubscriptionPayment(supabase, {
            restaurantId: subRow.restaurant_id,
            provider: 'stripe',
            status: 'failed',
            providerReference: failedReference,
          });
          console.warn(
            'Ignored Stripe payment_failed for locally paid subscription:',
            subscriptionId,
            subRow.restaurant_id
          );
          break;
        }

        await supabase
          .from('subscriptions')
          .update({
            status: 'past_due',
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_subscription_id', subscriptionId);

        // Send a billing announcement so the vendor sees it in their Mail inbox
        if (subRow?.restaurant_id) {
          await upsertSubscriptionPayment(supabase, {
            restaurantId: subRow.restaurant_id,
            provider: 'stripe',
            status: 'failed',
            providerReference: failedReference,
          });

          if (!existingFailedPayment) {
            await supabase.from('announcements').insert({
            title: 'Payment Failed — Action Required',
            body: 'Your latest subscription payment could not be processed. Please update your payment method in Wallet & Billing to avoid service interruption.',
            category: 'billing',
            is_active: true,
            hub: 'all',
            restaurant_id: subRow.restaurant_id,
            });
          }
        }
        break;
      }

      default:
        // Unhandled event type
        break;
    }

    return res.status(200).json({ received: true });
  } catch (err: any) {
    console.error('Webhook processing error:', err);
    return res.status(500).json({ error: 'Webhook processing failed.' });
  }
}
