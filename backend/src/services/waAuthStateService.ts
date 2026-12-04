import {
  AuthenticationCreds,
  AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import { supabase } from '../config/supabase.js';

export interface AuthStateHandle {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAll: () => Promise<void>;
  getStats: () => { cachedKeys: number; dbEnabled: boolean; seededFromLegacy: boolean };
}

const IGNORED_DB_KEY_TYPES = new Set([
  'sender-key',
  'sender-key-memory',
  'app-state-sync-version',
]);

const LEGACY_PREFIXES: Array<{ prefix: string; type: string }> = [
  { prefix: 'app-state-sync-key-', type: 'app-state-sync-key' },
  { prefix: 'pre-key-', type: 'pre-key' },
  { prefix: 'session-', type: 'session' },
  { prefix: 'lid-mapping-', type: 'lid-mapping' },
  { prefix: 'device-list-', type: 'device-list' },
  { prefix: 'tctoken-', type: 'tctoken' },
];

function normalizeKeyId(id: string): string {
  return String(id || '').replace(/\//g, '__').replace(/:/g, '-');
}

function makeCacheKey(type: string, id: string): string {
  return `${type}:${normalizeKeyId(id)}`;
}

/**
 * AuthState de Baileys respaldado en Supabase (`wa_auth_keys`) con caché total en RAM (write-through).
 *
 * Diseño optimizado para Supabase Free (5 GB/mes egress):
 * - Al arrancar: 1 sola consulta `SELECT key_type, key_id, value_json` para hidratar RAM.
 * - `keys.get()`: lee 100% desde RAM -> 0 bytes de egress por mensaje.
 * - `keys.set()` y `saveCreds()`: actualiza RAM de inmediato y persiste por lote con
 *   `upsert` / `delete` SIN `.select()` (tráfico de subida, respuesta mínima ~200 bytes).
 * - Si `wa_auth_keys` está vacía al arrancar por primera vez, siembra de forma NO destructiva
 *   desde `complejos.whatsapp_token` (sin borrar ni modificar la columna vieja) para evitar re-escanear QR.
 */
export class WaAuthStateService {
  public static async load(sessionId: string = 'primary'): Promise<AuthStateHandle> {
    const ramCache = new Map<string, any>();
    let dbEnabled = true;
    let seededFromLegacy = false;

    const handleTableMissing = (error: any): boolean => {
      const code = String(error?.code || '');
      const msg = String(error?.message || '');
      if (code === '42P01' || code === 'PGRST205' || msg.includes('wa_auth_keys')) {
        if (dbEnabled) {
          dbEnabled = false;
          console.warn(
            '[WaAuthState] ⚠️ Tabla wa_auth_keys no existe aún en Supabase; ejecuta database/migrations/002_wa_auth_and_lock.sql. Operando en RAM temporalmente.'
          );
        }
        return true;
      }
      return false;
    };

    // 1. Carga única al arrancar (1 lectura filtrada por session_id, sin SELECT *)
    try {
      const { data: rows, error } = await supabase
        .from('wa_auth_keys')
        .select('key_type, key_id, value_json')
        .eq('session_id', sessionId);

      if (error) {
        handleTableMissing(error);
      } else if (rows && rows.length > 0) {
        for (const row of rows) {
          if (IGNORED_DB_KEY_TYPES.has(row.key_type)) continue;
          try {
            const parsed = JSON.parse(row.value_json, BufferJSON.reviver);
            ramCache.set(makeCacheKey(row.key_type, row.key_id), parsed);
          } catch (parseErr: any) {
            console.warn(
              `[WaAuthState] Llave corrupta omitida (${row.key_type}:${row.key_id}):`,
              parseErr?.message || parseErr
            );
          }
        }
        console.log(`💾 [WaAuthState] Sesión hidratada desde wa_auth_keys (${ramCache.size} llaves en RAM).`);
      }
    } catch (err: any) {
      console.error('[WaAuthState] Error cargando wa_auth_keys:', err?.message || err);
    }

    // 2. Siembra única NO destructiva desde complejos.whatsapp_token si wa_auth_keys está vacía
    if (!ramCache.has(makeCacheKey('creds', 'main'))) {
      const seeded = await this.seedFromLegacyBlob(sessionId, ramCache, dbEnabled);
      seededFromLegacy = seeded;
    }

    const creds: AuthenticationCreds = ramCache.get(makeCacheKey('creds', 'main')) || initAuthCreds();
    ramCache.set(makeCacheKey('creds', 'main'), creds);

    const saveCreds = async (): Promise<void> => {
      ramCache.set(makeCacheKey('creds', 'main'), creds);
      if (!dbEnabled) return;
      try {
        const { error } = await supabase.from('wa_auth_keys').upsert(
          {
            session_id: sessionId,
            key_type: 'creds',
            key_id: 'main',
            value_json: JSON.stringify(creds, BufferJSON.replacer),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'session_id,key_type,key_id' }
        );
        if (error && !handleTableMissing(error)) {
          console.error('[WaAuthState] Error guardando creds en wa_auth_keys:', error.message);
        }
      } catch (err: any) {
        console.error('[WaAuthState] Excepción guardando creds:', err?.message || err);
      }
    };

    const keys: AuthenticationState['keys'] = {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          let value = ramCache.get(makeCacheKey(String(type), id));
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          if (value !== undefined && value !== null) {
            result[id] = value;
          }
        }
        return result;
      },

      set: async (data) => {
        const toUpsert: Array<{
          session_id: string;
          key_type: string;
          key_id: string;
          value_json: string;
          updated_at: string;
        }> = [];
        const toDelete: Array<{ key_type: string; key_id: string }> = [];
        const nowIso = new Date().toISOString();

        for (const category of Object.keys(data || {})) {
          const entries = (data as any)[category];
          if (!entries) continue;

          for (const rawId of Object.keys(entries)) {
            const value = entries[rawId];
            const normId = normalizeKeyId(rawId);
            const cacheKey = makeCacheKey(category, normId);

            if (value !== null && value !== undefined) {
              ramCache.set(cacheKey, value);
              if (!IGNORED_DB_KEY_TYPES.has(category)) {
                toUpsert.push({
                  session_id: sessionId,
                  key_type: category,
                  key_id: normId,
                  value_json: JSON.stringify(value, BufferJSON.replacer),
                  updated_at: nowIso,
                });
              }
            } else {
              ramCache.delete(cacheKey);
              if (!IGNORED_DB_KEY_TYPES.has(category)) {
                toDelete.push({ key_type: category, key_id: normId });
              }
            }
          }
        }

        if (!dbEnabled) return;

        // Escritura inmediata en lote SIN .select() -> ~0 egress
        if (toUpsert.length > 0) {
          try {
            const { error } = await supabase
              .from('wa_auth_keys')
              .upsert(toUpsert, { onConflict: 'session_id,key_type,key_id' });
            if (error && !handleTableMissing(error)) {
              console.error('[WaAuthState] Error guardando lote de llaves:', error.message);
            }
          } catch (err: any) {
            console.error('[WaAuthState] Excepción guardando llaves:', err?.message || err);
          }
        }

        if (toDelete.length > 0) {
          for (const item of toDelete) {
            try {
              const { error } = await supabase
                .from('wa_auth_keys')
                .delete()
                .eq('session_id', sessionId)
                .eq('key_type', item.key_type)
                .eq('key_id', item.key_id);
              if (error && !handleTableMissing(error)) {
                console.warn('[WaAuthState] Error eliminando llave:', error.message);
              }
            } catch {}
          }
        }
      },
    };

    const clearAll = async (): Promise<void> => {
      ramCache.clear();
      if (!dbEnabled) return;
      try {
        const { error } = await supabase
          .from('wa_auth_keys')
          .delete()
          .eq('session_id', sessionId);
        if (error && !handleTableMissing(error)) {
          console.error('[WaAuthState] Error limpiando wa_auth_keys:', error.message);
        }
      } catch (err: any) {
        console.error('[WaAuthState] Excepción limpiando wa_auth_keys:', err?.message || err);
      }
    };

    return {
      state: { creds, keys },
      saveCreds,
      clearAll,
      getStats: () => ({ cachedKeys: ramCache.size, dbEnabled, seededFromLegacy }),
    };
  }

  /**
   * Migración única y NO destructiva desde complejos.whatsapp_token -> wa_auth_keys.
   * Nunca modifica ni borra complejos.whatsapp_token (queda intacto como respaldo de rollback).
   */
  private static async seedFromLegacyBlob(
    sessionId: string,
    ramCache: Map<string, any>,
    dbEnabled: boolean
  ): Promise<boolean> {
    try {
      const { data: comp, error } = await supabase
        .from('complejos')
        .select('whatsapp_token')
        .order('nombre')
        .limit(1)
        .maybeSingle();

      if (error || !comp?.whatsapp_token || !comp.whatsapp_token.includes('"creds.json"')) {
        return false;
      }

      const bundle = JSON.parse(comp.whatsapp_token) as Record<string, string>;
      const rowsToInsert: Array<{
        session_id: string;
        key_type: string;
        key_id: string;
        value_json: string;
        updated_at: string;
      }> = [];
      const nowIso = new Date().toISOString();

      for (const [fileName, rawContent] of Object.entries(bundle)) {
        if (!fileName.endsWith('.json') || typeof rawContent !== 'string') continue;

        let keyType: string | null = null;
        let keyId: string | null = null;

        if (fileName === 'creds.json') {
          keyType = 'creds';
          keyId = 'main';
        } else {
          const matched = LEGACY_PREFIXES.find((p) => fileName.startsWith(p.prefix));
          if (!matched) continue;
          keyType = matched.type;
          keyId = normalizeKeyId(fileName.slice(matched.prefix.length, -'.json'.length));
        }

        if (!keyType || !keyId) continue;

        try {
          const parsed = JSON.parse(rawContent, BufferJSON.reviver);
          ramCache.set(makeCacheKey(keyType, keyId), parsed);
          rowsToInsert.push({
            session_id: sessionId,
            key_type: keyType,
            key_id: keyId,
            value_json: JSON.stringify(parsed, BufferJSON.replacer),
            updated_at: nowIso,
          });
        } catch {}
      }

      if (rowsToInsert.length === 0) return false;

      if (dbEnabled) {
        // Insertar en bloques de 100 sin .select() para no exceder payload ni generar egress
        for (let i = 0; i < rowsToInsert.length; i += 100) {
          const chunk = rowsToInsert.slice(i, i + 100);
          const { error: upErr } = await supabase
            .from('wa_auth_keys')
            .upsert(chunk, { onConflict: 'session_id,key_type,key_id' });
          if (upErr) {
            console.warn('[WaAuthState] Aviso sembrando bloque en wa_auth_keys:', upErr.message);
          }
        }
      }

      console.log(
        `🔄 [WaAuthState] Sesión migrada sin pérdida desde respaldo previo (${rowsToInsert.length} llaves; sin necesidad de re-escanear QR).`
      );
      return true;
    } catch (err: any) {
      console.warn('[WaAuthState] No se pudo sembrar desde respaldo previo:', err?.message || err);
      return false;
    }
  }
}
