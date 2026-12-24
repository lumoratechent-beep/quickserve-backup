import { withInitialOnlineItemStatuses } from '../lib/onlineOrder.js';
import { getAggregateKdsOrderStatus } from '../lib/kdsOrderState.js';
import { OrderStatus } from '../src/types.js';
import { isSubscriptionLockDue } from '../lib/subscriptionAccess.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient, isUat } from '../lib/serverDatabase.js';
import { randomUUID } from 'node:crypto';
import { PRICING_PLANS } from '../lib/pricingPlans.js';
import { buildAdminShopQuotation } from '../lib/adminShopOrders.js';
import { sen, validCallback, verifiedTransaction } from '../lib/toyyibpay.js';
import { billingVendor } from '../lib/billingSession.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.query.action === 'logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie','qs_billing=; Path=/api; Max-Age=0; Secure; HttpOnly; SameSite=Lax');
    return res.status(204).end();
  }
  if (req.method !== 'POST') return res.status(405).end();
  const { TOYYIBPAY_SECRET_KEY: secret, TOYYIBPAY_CATEGORY_CODE: category,
    TOYYIBPAY_ENV: environment, APP_URL: origin, SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!secret || !category || !origin?.startsWith('https://') || !SUPABASE_URL || !SUPABASE_SERVICE_KEY ||
      (environment !== 'sandbox' && environment !== 'live')) {
    return res.status(503).json({ error: 'ToyyibPay is not configured.' });
  }
  if (isUat() !== (environment === 'sandbox')) {
    return res.status(503).json({error:'Payment configuration does not match the database mode.'});
  }
  const base = environment === 'live' ? 'https://toyyibpay.com' : 'https://dev.toyyibpay.com';
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const post = async (method: string, fields: Record<string,string>) => {
    const response = await fetch(base + '/index.php/api/' + method, {
      method: 'POST', body: new URLSearchParams({ ...fields, userSecretKey: secret }),
      signal: AbortSignal.timeout(12000), redirect: 'error',
    });
    if (!response.ok) throw new Error('Gateway error');
    return response.json();
  };
  const body = req.body || {};
  const bad = (error: string) => res.status(400).json({ error });
  const action = req.query.action;
  try {
    if (action === 'callback' || action === 'confirm') {
      const callback = action === 'callback';
      if (callback && !validCallback(body, secret)) return res.status(403).end();
      const id = callback ? body.order_id : String(body.checkoutSessionId).replace(/^tp_/, '');
      if (!/^[0-9a-f-]{36}$/.test(id)) return bad('Invalid reference.');
      const { data: bill, error } = await db.from('toyyibpay_bills').select('*')
        .eq('environment', environment).eq('id', id).maybeSingle();
      if (error) throw error;
      if (!bill?.bill_code || (callback && body.billcode !== bill.bill_code)) return res.status(404).end();
      if (callback && String(body.status) !== '1') return res.status(200).send('OK');
      if (!bill.paid_at) {
        const rows = await post('getBillTransactions', { billCode: bill.bill_code, billpaymentStatus: '1' });
        const tx = verifiedTransaction(rows, bill.id, bill.amount_sen);
        if (!tx) return res.status(409).json({ error: 'Payment is not confirmed. Check your payment history before retrying.' });
        const quote = bill.kind === 'shop' ? buildAdminShopQuotation({
          id: bill.shop_data.id, order_data: bill.shop_data, created_at: tx.paidAt, toyyibpay: bill.bill_code,
        }) : null;
        const { error: settlementError } = await db.rpc('settle_toyyibpay', {
          p_id: bill.id, p_code: bill.bill_code, p_invoice: tx.invoice, p_fee: tx.fee,
          p_paid_at: tx.paidAt, p_quote: quote,
        });
        if (settlementError) throw settlementError;
      }
      if (callback) return res.status(200).send('OK');
      if (bill.kind === 'storefront') return res.json({
        success:true, orderId:bill.shop_data.id, slug:bill.shop_data.slug,
      });
      if (bill.kind === 'shop') {
        const { data, error } = await db.from('admin_quotations').select('quote_data')
          .eq('id', 'shop_quote_' + bill.shop_data.id).single();
        if (error) throw error;
        return res.json({ success: true, invoice: data.quote_data });
      }
      return res.json({ success: true, planId: bill.plan_id, amount: bill.amount_sen / 100,
        walletTopup: bill.kind === 'wallet' });
    }

    if (action !== 'create') return bad('Invalid action.');
    const { restaurantId, source } = body;
    const id = randomUUID();
    const app = new URL(origin).origin;
    const bill: Record<string, unknown> = { id, environment };
    let amount: number;
    let returnPath: string;
    if (source === 'storefront') {
      const {data: store} = await db.from('restaurants').select('*').eq('id',restaurantId).single();
      const {data: plan} = await db.from('subscriptions').select('*').eq('restaurant_id',restaurantId).single();
      const settings = store?.settings;
      const delivery = settings?.onlineDeliveryOptions?.find((o:any) => o.enabled && o.id === body.deliveryId);
      if (!store?.slug || !plan || isSubscriptionLockDue(plan) || !['pro','pro_plus'].includes(plan.plan_id)
          || !settings?.features?.onlineShopEnabled || !delivery ||
          !settings.onlinePaymentMethods?.some((m:any) => m.enabled && m.id === 'online'))
        return bad('Store checkout unavailable.');
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) return bad('Invalid cart.');
      amount = sen(delivery.fee ?? 0);
      const cart = [];
      for (const line of body.items) {
        const product = store.menu.find((p:any) => p.id === line.id && !p.isArchived && !p.onlineDisabled);
        if (!product || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99) return bad('Invalid item.');
        const price = product.onlinePrice ?? product.price;
        let unit = sen(price);
        const extras = [];
        for (const extra of line.selectedAddOns || []) {
          const option = product.addOns?.find((o:any) => o.name === extra.name);
          if (!option || !Number.isInteger(extra.quantity) || extra.quantity < 1 ||
              extra.quantity > (option.maxQuantity || 99)) return bad('Invalid add-on.');
          unit += sen(option.price) * extra.quantity;
          extras.push({name:option.name,price:option.price,quantity:extra.quantity});
        }
        amount += unit * line.quantity;
        cart.push({...product, restaurantId, price, quantity:line.quantity, selectedAddOns:extras,
          selectedSize:line.selectedSize, selectedTemp:line.selectedTemp, selectedOtherVariant:line.selectedOtherVariant,
          selectedModifiers:line.selectedModifiers, selectedVariantOption:line.selectedVariantOption,
          selectedMixMatch:line.selectedMixMatch});
      }
      if (amount !== sen(body.total)) return bad('Prices have changed. Refresh the menu and try again.');
      const items = withInitialOnlineItemStatuses({...store,kitchenEnabled:store.kitchen_enabled && plan.plan_id === 'pro_plus',
        kitchenDivisions:store.kitchen_divisions},cart);
      bill.kind = 'storefront';
      bill.restaurant_id = restaurantId;
      bill.shop_data = {id:'ONL-' + randomUUID(), items, slug:store.slug, remark:body.remark,
        customer:body.customerId || 'online_guest', dining:delivery.type === 'pickup' ? 'Pickup' : 'Delivery',
        location:store.location_name, status:getAggregateKdsOrderStatus(items,OrderStatus.ONGOING),
        absorbFee:process.env.TOYYIBPAY_PLATFORM_PAYS_FEES === 'true'};
      returnPath = '/?r=' + encodeURIComponent(store.slug);
    } else if (source === 'admin_shop') {
      const { items, customer } = body;
      if (!customer?.name || !customer.email || !customer.phone || !Array.isArray(items) ||
          !items.length || items.length > 100) return bad('Invalid customer or cart.');
      const quantities = new Map<string,number>();
      for (const item of items) {
        if (!item?.id || !Number.isInteger(item.quantity) || item.quantity < 1 ||
            item.quantity > 99 || quantities.has(item.id)) return bad('Invalid cart.');
        quantities.set(item.id, item.quantity);
      }
      const { data, error } = await db.from('admin_sold_items').select('id,name,sku,description,price,image_url')
        .in('id', [...quantities.keys()]).eq('is_active', true);
      if (error) throw error;
      if (data.length !== items.length || data.some(row => !(sen(row.price) > 0))) return bad('Cart items unavailable.');
      const products = data.map(row => ({ ...row, imageUrl: row.image_url, quantity: quantities.get(row.id)! }));
      amount = products.reduce((sum, row) => sum + sen(row.price) * row.quantity, 0);
      bill.kind = 'shop';
      bill.shop_data = { id: 'shop_' + randomUUID(), customer, items: products, total: amount / 100, currency: 'MYR' };
      returnPath = '/shop?shop=success';
    } else {
      const vendor = billingVendor(req.headers.cookie || '', restaurantId);
      if (!vendor) return res.status(401).json({error:'Please sign in again as the vendor to pay.'});
      const { data: user, error } = await db.from('users').select('is_active').eq('role','VENDOR')
        .eq('id',vendor).eq('restaurant_id',restaurantId).single();
      if (error || !user) return res.status(403).end();
      bill.restaurant_id = restaurantId;
      if (source === 'wallet_topup' && user.is_active) {
        amount = sen(body.amount);
        bill.kind = 'wallet';
        returnPath = '/?payment=success&source=wallet_topup';
      } else {
        const { data: sub, error } = await db.from('subscriptions').select('*').eq('restaurant_id',restaurantId).single();
        if (error || !sub) return bad('Subscription unavailable.');
        if (!user.is_active && (source !== 'resume' || sub.status !== 'pending_payment')) return res.status(403).end();
        if (sub.stripe_subscription_id && !sub.cancel_at_period_end && !['canceled','unpaid'].includes(sub.status))
          return bad('Turn off Stripe auto-renew before switching to ToyyibPay.');
        if (sub.pending_plan_id) return bad('A prepaid plan change is pending. Contact support before paying again.');
        const {data: proofs, error: proofError} = await db.from('duitnow_payments').select('id')
          .eq('restaurant_id',restaurantId).eq('status','pending').limit(1);
        if (proofError) throw proofError;
        if (proofs.length) return bad('A DuitNow payment is awaiting review. Check its status before paying again.');
        const plan = PRICING_PLANS.find(p => p.id === (source === 'resume' ? sub.plan_id : body.planId));
        const interval = source === 'resume' ? sub.billing_interval : body.billingInterval;
        if (!plan || !['annual','monthly'].includes(interval)) return bad('Invalid plan or interval.');
        amount = sen(interval === 'annual' ? plan.annualPrice * 12 : plan.price);
        bill.kind = 'subscription';
        bill.plan_id = plan.id;
        bill.billing_interval = interval;
        returnPath = '/?payment=success&source=upgrade';
      }
    }
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 99999999) return bad('Invalid amount.');
    const { error } = await db.from('toyyibpay_bills').insert({ ...bill, amount_sen: amount });
    if (error) throw error;
    const result = await post('createBill', {
      categoryCode: category, billName: 'QuickServe ' + bill.kind,
      billDescription: 'QuickServe ' + (bill.plan_id || bill.kind) + ' ' + (bill.billing_interval || 'payment'),
      billAmount: String(amount), billPriceSetting: '1', billPayorInfo: '0', billPaymentChannel: '2',
      billExternalReferenceNo: id, billExpiryDays: '1',
      billCallbackUrl: app + '/api/toyyibpay?action=callback',
      billReturnUrl: app + returnPath + (source === 'storefront' ? '&shop_bill=tp_' : '&checkout_session_id=tp_') + id,
    });
    const code = result?.[0]?.BillCode;
    if (typeof code !== 'string' || !/^[a-z0-9]+$/i.test(code)) throw new Error('Bill creation failed');
    const saved = await db.from('toyyibpay_bills').update({bill_code: code}).eq('id', id).select('id').single();
    if (saved.error) throw saved.error;
    return res.json({ url: base + '/' + code });
  } catch (error: any) {
    console.error('ToyyibPay request failed', action, error?.code || error?.name);
    return res.status(502).json({error:'Unable to complete payment processing. Check your payment history before retrying.'});
  }
}
