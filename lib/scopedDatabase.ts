import type { SupabaseClient } from '@supabase/supabase-js';

// Resolve every table and RPC at the client boundary, including calls in shared helpers.
// Missing test objects must fail instead of retrying against their live counterparts.
export function scopeDatabase(client: SupabaseClient, test: boolean): SupabaseClient {
  if (!test) return client;
  const from = client.from.bind(client);
  const rpc = client.rpc.bind(client);
  const channel = client.channel.bind(client);
  client.from = ((name: string) => from('test_' + name)) as typeof client.from;
  client.rpc = ((name: string, ...args: any[]) => rpc('test_' + name, ...args)) as typeof client.rpc;
  client.channel = (name, options) => {
    const scoped = channel('test_' + name, options);
    const on = scoped.on.bind(scoped);
    scoped.on = ((type: any, filter: any, callback: any) => {
      if (type === 'postgres_changes') {
        if (!filter.table) throw new Error('UAT requires a table-specific realtime subscription.');
        filter = {...filter, table: 'test_' + filter.table};
      }
      return on(type, filter, callback);
    }) as typeof scoped.on;
    return scoped;
  };
  return client;
}
