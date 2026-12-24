import { scopeDatabase } from './scopedDatabase';

import { createClient } from '@supabase/supabase-js';

const supabaseUrl = 'https://anknjpuiklglykguneax.supabase.co';
const supabaseAnonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFua25qcHVpa2xnbHlrZ3VuZWF4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE5ODkwNTAsImV4cCI6MjA4NzU2NTA1MH0.DUMHeKg0v-1oI9nLT-nZP9cg1eYPI0R4fRNBzE9K2MI';

import { testTables } from './browserDatabaseMode';
export { testTables };
export const supabase = scopeDatabase(createClient((import.meta as any).env?.VITE_SUPABASE_URL || supabaseUrl, (import.meta as any).env?.VITE_SUPABASE_ANON_KEY || supabaseAnonKey,
  testTables ? { auth: { persistSession:false, autoRefreshToken:false, detectSessionInUrl:false, storageKey:'qs-test-auth' } } : {}
), testTables);
