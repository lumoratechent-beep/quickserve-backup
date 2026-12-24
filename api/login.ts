import { setBillingCookie } from '../lib/billingSession.js';

import { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '../lib/serverDatabase.js';

const supabaseUrl = 'https://anknjpuiklglykguneax.supabase.co';
const supabaseAnonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFua25qcHVpa2xnbHlrZ3VuZWF4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE5ODkwNTAsImV4cCI6MjA4NzU2NTA1MH0.DUMHeKg0v-1oI9nLT-nZP9cg1eYPI0R4fRNBzE9K2MI';
const supabase = createClient(process.env.SUPABASE_URL || supabaseUrl, process.env.SUPABASE_SERVICE_KEY || supabaseAnonKey);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Handle CORS if needed, but same-origin should be fine
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  try {
    const { data, error } = await supabase
      .from('users')
      .select('id, username, role, restaurant_id, is_active, email, phone, password, kitchen_categories')
      .eq('username', username)
      .eq('password', password)
      .single();

    if (error || !data) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    setBillingCookie(res, data);
    if (data.is_active === false) {
      // Return restaurant_id so the frontend can offer "Continue Registration"
      return res.status(403).json({
        error: 'Your account is not yet active. Complete payment for a pending registration or contact support.',
        code: 'ACCOUNT_INACTIVE',
        restaurantId: data.restaurant_id,
      });
    }

    // Block KITCHEN users if the restaurant's Kitchen Display System is disabled
    if (data.role === 'KITCHEN' && data.restaurant_id) {
      const { data: restaurantData, error: restaurantError } = await supabase
        .from('restaurants')
        .select('kitchen_enabled')
        .eq('id', data.restaurant_id)
        .single();

      if (restaurantError || !restaurantData || restaurantData.kitchen_enabled !== true) {
        return res.status(403).json({ error: 'Kitchen Display System is disabled for this restaurant. Contact your manager.' });
      }
    }

    // Block ORDER_TAKER users if tableside ordering is disabled for their restaurant
    if (data.role === 'ORDER_TAKER' && data.restaurant_id) {
      const { data: restaurantData, error: restaurantError } = await supabase
        .from('restaurants')
        .select('settings')
        .eq('id', data.restaurant_id)
        .single();

      const tablesideEnabled = restaurantData?.settings?.features?.tablesideOrderingEnabled;
      if (restaurantError || !restaurantData || !tablesideEnabled) {
        return res.status(403).json({ error: 'Tableside Ordering is disabled for this restaurant. Contact your manager.' });
      }
    }

    // Map to camelCase to match frontend User interface
    const userResponse = {
      id: data.id,
      username: data.username,
      role: data.role,
      restaurantId: data.restaurant_id,
      isActive: data.is_active,
      email: data.email,
      phone: data.phone,
      kitchenCategories: data.kitchen_categories || undefined,
    };

    return res.status(200).json(userResponse);
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
