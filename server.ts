import toyyibpay from './api/toyyibpay.js';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { put } from '@vercel/blob';
import multer from 'multer';
import path from 'path';
import { createClient, isUat } from './lib/serverDatabase.js';
import Stripe from 'stripe';
import { ensureAdminShopQuotationForSession } from './lib/adminShopOrders.js';

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.post('/api/toyyibpay', express.urlencoded({ extended: false }), (req,res) => toyyibpay(req as any,res as any));

  const supabaseUrl = 'https://anknjpuiklglykguneax.supabase.co';
  const supabaseAnonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFua25qcHVpa2xnbHlrZ3VuZWF4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE5ODkwNTAsImV4cCI6MjA4NzU2NTA1MH0.DUMHeKg0v-1oI9nLT-nZP9cg1eYPI0R4fRNBzE9K2MI';
  const supabaseAdmin = createClient(
    process.env.SUPABASE_URL || supabaseUrl,
    process.env.SUPABASE_SERVICE_KEY || supabaseAnonKey
  );
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY || '';
  const stripe = !isUat() && stripeSecretKey ? new Stripe(stripeSecretKey) : null;

  // Configure Multer for memory storage
  const upload = multer({ storage: multer.memoryStorage() });

  // API Routes
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.get('/api/e-receipt', async (req, res) => {
    const token = String(req.query.token || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) {
      return res.status(404).json({ error: 'Receipt not found.' });
    }
    if (!process.env.SUPABASE_SERVICE_KEY) {
      return res.status(503).json({ error: 'Receipt service is not configured locally.' });
    }
    const { data, error } = await supabaseAdmin
      .from('e_receipts')
      .select('snapshot,created_at,expires_at,revoked_at')
      .eq('id', token)
      .maybeSingle();
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (error) return res.status(500).json({ error: 'Unable to load this receipt.' });
    if (!data || data.revoked_at) return res.status(404).json({ error: 'Receipt not found.' });
    if (new Date(data.expires_at).getTime() <= Date.now()) {
      return res.status(410).json({ error: 'This e-receipt has expired. E-receipts are available for 60 days after payment.' });
    }
    const receipt = data.snapshot && typeof data.snapshot === 'object' ? { ...data.snapshot } : {};
    delete (receipt as Record<string, unknown>).remark;
    return res.json({ receipt, createdAt: data.created_at, expiresAt: data.expires_at });
  });

  app.post('/api/login', async (req,res) => {
    const { default: login } = await import('./api/login.js');
    return login(req as any,res as any);
  });

  app.get('/api/orders/report', async (req,res) => {
    const { default: report } = await import('./api/orders/report.js');
    return report(req as any,res as any);
  });

  app.post('/api/register', async (req,res) => {
    const { default: register } = await import('./api/register.js');
    return register(req as any,res as any);
  });
  app.all('/api/stripe/billing', async (req,res) => {
    const { default: billing } = await import('./api/stripe/billing.js');
    return billing(req as any,res as any);
  });
  app.all('/api/stripe/income', async (req,res) => {
    const { default: income } = await import('./api/stripe/income.js');
    return income(req as any,res as any);
  });
  app.all('/api/wallet', async (req,res) => {
    const { default: wallet } = await import('./api/wallet.js');
    return wallet(req as any,res as any);
  });

  app.post(['/api/stripe/confirm-shop-checkout', '/api/stripe/confirm-checkout'], async (req, res) => {
    const { checkoutSessionId } = req.body || {};
    if (!stripe) {
      return res.status(500).json({ error: 'STRIPE_SECRET_KEY is not configured.' });
    }
    if (!checkoutSessionId) {
      return res.status(400).json({ error: 'checkoutSessionId is required.' });
    }

    try {
      const session = await stripe.checkout.sessions.retrieve(checkoutSessionId);
      if (session.metadata?.source !== 'admin_shop') {
        return res.status(400).json({ error: 'This checkout session is not a QuickServe shop order.' });
      }
      if (session.status !== 'complete' || session.payment_status !== 'paid') {
        return res.status(409).json({
          error: 'Checkout session is not paid yet.',
          status: session.status,
          paymentStatus: session.payment_status,
        });
      }

      const quote = await ensureAdminShopQuotationForSession(supabaseAdmin, session);
      res.json({ success: true, quoteId: quote.id, quoteNo: quote.quoteNo, invoice: quote });
    } catch (error: any) {
      console.error('Confirm admin shop checkout error:', error);
      res.status(500).json({ error: error?.message || 'Failed to confirm shop checkout.' });
    }
  });

  app.post('/api/upload', upload.single('file'), async (req: any, res: any) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const filename = req.body.filename || `${Date.now()}-${req.file.originalname}`;
      
      // Upload to Vercel Blob
      // Note: BLOB_READ_WRITE_TOKEN must be set in environment variables
      const blob = await put(filename, req.file.buffer, {
        access: 'public',
      });

      res.json(blob);
    } catch (error) {
      console.error('Upload error:', error);
      res.status(500).json({ error: 'Upload failed' });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve('dist/index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
