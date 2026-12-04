import { supabase } from '../config/supabase.js';

export interface WaPersistedSession {
  paso: string;
  complejoId?: string;
  reservaId?: string;
  linkEnviado?: boolean;
  linkEnviadoAt?: number;
  silenciadoHasta?: number | null;
  datosJson?: Record<string, any> | null;
  ultimoMensaje: number;
}

const SESSION_COLS =
  'telefono, paso, complejo_id, reserva_id, link_enviado, link_enviado_at, silenciado_hasta, datos_json, actualizado_en';

/**
 * Almacén de sesiones de conversación y silencios humanos con caché write-through en RAM.
 * - Lecturas repetidas: 100% desde RAM (0 bytes de egress a Supabase).
 * - Cache-miss (tras reinicio del contenedor): 1 consulta filtrada por PK (1 fila).
 * - Escrituras: upsert sin `.select()` para minimizar egress en Supabase Free.
 * - Fallback seguro a RAM si la migración 001_wa_sesiones.sql aún no se aplicó.
 */
export class SessionStoreService {
  private static cache = new Map<string, WaPersistedSession>();
  private static cargadosDesdeDb = new Set<string>();
  private static readonly MAX_CACHE = 1000;
  private static tablaDisponible = true;
  private static avisoTablaMostrado = false;

  public static normalizarClave(telefono: string): string {
    let d = String(telefono || '').replace(/\D/g, '');
    if (d.length === 10 && d.startsWith('3')) d = `57${d}`;
    return d;
  }

