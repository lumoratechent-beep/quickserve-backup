import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sen, validCallback, verifiedTransaction } from './toyyibpay';

test('callback signature binds status, external order and reference', () => {
  const hash = createHash('md5').update('key1orderrefok').digest('hex');
  const body = { status:'1',order_id:'order',refno:'ref',hash };
  assert.ok(validCallback(body,'key'));
  assert.ok(!validCallback({...body,status:'3'},'key'));
  assert.ok(!validCallback({...body,hash:'bad'},'key'));
});

test('only a matching successful provider transaction confirms a payment', () => {
  const row = { billpaymentStatus:'1', billExternalReferenceNo:'order', billpaymentAmount:'10.00',
    billpaymentInvoiceNo:'invoice', billPaymentDate:'02-03-2021 16:24:25', transactionCharge:'1.00' };
  assert.deepEqual(verifiedTransaction([row],'order',1000),
    {invoice:'invoice',paidAt:'2021-03-02T08:24:25.000Z',fee:1});
  for (const patch of [{billpaymentStatus:'2'}, {billpaymentStatus:'3'}, {billExternalReferenceNo:'other'},
    {billpaymentAmount:'10.01'}, {billPaymentDate:'31-02-2021 16:24:25'}, {billpaymentInvoiceNo:null}]) {
    assert.equal(verifiedTransaction([{...row,...patch}],'order',1000), null);
  }
  assert.equal(sen('10.10'),1010);
  assert.ok(Number.isNaN(sen('10.001')));
});

test('vendor checkout signs a fixed server-priced bill and ignores browser amount and expiry', async t => {
  const {default: handler} = await import('../api/toyyibpay');
  const {setBillingCookie} = await import('./billingSession');
  const old = {...process.env};
  Object.assign(process.env,{TOYYIBPAY_ENV:'sandbox',SUPABASE_URL:'https://test.invalid',
    SUPABASE_SERVICE_KEY:'test',APP_URL:'https://example.invalid',TOYYIBPAY_CATEGORY_CODE:'cat',
    TOYYIBPAY_SECRET_KEY:'test',VERCEL_ENV:'production',VERCEL_PROJECT_ID:'prj_YpDZxlUtfhdYighfcS42DjXBRQR5'});
  t.after(()=>{process.env = old;});
  let cookie = '';
  setBillingCookie({setHeader:(_:string,v:string)=>{cookie=v.split(';')[0];}},
    {role:'VENDOR',id:'vendor',restaurant_id:'restaurant'});
  const calls: string[] = [];
  t.mock.method(globalThis,'fetch',async(input: any, init:any)=>{
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/createBill')) {
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('billAmount'),'50400');
      assert.equal(params.get('billPriceSetting'),'1');
      assert.equal(params.get('billCallbackUrl'),'https://example.invalid/api/toyyibpay?action=callback');
      assert.ok(params.get('billReturnUrl')?.endsWith('tp_' + params.get('billExternalReferenceNo')));
      return Response.json([{BillCode:'abc123'}]);
    }
    if (url.includes('/test_users?')) return Response.json({is_active:true});
    if (url.includes('/test_subscriptions?')) return Response.json({status:'active'});
    if (url.includes('/test_duitnow_payments?')) return Response.json([]);
    if (url.includes('/test_toyyibpay_bills')) return Response.json({id:'ok'});
    throw new Error('Unexpected request');
  });
  const req:any = {method:'POST',query:{action:'create'},headers:{cookie},body:{
    restaurantId:'restaurant',source:'renew',planId:'pro',billingInterval:'annual',amount:1,renewFrom:'2099-01-01',
  }};
  const res:any = {status(n:number){this.code=n;return this;},json(value:any){this.value=value;}};
  await handler(req,res);
  assert.equal(res.value.url,'https://dev.toyyibpay.com/abc123');
  const count = calls.length;
  req.body.restaurantId='other';
  await handler(req,res);
  assert.equal(res.code,401);
  assert.equal(calls.length,count);
});
