begin;

alter table public.subscription_payments drop constraint if exists subscription_payments_provider_check;
alter table public.subscription_payments add constraint subscription_payments_provider_check
  check (provider in ('stripe','wallet','duitnow','toyyibpay'));

-- Private checkout snapshots. Browser clients must never set prices or settlement state.
create table public.toyyibpay_bills (
  id uuid primary key default gen_random_uuid(),
  environment text not null check (environment in ('sandbox','live')),
  kind text not null check (kind in ('subscription','wallet','shop','storefront')),
  restaurant_id uuid references public.restaurants(id),
  plan_id text check (plan_id in ('basic','pro','pro_plus')),
  billing_interval text check (billing_interval in ('monthly','annual')),
  shop_data jsonb,
  amount_sen integer not null check (amount_sen > 0),
  bill_code text,
  invoice_no text,
  paid_at timestamptz,
  transaction_fee numeric,
  created_at timestamptz not null default now(),
  unique(environment,bill_code),
  unique(environment,invoice_no),
  check (case when kind='shop' then shop_data is not null else restaurant_id is not null end),
  check (kind <> 'subscription' or (plan_id is not null and billing_interval is not null))
);
create index toyyibpay_restaurant_idx on public.toyyibpay_bills(restaurant_id,kind,paid_at);
alter table public.toyyibpay_bills enable row level security;
revoke all on public.toyyibpay_bills from public, anon, authenticated;
grant select, insert, update on public.toyyibpay_bills to service_role;

create function public.settle_toyyibpay(p_id uuid, p_code text, p_invoice text,
  p_paid_at timestamptz, p_fee numeric, p_quote jsonb)
returns void language plpgsql set search_path = public, pg_temp as $$
declare
  b toyyibpay_bills%rowtype;
  s subscriptions%rowtype;
  amount_rm numeric;
  starts timestamptz;
  ends timestamptz;
  ref text;
  record_id uuid;