  private static asegurarCapacidad(): void {
    if (this.cache.size >= this.MAX_CACHE) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.cache.delete(oldestKey);
        this.cargadosDesdeDb.delete(oldestKey);
      }
    }
  }

  private static manejarErrorTabla(error: any): void {
    const code = String(error?.code || '');
    const msg = String(error?.message || '');
    if (code === '42P01' || code === 'PGRST205' || msg.includes('wa_sesiones')) {
      this.tablaDisponible = false;
      if (!this.avisoTablaMostrado) {
        this.avisoTablaMostrado = true;
        console.warn(
          '[SessionStore] ⚠️ Tabla wa_sesiones no existe aún en Supabase; operando en RAM hasta ejecutar database/migrations/001_wa_sesiones.sql.'
        );
      }
    }
  }

  /**
   * Obtiene la sesión desde RAM o, en cache-miss (ej. tras reinicio), carga 1 fila desde Supabase.
   */
  public static async obtener(telefono: string): Promise<WaPersistedSession | null> {
    const clave = this.normalizarClave(telefono);
    if (!clave) return null;

    if (this.cache.has(clave)) {
      return this.cache.get(clave)!;
    }

    if (!this.tablaDisponible || this.cargadosDesdeDb.has(clave)) {
      return null;
    }

    this.cargadosDesdeDb.add(clave);

    try {
      const { data, error } = await supabase
        .from('wa_sesiones')
        .select(SESSION_COLS)
        .eq('telefono', clave)
        .maybeSingle();

      if (error) {
        this.manejarErrorTabla(error);
        return null;
      }

      if (!data) return null;

      const actualizadoMs = data.actualizado_en ? new Date(data.actualizado_en).getTime() : Date.now();
      const record: WaPersistedSession = {
        paso: data.paso || 'INICIO',
        complejoId: data.complejo_id || undefined,
        reservaId: data.reserva_id || undefined,
        linkEnviado: Boolean(data.link_enviado),
        linkEnviadoAt: data.link_enviado_at ? Number(data.link_enviado_at) : undefined,
        silenciadoHasta: data.silenciado_hasta ? Number(data.silenciado_hasta) : null,
        datosJson: data.datos_json || null,
        ultimoMensaje: isNaN(actualizadoMs) ? Date.now() : actualizadoMs,
      };

      this.asegurarCapacidad();
      this.cache.set(clave, record);
      return record;
    } catch (err: any) {
      console.warn('[SessionStore] Error leyendo sesión de Supabase:', err?.message || err);
      return null;
    }
  }

  /**
   * Guarda estado de conversación en RAM y persiste en Supabase (write-through sin .select()).
   */
  public static guardarConversacion(
    telefono: string,
    payload: {
      paso: string;
      complejoId?: string;
      reservaId?: string;
      linkEnviado?: boolean;
      linkEnviadoAt?: number;
      datosJson?: Record<string, any> | null;
      ultimoMensaje: number;
    }
  ): void {
    const clave = this.normalizarClave(telefono);
    if (!clave) return;

    const prev = this.cache.get(clave);
    const merged: WaPersistedSession = {
      paso: payload.paso || 'INICIO',
      complejoId: payload.complejoId,
      reservaId: payload.reservaId,
      linkEnviado: Boolean(payload.linkEnviado),
      linkEnviadoAt: payload.linkEnviadoAt,
      silenciadoHasta: prev?.silenciadoHasta ?? null,
      datosJson: payload.datosJson ?? null,
      ultimoMensaje: payload.ultimoMensaje || Date.now(),
    };

    this.asegurarCapacidad();
    this.cache.set(clave, merged);
    this.cargadosDesdeDb.add(clave);

    if (!this.tablaDisponible) return;

    void (async () => {
      try {
        const { error } = await supabase.from('wa_sesiones').upsert(
          {
            telefono: clave,
            paso: merged.paso,
            complejo_id: merged.complejoId || null,
            reserva_id: merged.reservaId || null,
            link_enviado: Boolean(merged.linkEnviado),
            link_enviado_at: merged.linkEnviadoAt || null,
            silenciado_hasta: merged.silenciadoHasta || null,
            datos_json: merged.datosJson || null,
            actualizado_en: new Date(merged.ultimoMensaje).toISOString(),
          },
          { onConflict: 'telefono' }
        );
        if (error) this.manejarErrorTabla(error);
      } catch (err: any) {
        console.warn('[SessionStore] Error persistiendo sesión:', err?.message || err);
      }
    })();
  }

  /**
   * Guarda o limpia la marca de silencio humano temporal en RAM y Supabase (sin .select()).
   */
  public static guardarSilencio(telefono: string, silenciadoHastaMs: number | null): void {
    const clave = this.normalizarClave(telefono);
    if (!clave) return;

    const prev = this.cache.get(clave);
    const merged: WaPersistedSession = {
      paso: prev?.paso || 'INICIO',
      complejoId: prev?.complejoId,
      reservaId: prev?.reservaId,
      linkEnviado: prev?.linkEnviado ?? false,
      linkEnviadoAt: prev?.linkEnviadoAt,
      silenciadoHasta: silenciadoHastaMs,
      datosJson: prev?.datosJson ?? null,
      ultimoMensaje: prev?.ultimoMensaje || Date.now(),
    };

    this.asegurarCapacidad();
    this.cache.set(clave, merged);
    this.cargadosDesdeDb.add(clave);

    if (!this.tablaDisponible) return;

    void (async () => {
      try {
        const { error } = await supabase.from('wa_sesiones').upsert(
          {
            telefono: clave,
            paso: merged.paso,
            complejo_id: merged.complejoId || null,
            reserva_id: merged.reservaId || null,
            link_enviado: Boolean(merged.linkEnviado),
            link_enviado_at: merged.linkEnviadoAt || null,
            silenciado_hasta: silenciadoHastaMs,
            datos_json: merged.datosJson || null,
            actualizado_en: new Date().toISOString(),
          },
          { onConflict: 'telefono' }
        );
        if (error) this.manejarErrorTabla(error);
      } catch (err: any) {
        console.warn('[SessionStore] Error persistiendo silencio:', err?.message || err);
      }
    })();
  }

  /**
   * Verifica si un chat está silenciado temporalmente (hidrata desde Supabase solo si no está en RAM).
   */
  public static async estaSilenciado(telefono: string): Promise<boolean> {
    const clave = this.normalizarClave(telefono);
    if (!clave) return false;

    const record = await this.obtener(clave);
    const exp = record?.silenciadoHasta;
    if (!exp) return false;
    if (Date.now() > exp) {
      this.guardarSilencio(clave, null);
      return false;
    }
    return true;
  }

  public static limpiarCache(telefono?: string): void {
    if (telefono) {
      const clave = this.normalizarClave(telefono);
      this.cache.delete(clave);
      this.cargadosDesdeDb.delete(clave);
    } else {
      this.cache.clear();
      this.cargadosDesdeDb.clear();
    }
  }
}
