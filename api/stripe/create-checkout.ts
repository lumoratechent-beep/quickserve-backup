import type { VercelRequest, VercelResponse } from '@vercel/node';

export default function handler(_req: VercelRequest, res: VercelResponse) {
  return res.status(410).json({ error: 'Please refresh QuickServe to pay with ToyyibPay.' });
}
