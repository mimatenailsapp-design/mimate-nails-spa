import { randomUUID } from 'node:crypto';
import { supabase } from '../config/supabase.js';

/**
 * Candado distribuido (lease) de instancia única sobre `wa_instance_lock`.
 * Garantiza que nunca haya dos contenedores con un socket Baileys activo a la vez
 * (elimina bucles de código 440 durante rolling deploys o instancias accidentales).
 *
 * Optimizado para Supabase Free:
 * - Renovación cada 60 s mediante `UPDATE` sin `.select()` (~0 egress).
 * - Fallback permisivo si la tabla `wa_instance_lock` aún no existe en Supabase.
 */
export class InstanceLockService {
  private static readonly LOCK_KEY = 'baileys_primary';
  private static readonly LEASE_TTL_MS = 150_000; // 2.5 min
  private static readonly RENEW_INTERVAL_MS = 60_000; // 60 s

  private static readonly ownerId =
    process.env.RENDER_INSTANCE_ID || `inst-${process.pid}-${randomUUID().slice(0, 8)}`;

  private static renewTimer: NodeJS.Timeout | null = null;
  private static hasLock = false;
  private static tablaDisponible = true;

  public static getOwnerId(): string {
    return this.ownerId;
  }

  public static isOwner(): boolean {
    return this.hasLock;
  }

  private static handleTableMissing(error: any): boolean {
    const code = String(error?.code || '');
    const msg = String(error?.message || '');
    if (code === '42P01' || code === 'PGRST205' || msg.includes('wa_instance_lock')) {
      if (this.tablaDisponible) {
        this.tablaDisponible = false;
        console.warn(
          '[InstanceLock] ⚠️ Tabla wa_instance_lock no existe aún en Supabase; ejecuta database/migrations/002_wa_auth_and_lock.sql.'
        );
      }
      return true;
    }
    return false;
  }

  /**
   * Intenta adquirir el lease de instancia única.
   * Retorna `true` si esta instancia es la dueña autorizada para abrir el socket.
   */
  public static async acquire(): Promise<boolean> {
    if (this.hasLock) return true;
    if (!this.tablaDisponible) {
      this.hasLock = true;
      return true;
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + this.LEASE_TTL_MS).toISOString();

    try {
      // 1. Consultar estado actual del candado (1 sola fila, 2 columnas)
      const { data: current, error: readErr } = await supabase
        .from('wa_instance_lock')
        .select('owner_id, expires_at')
        .eq('lock_key', this.LOCK_KEY)
        .maybeSingle();

      if (readErr) {
        if (this.handleTableMissing(readErr)) {
          this.hasLock = true;
          return true;
        }
        console.warn('[InstanceLock] Error leyendo candado:', readErr.message);
        return false;
      }

      if (!current) {
        // No existe fila: intentar inserción atómica (PK evita carreras entre 2 instancias)
        const { error: insErr } = await supabase.from('wa_instance_lock').insert({
          lock_key: this.LOCK_KEY,
          owner_id: this.ownerId,
          acquired_at: nowIso,
          expires_at: expiresIso,
        });
        if (insErr) {
          if (insErr.code === '23505') return false; // Otra instancia ganó la carrera
          if (this.handleTableMissing(insErr)) {
            this.hasLock = true;
            return true;
          }
          return false;
        }
        this.markAcquired();
        return true;
      }

      const expMs = new Date(current.expires_at).getTime();
      const isExpired = isNaN(expMs) || expMs <= now.getTime();
      const isMine = current.owner_id === this.ownerId;

      if (!isMine && !isExpired) {
        const restanteSeg = Math.max(1, Math.round((expMs - now.getTime()) / 1000));
        console.log(
          `⏳ [InstanceLock] Otra instancia activa (${current.owner_id}) posee la sesión (expira en ~${restanteSeg}s). Esperando en modo pasivo...`
        );
        return false;
      }

      // Tomar el candado solo si sigue perteneciendo al mismo dueño previo (compare-and-swap)
      const { data: updated, error: updErr } = await supabase
        .from('wa_instance_lock')
        .update({
          owner_id: this.ownerId,
          acquired_at: nowIso,
          expires_at: expiresIso,
        })
        .eq('lock_key', this.LOCK_KEY)
        .eq('owner_id', current.owner_id)
        .select('owner_id')
        .maybeSingle();

      if (updErr || updated?.owner_id !== this.ownerId) {
        return false;
      }

      this.markAcquired();
      return true;
    } catch (err: any) {
      console.warn('[InstanceLock] Excepción adquiriendo candado:', err?.message || err);
      return false;
    }
  }

  private static markAcquired(): void {
    this.hasLock = true;
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = setInterval(() => {
      void this.renew();
    }, this.RENEW_INTERVAL_MS);
    this.renewTimer.unref?.();
    console.log(`🔒 [InstanceLock] Lease adquirido por ${this.ownerId}.`);
  }

  /**
   * Renueva el lease cada 60 s con UPDATE sin `.select()` (~0 egress).
   */
  public static async renew(): Promise<void> {
    if (!this.hasLock || !this.tablaDisponible) return;
    try {
      const expiresIso = new Date(Date.now() + this.LEASE_TTL_MS).toISOString();
      const { error } = await supabase
        .from('wa_instance_lock')
        .update({ expires_at: expiresIso })
        .eq('lock_key', this.LOCK_KEY)
        .eq('owner_id', this.ownerId);

      if (error && !this.handleTableMissing(error)) {
        console.warn('[InstanceLock] Error renovando lease:', error.message);
      }
    } catch (err: any) {
      console.warn('[InstanceLock] Excepción renovando lease:', err?.message || err);
    }
  }

  /**
   * Libera el lease inmediatamente (en SIGTERM/SIGINT o al ceder por 440) sin `.select()`.
   */
  public static async release(): Promise<void> {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    const wasOwner = this.hasLock;
    this.hasLock = false;
    if (!wasOwner || !this.tablaDisponible) return;

    try {
      await supabase
        .from('wa_instance_lock')
        .delete()
        .eq('lock_key', this.LOCK_KEY)
        .eq('owner_id', this.ownerId);
      console.log(`🔓 [InstanceLock] Lease liberado por ${this.ownerId}.`);
    } catch {}
  }

  /** Solo para pruebas unitarias */
  public static _resetForTest(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    this.hasLock = false;
    this.tablaDisponible = true;
  }
}
