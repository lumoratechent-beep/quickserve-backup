import { useTestTables } from './databaseMode.js';
import { createHmac, timingSafeEqual } from 'node:crypto';

function sign(payload: string) {
  return createHmac('sha256', process.env.SUPABASE_SERVICE_KEY!).update((useTestTables(process.env) ? 'test-billing:' : 'billing:') + payload).digest('hex');
}

export function setBillingCookie(res: any, user: {id:string; role:string; restaurant_id:string}) {
  if (!process.env.SUPABASE_SERVICE_KEY || !['VENDOR','ADMIN'].includes(user.role)) return;
  const payload = [user.id, user.role === 'ADMIN' ? 'admin' : user.restaurant_id, Date.now() + 86400000].join('.');
  res.setHeader('Set-Cookie', 'qs_billing=' + payload + '.' + sign(payload) +
    '; Path=/api; Max-Age=86400; Secure; HttpOnly; SameSite=Lax');
}

export function billingVendor(cookie: string, restaurant: string) {
  if (!process.env.SUPABASE_SERVICE_KEY) return null;
  const value = cookie.match(/(?:^|;\s*)qs_billing=([^;]+)/)?.[1] || '';
  const [id, rid, expiry, mac] = value.split('.');
  if (!id || !rid || rid !== restaurant || !(Number(expiry) > Date.now()) || !/^[a-f0-9]{64}$/.test(mac)) return null;
  return timingSafeEqual(Buffer.from(mac), Buffer.from(sign([id,rid,expiry].join('.')))) ? id : null;
}

export async function billingAdmin(db: any, cookie = ''): Promise<boolean> {
  const id = billingVendor(cookie, 'admin');
  if (!id) return false;
  const {data} = await db.from('users').select('id').eq('id', id)
    .eq('role','ADMIN').eq('is_active',true).maybeSingle();
  return Boolean(data);
}
