import { createHash, timingSafeEqual } from 'node:crypto';

export function validCallback(body: Record<string, string>, secret: string) {
  if (!secret || !body?.order_id || !body.refno || !body.status || !/^[a-f0-9]{32}$/i.test(body.hash)) return false;
  const expected = createHash('md5')
    .update(secret + body.status + body.order_id + body.refno + 'ok').digest();
  return timingSafeEqual(expected, Buffer.from(body.hash, 'hex'));
}

export function sen(value: unknown) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(String(value))) return NaN;
  return Math.round(Number(value) * 100);
}

export function verifiedTransaction(rows: any, id: string, amountSen: number) {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (String(row?.billpaymentStatus) !== '1' || row.billExternalReferenceNo !== id ||
        sen(row.billpaymentAmount) !== amountSen || !row.billpaymentInvoiceNo) continue;
    const parts = /^(\d\d)-(\d\d)-(\d{4}) (\d\d:\d\d:\d\d)$/.exec(row.billPaymentDate);
    if (!parts) continue;
    const iso = parts[3] + '-' + parts[2] + '-' + parts[1] + 'T' + parts[4];
    const paid = new Date(iso + '+08:00');
    if (!Number.isFinite(+paid) || new Date(+paid + 28800000).toISOString().slice(0,19) !== iso) continue;
    const fee = sen(row.transactionCharge);
    if (!Number.isFinite(fee)) continue;
    return { paidAt: paid.toISOString(), invoice: row.billpaymentInvoiceNo, fee: fee / 100 };
  }
  return null;
}
