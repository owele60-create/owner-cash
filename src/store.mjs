import { USE_SUPABASE } from './config.mjs';
import { createSupabaseStore } from './db-supabase.mjs';

const sqliteMod = !USE_SUPABASE ? await import('./db-sqlite-store.mjs') : null;

export function createStore({ dbPath } = {}) {
  if (USE_SUPABASE && !dbPath) {
    return createSupabaseStore();
  }
  if (!sqliteMod) {
    throw new Error('SQLite store is only available when USE_SUPABASE is false.');
  }
  return sqliteMod.createSqliteStore(dbPath);
}