begin
  select * into strict b from toyyibpay_bills where id=p_id and bill_code=p_code for update;
  if b.paid_at is not null then return; end if;
  if p_paid_at is null or p_invoice is null or p_invoice='' then raise exception 'Missing transaction'; end if;
  amount_rm := b.amount_sen / 100.0;
  ref := 'TP-' || b.bill_code;
  if b.kind='wallet' then
    insert into wallet_transactions (restaurant_id, amount, type, status, description, reference_code)
    values (b.restaurant_id,amount_rm,'deposit','completed','Wallet top up via ToyyibPay',ref);
  elsif b.kind='storefront' then
    insert into orders (id, restaurant_id, items, total, status, timestamp, customer_id, table_number,
      dining_type, location_name, remark, order_source, payment_method, amount_received)
    values (b.shop_data->>'id', b.restaurant_id, b.shop_data->'items', amount_rm, b.shop_data->>'status',
      (extract(epoch from p_paid_at)*1000)::bigint, b.shop_data->>'customer', 'Online', b.shop_data->>'dining',
      b.shop_data->>'location', b.shop_data->>'remark', 'online', 'ToyyibPay', amount_rm);
    insert into wallet_transactions (restaurant_id,order_id,amount,type,status,description,reference_code)
    values (b.restaurant_id,b.shop_data->>'id',
      case when b.shop_data->>'absorbFee'='true' then amount_rm else greatest(0,amount_rm-p_fee) end,
      'sale','completed','Online order via ToyyibPay',ref);
  elsif b.kind='shop' then
    insert into admin_shop_orders (id,customer_name,customer_email,customer_phone,company_name,total,status,order_data,paid_at)
    values (b.shop_data->>'id',b.shop_data#>>'{customer,name}',b.shop_data#>>'{customer,email}',
      b.shop_data#>>'{customer,phone}',b.shop_data#>>'{customer,company}',amount_rm,'paid',b.shop_data,p_paid_at);
    insert into admin_quotations (id,quote_no,customer_name,company_name,status,total,quote_data)
    values (p_quote->>'id',p_quote->>'quoteNo',p_quote->>'customerName',p_quote->>'companyName','paid',amount_rm,p_quote);
  else
    select * into strict s from subscriptions where restaurant_id=b.restaurant_id for update;
    if s.stripe_subscription_id is not null and s.cancel_at_period_end is not true
      and s.status not in ('canceled','unpaid') then raise exception 'Recurring billing still active'; end if;
    starts := greatest(p_paid_at, case when s.status='pending_payment' then null
      when s.status='trialing' then s.trial_end else coalesce(s.current_period_end,s.trial_end) end);
    ends := ((starts at time zone 'Asia/Kuala_Lumpur') +
      case when b.billing_interval='annual' then interval '1 year' else interval '1 month' end)
      at time zone 'Asia/Kuala_Lumpur';
    update subscriptions set plan_id=b.plan_id, billing_interval=b.billing_interval,
      current_period_start=starts,current_period_end=ends,status='active',
      stripe_subscription_id=null,cancel_at_period_end=true,
      pending_plan_id=null,pending_billing_interval=null,pending_change_effective_at=null,
      access_locked=false,access_lock_at=null,access_locked_at=null,updated_at=now()
      where id=s.id;
    update restaurants set kitchen_enabled=(b.plan_id='pro_plus') where id=b.restaurant_id;
    if s.status='pending_payment' then
      update users set is_active=true where restaurant_id=b.restaurant_id and role='VENDOR';
    end if;
    insert into billing_records (restaurant_id,description,amount,type,gross,fee,net,plan_id,
      restaurant_name,created_by,reference_code,created_at)
    values (b.restaurant_id,'ToyyibPay ' || b.plan_id || ' ' || b.billing_interval,amount_rm,
      'toyyibpay',amount_rm,p_fee,amount_rm-p_fee,b.plan_id,
      (select name from restaurants where id=b.restaurant_id),'toyyibpay',ref,p_paid_at)
      returning id into record_id;
    insert into subscription_payments (restaurant_id,provider,status,provider_reference,billing_record_id)
      values (b.restaurant_id,'toyyibpay','succeeded',b.bill_code,record_id);
  end if;
  update toyyibpay_bills set paid_at=p_paid_at, invoice_no=p_invoice, transaction_fee=p_fee where id=p_id;
end;
$$;
revoke all on function public.settle_toyyibpay(uuid,text,text,timestamptz,numeric,jsonb) from public, anon, authenticated;
grant execute on function public.settle_toyyibpay(uuid,text,text,timestamptz,numeric,jsonb) to service_role;
-- Serialize wallet renewals against gateway renewals for the same restaurant.
create function public.purchase_wallet_term(p_restaurant uuid, p_plan text, p_interval text,
  p_price numeric, p_expected_update timestamptz)
returns timestamptz language plpgsql set search_path = public, pg_temp as $$
declare
  s subscriptions%rowtype;
  available numeric;
  starts timestamptz;
  ends timestamptz;
  debit_id uuid;
  record_id uuid;
  ref text;
begin
  select * into strict s from subscriptions where restaurant_id=p_restaurant for update;
  if s.updated_at is distinct from p_expected_update or s.pending_plan_id is not null then
    raise exception 'Plan changed or pending. Refresh before paying.';
  end if;
  if s.stripe_subscription_id is not null and s.cancel_at_period_end is not true
    and s.status not in ('canceled','unpaid') then raise exception 'Turn off Stripe auto-renew first.'; end if;
  select coalesce(sum(case when type in ('deposit','sale') then amount else -amount end),0)
    into available from wallet_transactions where restaurant_id=p_restaurant and status='completed';
  if p_price is null or p_price<=0 or available<p_price then raise exception 'Insufficient wallet balance.'; end if;
  starts := greatest(now(), case when s.status='trialing' then s.trial_end
    when s.status<>'pending_payment' then coalesce(s.current_period_end,s.trial_end) end);
  ends := ((starts at time zone 'Asia/Kuala_Lumpur') +
    case when p_interval='annual' then interval '1 year' else interval '1 month' end)
    at time zone 'Asia/Kuala_Lumpur';
  update subscriptions set plan_id=p_plan,billing_interval=p_interval,current_period_start=starts,
    current_period_end=ends,status='active',access_locked=false,access_lock_at=null,access_locked_at=null,
    stripe_subscription_id=null,cancel_at_period_end=true,updated_at=now() where id=s.id;
  update restaurants set kitchen_enabled=(p_plan='pro_plus') where id=p_restaurant;
  insert into wallet_transactions(restaurant_id,amount,type,status,description)
    values (p_restaurant,p_price,'billing','completed','Subscription ' || p_plan || ' ' || p_interval)
    returning id,reference_code into debit_id,ref;
  ref := coalesce(ref,debit_id::text);
  insert into billing_records(restaurant_id,description,amount,type,gross,fee,net,plan_id,restaurant_name,created_by,reference_code)
    values(p_restaurant,'Wallet ' || p_plan || ' ' || p_interval,p_price,'wallet',p_price,0,p_price,p_plan,
      (select name from restaurants where id=p_restaurant),'wallet',ref) returning id into record_id;
  insert into subscription_payments(restaurant_id,provider,status,provider_reference,billing_record_id,wallet_transaction_id)
    values(p_restaurant,'wallet','succeeded',ref,record_id,debit_id);
  return ends;
end;
$$;
revoke all on function public.purchase_wallet_term(uuid,text,text,numeric,timestamptz) from public, anon, authenticated;
grant execute on function public.purchase_wallet_term(uuid,text,text,numeric,timestamptz) to service_role;

-- All subscription and ledger mutations now require a server-side role.
revoke insert,update,delete on public.subscriptions, public.subscription_payments,
  public.wallet_transactions, public.billing_records, public.duitnow_payments from anon, authenticated, public;
grant select,insert,update,delete on public.subscriptions, public.subscription_payments,
  public.wallet_transactions, public.billing_records, public.duitnow_payments to service_role;
revoke execute on function public.admin_set_subscription_expiry(uuid,timestamptz,text),
  public.admin_set_subscription_plan(uuid,text) from anon, authenticated, public;
grant execute on function public.admin_set_subscription_expiry(uuid,timestamptz,text),
  public.admin_set_subscription_plan(uuid,text) to service_role;
notify pgrst, 'reload schema';
commit;
