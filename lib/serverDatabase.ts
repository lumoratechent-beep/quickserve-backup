import { createClient as supabaseClient } from '@supabase/supabase-js';
import { scopeDatabase } from './scopedDatabase.js';
import { useTestTables } from './databaseMode.js';

export const isUat = () => useTestTables(process.env);

export function createClient(url: string, key: string, options?: Parameters<typeof supabaseClient>[2]) {
  return scopeDatabase(supabaseClient(url, key, options), isUat());
}
