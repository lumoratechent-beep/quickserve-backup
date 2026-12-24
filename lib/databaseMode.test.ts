import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { useTestTables } from './databaseMode';
import { scopeDatabase } from './scopedDatabase';

test('primary UAT deployment uses test tables, invalid live/sandbox combinations fail closed', () => {
  const uat = {VERCEL_PROJECT_ID:'prj_YpDZxlUtfhdYighfcS42DjXBRQR5',VERCEL_ENV:'production'};
  const live = {...uat,VERCEL_PROJECT_ID:'prj_2ue6xYKuNhZ0utl9GtOD7yUvk8aB'};
  assert.ok(useTestTables(uat));
  assert.ok(useTestTables({VERCEL_GIT_COMMIT_REF:'uat'}));
  assert.ok(useTestTables({TOYYIBPAY_ENV:'sandbox'}));
  assert.equal(useTestTables({...live,TOYYIBPAY_ENV:'live'}),false);
  assert.throws(()=>useTestTables({...uat,TOYYIBPAY_ENV:'live'}));
  assert.throws(()=>useTestTables({...live,TOYYIBPAY_ENV:'sandbox'}));
});

test('test database requests never retry against the live objects', async () => {
  const paths:string[] = [];
  const client = scopeDatabase(createClient('https://example.invalid','test',{
    global:{fetch:async url=>{
      paths.push(new URL(String(url)).pathname);
      return Response.json({message:'missing table'}, {status:404});
    }},
  }),true);
  await client.from('subscriptions').select('*');
  await client.from('wallet_transactions').insert({amount:1});
  await client.rpc('settle_toyyibpay',{});
  await client.rpc('purchase_wallet_term',{});
  assert.deepEqual(paths,[
    '/rest/v1/test_subscriptions','/rest/v1/test_wallet_transactions',
    '/rest/v1/rpc/test_settle_toyyibpay','/rest/v1/rpc/test_purchase_wallet_term',
  ]);
});
