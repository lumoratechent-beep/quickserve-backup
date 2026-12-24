# QuickServe billing and ToyyibPay

## Shared Supabase database

QuickServe uses two Vercel projects and one Supabase project. The primary deployment of **quickserve-uat** runs sandbox checkout and uses the public.test_ tables. **quickserve-prd** uses the original tables. Vercel labels both projects' primary deployments Production. Routing uses the project ID, Git branch and server environment. Requests cannot supply a table prefix or payment mode.

1. After [067](../supabase/migrations/067_toyyibpay.sql), apply [068](../supabase/migrations/068_uat_test_tables.sql) once in the shared project's SQL Editor. Do not repeat 067. Its permissions already affect production. Older admin screens that write directly to subscriptions require the new server-backed admin actions.
2. Configure the primary target on quickserve-uat with TOYYIBPAY_ENV=sandbox, APP_URL=https://quickserve-uat.vercel.app and the two sensitive ToyyibPay values from the [sandbox](https://dev.toyyibpay.com). Keep SUPABASE_SERVICE_KEY on the server. Set CRON_SECRET for scheduled cleanup. Only the VITE_ settings belong in the browser. See [.env.example](../.env.example).
3. Deploy the matching UAT code after the migration. Sign out of any old session and open a private browser window. Confirm the UAT badge before entering test data. Register a fresh test vendor with fictitious contact details and a unique test password. Live accounts, menus, wallets and subscription dates are never seeded. One RM1 sample item is included at /shop. UAT restaurant checkout uses guest mode to avoid creating real Supabase Auth users.
4. Allow public POST callbacks at /api/toyyibpay?action=callback. Only the stable UAT origin should receive callbacks for this project. Local checkout needs a public HTTPS tunnel and a matching APP_URL. Use Node 24 with `node --env-file=.env.uat.local --import tsx server.ts` and supply the server variables locally. Local builds default to test tables.
5. Test the cases below. Look for test_toyyibpay_bills, test_subscriptions, test_subscription_expiry_history, test_billing_records, test_subscription_payments, test_wallet_transactions, test_orders, test_admin_shop_orders and test_admin_quotations. The SQL routines test_settle_toyyibpay and test_purchase_wallet_term modify test rows only. Missing test tables or functions should fail without retrying live objects.
6. Keep sandbox keys off quickserve-prd. Configure live checkout separately only after acceptance testing. Keep Stripe credentials and webhook while live recurring accounts remain. No existing Stripe subscription is automatically canceled.

Test tables are independent snapshots of the column definitions. New schema changes must also be applied to the test equivalents. This routing separates normal application activity. Both projects still possess a service role key capable of accessing the same database. Use synthetic data only. Test tables supporting browser reads and writes are accessible through the project's public API. Never copy live passwords or customer data. Blob uploads and external services are outside table isolation.

## Access and renewal review

| Area | Behavior |
| --- | --- |
| Registration | A 30-day trial starts at signup without card collection. The public [ToyyibPay API](https://toyyibpay.com/apireference/) documents one-time bills. [Recurring debit](https://www.toyyibpay.com/solutions/) is listed as coming soon. |
| Expiry | Start at the later of payment and existing expiry. Add one calendar month or year in Asia/Kuala_Lumpur. Clamp to the last available day. For example, 31 January 2028 at 09:30 becomes 29 February at 09:30. The following term starts from the resulting day. Existing expiry dates are preserved until renewal. |
| Plan changes | ToyyibPay and wallet changes switch tier immediately after confirmation at full price and carry forward unused time. Resolve pending prepaid plan changes first. Existing Stripe subscribers must turn off auto-renew before switching. |
| Validity | Missing subscription, invalid expiry, explicit lock, canceled, unpaid or pending payment blocks access. Trialing uses trial_end. Active and past_due use current_period_end with trial_end as fallback. Past due shows an urgent reminder. Access ends at the exact expiry, subject to the POS timer refreshing every 30 seconds. Reminders start three days before expiry and become urgent on the last day. |
| Features | POS, kitchen, tableside submission, storefront and restaurant exports use subscription validity. Tableside and storefront require Pro or Pro Plus. Kitchen requires Pro Plus. Feature installation is still required. |
| Exceptions | Billing and on-screen POS reports remain reachable during lockout. Back Office retains role checks. Scheduled access_lock_at can override expiry for provisional DuitNow access. Renewals clear admin and expiry locks alike. |
| Limits | Cached client state and UI checks do not authorize every database operation. Existing direct order writes, legacy login and database read policies still need separate review for tenant isolation. |

## Settlement checks

The server creates a fixed MYR bill in sen. Callback signatures are checked. Both callback and browser confirmation look up the transaction with ToyyibPay and verify the stored bill, external reference, successful status, amount, invoice and Malaysia payment time. Each bill settles once inside a database transaction. Failed or pending attempts leave paid_at empty.

- Test trial, early, expired and annual renewals. Inspect subscriptions, subscription_expiry_history, subscription_payments and billing_records.
- Top up a wallet and spend the balance. Deposits credit the full amount. An insufficient balance must leave the expiry unchanged.
- Pay for a QuickServe /shop item. Verify one admin_shop_orders row and a paid invoice in admin_quotations.
- Test a restaurant with online shop and online payment enabled. Verify menu pricing, add-ons, delivery fee and order routing. Its wallet receives the total less the reported fee by default. Set TOYYIBPAY_PLATFORM_PAYS_FEES=true to credit the full total. Bank payouts remain separate.
- Test failure, pending status, duplicate notification and a browser return without a callback. Retry delayed verification by posting JSON to `/api/toyyibpay?action=confirm` with checkoutSessionId set to tp_ followed by the private bill UUID. Protect the UUID because it can retrieve the paid shop invoice. Review any repeated provider charges for the same bill manually.
- Run `node --import tsx --test lib/*.test.ts` and `npm run build`.
