import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  WASocket,
  proto,
  WAMessage,
  jidNormalizedUser,
  areJidsSameUser,
  isJidGroup,
  isJidBroadcast,
  isLidUser,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
// @ts-ignore
import qrcode from 'qrcode-terminal';
import { WhatsAppFlow, BotResponse } from '../bot/whatsappFlow.js';
import { AIReceptionistService } from './aiReceptionistService.js';
import { BookingService, Complejo, esIdentificadorLid } from './bookingService.js';
import { BotExclusionsService } from './botExclusionsService.js';
import { SessionStoreService } from './sessionStoreService.js';
import { WaAuthStateService, AuthStateHandle } from './waAuthStateService.js';
import { InstanceLockService } from './instanceLockService.js';
import { supabase } from '../config/supabase.js';

export type BaileysConnectionStatus =
  | 'DESCONECTADO'
  | 'ESPERANDO_CANDADO'
  | 'ESPERANDO_QR'
  | 'CONECTANDO'
  | 'CONECTADO'
  | 'SESION_EXPIRADA_401'
  | 'BLOQUEADO_O_INCOMPATIBLE';

export type DisconnectAction =
  | { accion: 'RECONECTAR_INMEDIATO'; motivo: string }
  | { accion: 'RECONECTAR_BACKOFF'; motivo: string }
  | { accion: 'DETENER_ALERTA_401'; motivo: string }
  | { accion: 'CEDER_SESION_440'; motivo: string }
  | { accion: 'DETENER_ALERTA_CRITICA'; motivo: string };

export class BaileysService {
  private static socket: WASocket | null = null;
  private static authHandle: AuthStateHandle | null = null;
  private static qrCode: string | null = null;
  private static statusConexion: BaileysConnectionStatus = 'DESCONECTADO';
  private static procesadosCache = new Set<string>();

  // IDs y marca temporal de envíos recientes del bot por destinatario (evita falsos silencios por ecos fromMe)
  private static botEnviadosIds = new Set<string>();
  private static enviosBotRecientesPorJid = new Map<string, number>();

  // Silencio temporal del bot por chat (atención humana en curso)
  private static silenciosTemporales = new Map<string, number>();
  private static readonly SILENCIO_HUMANO_MS = 1 * 60 * 60 * 1000;
  private static fallosPermanentesEnvio = new Map<string, number>();

  // Almacén acotado para getMessage (reintentos de cifrado)
  private static mensajeStore = new Map<string, proto.IMessage>();
  private static readonly MAX_MENSAJE_STORE = 1000;

  public static eventosDebug: Array<{ hora: string; tipo: string; detalle: any }> = [];
  private static isStarting = false;
  private static isShuttingDown = false;
  private static ultimoEventoEntranteMs = 0;
  private static conectadoDesdeMs = 0;
  private static intentosReconexion = 0;
  private static waVersionCache: [number, number, number] | null = null;
  private static reconectarTimeout: NodeJS.Timeout | null = null;
  private static unsubProcess: (() => void) | null = null;
  private static colasPorChat = new Map<string, Promise<void>>();

  // Mapa dinámico en memoria LID -> teléfono real (sin teléfonos personales hardcodeados)
  public static lidToPhoneMap: Map<string, string> = new Map();

  private static marcarEnvioBotEnCurso(destino: string): void {
    const clave = this.claveSilencio(destino.split('@')[0]);
    if (!clave) return;
    this.enviosBotRecientesPorJid.set(clave, Date.now());
  }

  private static tuvoEnvioBotReciente(tel: string, ventanaMs: number = 12000): boolean {
    const clave = this.claveSilencio(tel);
    if (!clave) return false;
    const ts = this.enviosBotRecientesPorJid.get(clave);
    if (!ts) return false;
    return Date.now() - ts <= ventanaMs;
  }

  private static esTextoPropioDelBot(texto: string): boolean {
    const t = String(texto || '').trim();
    if (!t) return false;
    return [
      '🌸 *JL MÍMATE NAILS*',
      '🌸✨ *¡ANTICIPO APROBADO',
      '🌸✨ *¡CITA 100% CONFIRMADA',
      '🌸 *¡Hola',
      '👩‍💼 *Atención',
      '💬 Una encargada del spa',
      '🔒 *¡Cita apartada',
      '🔄 *Conversación reiniciada',
      'BIENVENIDA A JL MÍMATE NAILS',
      'ABRIR AGENDA:',
      'Recibimos tu comprobante de pago',
    ].some((firma) => t.includes(firma));
  }

  public static esFalloPermanenteEnvio(tel: string): boolean {
    const clave = this.claveSilencio(tel);
    const ts = this.fallosPermanentesEnvio.get(clave);
    if (!ts) return false;
    if (Date.now() - ts > 10 * 60 * 1000) {
      this.fallosPermanentesEnvio.delete(clave);
      return false;
    }
    return true;
  }

  private static claveSilencio(tel: string): string {
    let d = String(tel || '').replace(/\D/g, '');
    if (d.length === 10 && d.startsWith('3')) d = `57${d}`;
    return d;
  }

  public static silenciarChatTemporalmente(tel: string, motivo: string): void {
    const clave = this.claveSilencio(tel);
    if (!clave) return;
    const expiraMs = Date.now() + this.SILENCIO_HUMANO_MS;
    this.silenciosTemporales.set(clave, expiraMs);
    SessionStoreService.guardarSilencio(clave, expiraMs);
    this.addDebugEvent('BOT_SILENCIADO_TEMPORAL', { telefono: clave, motivo });
    console.log(`[Baileys] 🤫 Bot silenciado temporalmente para ${clave} (${motivo}) por ${this.SILENCIO_HUMANO_MS / 3600000} h.`);
  }

  public static reactivarChat(tel: string): void {
    const clave = this.claveSilencio(tel);
    const existia = this.silenciosTemporales.delete(clave);
    SessionStoreService.guardarSilencio(clave, null);
    if (existia) {
      this.addDebugEvent('BOT_REACTIVADO', { telefono: clave });
      console.log(`[Baileys] 🔊 Bot reactivado para ${clave}.`);
    }
  }

  public static async estaSilenciadoTemporalmente(tel: string): Promise<boolean> {
    const clave = this.claveSilencio(tel);
    const exp = this.silenciosTemporales.get(clave);
    if (exp) {
      if (Date.now() > exp) {
        this.silenciosTemporales.delete(clave);
        SessionStoreService.guardarSilencio(clave, null);
        return false;
      }
      return true;
    }
    return await SessionStoreService.estaSilenciado(clave);
  }

  private static guardarMensajeEnStore(id: string | undefined | null, message: proto.IMessage | undefined | null): void {
    if (!id || !message) return;
    if (this.mensajeStore.size >= this.MAX_MENSAJE_STORE && !this.mensajeStore.has(id)) {
      const oldestKey = this.mensajeStore.keys().next().value;
      if (oldestKey) this.mensajeStore.delete(oldestKey);
    }
    this.mensajeStore.set(id, message);
  }

  private static encolarMensajeChat(claveChat: string, tarea: () => Promise<void>): void {
    const clave = claveChat || 'global';
    const previa = this.colasPorChat.get(clave) || Promise.resolve();
    const siguiente = previa
      .catch(() => {})
      .then(tarea)
      .catch((err) => {
        console.error('[Baileys] Error procesando mensaje:', err);
        this.addDebugEvent('ERROR_UPSERT_ITEM', { error: String(err) });
      })
      .finally(() => {
        if (this.colasPorChat.get(clave) === siguiente) {
          this.colasPorChat.delete(clave);
        }
      });
    this.colasPorChat.set(clave, siguiente);
  }

  private static limpiarSocketPrevio(motivo?: string): void {
    if (this.unsubProcess) {
      try {
        this.unsubProcess();
      } catch {}
      this.unsubProcess = null;
    }
    const prev = this.socket;
    this.socket = null;
    if (prev) {
      try {
        (prev.ev as any).removeAllListeners('event');
        prev.ev.removeAllListeners('connection.update');
        prev.ev.removeAllListeners('creds.update');
        prev.ev.removeAllListeners('messages.upsert');
        prev.end(motivo ? new Error(motivo) : undefined);
      } catch {}
    }
  }

  /**
   * Calcula retardo exponencial con jitter para reconexiones transitorias (3 s -> 60 s máx.).
   */
  public static calcularBackoffMs(intento: number): number {
    const base = Math.min(3000 * Math.pow(2, Math.max(0, intento)), 60000);
    const jitter = Math.floor(Math.random() * 1500);
    return base + jitter;
  }

  /**
   * Política explícita de desconexión por código de Baileys.
   * - 401 (loggedOut): NUNCA borrar credenciales automáticamente; emitir alerta para relink manual.
   * - 440 (connectionReplaced): NO pelear la sesión; ceder y soltar el candado.
   * - 403 (forbidden) / 411 (multideviceMismatch): detener reconexión y emitir alerta crítica.
   * - 515 (restartRequired): reconectar inmediatamente (esperado tras escanear QR).
   * - Resto (408, 428, 500, 503, red): reconectar con backoff exponencial.
   */
  public static evaluarDesconexion(statusCode?: number): DisconnectAction {
    if (statusCode === DisconnectReason.loggedOut) {
      return {
        accion: 'DETENER_ALERTA_401',
        motivo: 'Sesión cerrada en WhatsApp (401). No se borran credenciales automáticamente; usa /api/baileys/relink para vincular nuevo QR.',
      };
    }
    if (statusCode === DisconnectReason.connectionReplaced) {
      return {
        accion: 'CEDER_SESION_440',
        motivo: 'Sesión reemplazada por otra instancia (440). Cediendo sesión y liberando candado sin pelear.',
      };
    }
    if (statusCode === DisconnectReason.forbidden || statusCode === DisconnectReason.multideviceMismatch) {
      return {
        accion: 'DETENER_ALERTA_CRITICA',
        motivo: `Error crítico de WhatsApp (${statusCode}). Reconexión detenida para proteger la cuenta; requiere revisión manual.`,
      };
    }
    if (statusCode === DisconnectReason.restartRequired) {
      return {
        accion: 'RECONECTAR_INMEDIATO',
        motivo: 'Reinicio requerido por WhatsApp tras emparejamiento (515).',
      };
    }
    return {
      accion: 'RECONECTAR_BACKOFF',
      motivo: `Desconexión transitoria (código ${statusCode ?? 'desconocido'}). Reconectando con backoff exponencial.`,
    };
  }

  /**
   * Apagado controlado al recibir SIGTERM/SIGINT o error fatal: cierra socket y libera el candado inmediatamente.
   */
  public static async detenerPorApagado(): Promise<void> {
    this.isShuttingDown = true;
    if (this.reconectarTimeout) {
      clearTimeout(this.reconectarTimeout);
      this.reconectarTimeout = null;
    }
    this.statusConexion = 'DESCONECTADO';
    this.limpiarSocketPrevio('Apagado controlado del contenedor');
    await InstanceLockService.release();
  }

  /**
   * Registra en memoria y persiste bajo demanda el vínculo LID -> teléfono real en `clientes.email`.
   */
  public static async registrarMapeoLidTelefono(lidRaw: string, phoneRaw: string): Promise<string | null> {
    const lidDigits = String(lidRaw || '').split('@')[0].replace(/\D/g, '');
    const phoneDigitsRaw = String(phoneRaw || '').split('@')[0].replace(/\D/g, '');
    if (
      lidDigits.length < 14 ||
      phoneDigitsRaw.length < 10 ||
      phoneDigitsRaw.length > 13 ||
      esIdentificadorLid(phoneDigitsRaw)
    ) {
      return null;
    }

    const phoneNorm =
      phoneDigitsRaw.length === 10 && phoneDigitsRaw.startsWith('3')
        ? `57${phoneDigitsRaw}`
        : phoneDigitsRaw;

    if (this.lidToPhoneMap.get(lidDigits) === phoneNorm) {
      return phoneNorm;
    }

    this.lidToPhoneMap.set(lidDigits, phoneNorm);

    // Actualizar vínculo en BD solo para este cliente (sin escaneos masivos y sin .select() innecesario)
    void (async () => {
      try {
        const sinPais = phoneNorm.replace(/^57/, '');
        const { data: filas } = await supabase
          .from('clientes')
          .select('id, telefono_wa, email')
          .or(
            `telefono_wa.eq.${lidDigits},email.eq.lid:${lidDigits},telefono_wa.eq.${phoneNorm},telefono_wa.eq.${sinPais}`
          )
          .limit(5);

        if (!filas || filas.length === 0) return;

        const filaPhone = filas.find(
          (f) => f.telefono_wa === phoneNorm || f.telefono_wa === sinPais
        );
        const filaLid = filas.find(
          (f) => f.telefono_wa === lidDigits || f.email === `lid:${lidDigits}`
        );

        if (filaPhone && filaLid && filaPhone.id !== filaLid.id) {
          await supabase.from('reservas').update({ cliente_id: filaPhone.id }).eq('cliente_id', filaLid.id);
          await supabase.from('clientes').update({ email: `lid:${lidDigits}` }).eq('id', filaPhone.id);
          await supabase.from('clientes').delete().eq('id', filaLid.id);
          console.log(`[Baileys] 🔧 Clienta unificada (${lidDigits} -> ${phoneNorm}) en BD.`);
        } else if (!filaPhone && filaLid && esIdentificadorLid(filaLid.telefono_wa)) {
          await supabase
            .from('clientes')
            .update({ telefono_wa: phoneNorm, email: `lid:${lidDigits}` })
            .eq('id', filaLid.id);
        } else if (filaPhone && filaPhone.email !== `lid:${lidDigits}`) {
          await supabase.from('clientes').update({ email: `lid:${lidDigits}` }).eq('id', filaPhone.id);
        }
      } catch (errPersist) {
        console.warn('[Baileys] Error persistiendo vínculo LID->teléfono:', errPersist);
      }
    })();

    return phoneNorm;
  }

  /**
   * Mantenido por compatibilidad con el endpoint /api/baileys/sync-lids.
   * Ya no escanea 300 clientes periódicamente en Supabase (recorte de egress).
   */
  public static async sincronizarLids(_forzar: boolean = false): Promise<void> {
    this.addDebugEvent('SYNC_LIDS_OMITIDO', {
      motivo: 'Resolución LID bajo demanda activa (sin escaneo masivo de BD)',
      enCache: this.lidToPhoneMap.size,
    });
  }

  public static addDebugEvent(tipo: string, detalle: any) {
    this.eventosDebug.unshift({
      hora: new Date().toLocaleTimeString('es-CO', { timeZone: 'America/Bogota' }),
      tipo,
      detalle,
    });
    if (this.eventosDebug.length > 50) this.eventosDebug.pop();
  }

  public static getWhitelist(): string[] {
    return [];
  }

  public static estaEnListaBlanca(_telefonoLimpio: string): boolean {
    return true;
  }

  private static delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Inicializa la conexión de Baileys de forma limpia:
   * - Candado de instancia única (wa_instance_lock)
   * - Auth state write-through en RAM/Supabase (wa_auth_keys, 0 egress en keys.get)
   * - Sin watchdog IQ propio, sin ev.flush(), sin IQs manuales ni presencia forzada
   * - Backoff exponencial con manejo explícito por código de desconexión
   */
  static async iniciar(): Promise<void> {
    if (this.isShuttingDown) return;
    if (this.isStarting) {
      console.log('[Baileys] ⏳ Ya hay una inicialización en curso. Omitiendo llamada duplicada.');
      return;
    }
    this.isStarting = true;

    if (this.reconectarTimeout) {
      clearTimeout(this.reconectarTimeout);
      this.reconectarTimeout = null;
    }

    try {
      // 1. Adquirir candado de instancia única antes de abrir cualquier socket
      const acquired = await InstanceLockService.acquire();
      if (!acquired) {
        this.statusConexion = 'ESPERANDO_CANDADO';
        this.addDebugEvent('ESPERANDO_CANDADO', { ownerId: InstanceLockService.getOwnerId() });
        this.reconectarTimeout = setTimeout(() => {
          if (!this.isShuttingDown) void this.iniciar();
        }, 15000);
        return;
      }

      this.limpiarSocketPrevio('Reinicio controlado de socket Baileys');

      // 2. Cargar auth state desde RAM / wa_auth_keys (1 lectura única al arrancar)
      if (!this.authHandle) {
        this.authHandle = await WaAuthStateService.load('primary');
      }

      const { state, saveCreds } = this.authHandle;
      const stats = this.authHandle.getStats();

      // Obtener versión vigente de WhatsApp Web (evita rechazo 405 cuando la versión embebida en 6.7.24 caduca)
      if (!this.waVersionCache) {
        try {
          const { version } = await Promise.race([
            fetchLatestBaileysVersion(),
            new Promise<{ version: [number, number, number] | null }>((resolve) =>
              setTimeout(() => resolve({ version: null }), 8000)
            ),
          ]);
          if (version) this.waVersionCache = version;
        } catch (vErr: any) {
          console.warn('[Baileys] No se pudo consultar fetchLatestBaileysVersion, usando versión por defecto:', vErr?.message || vErr);
        }
      }

      console.log('\n======================================================');
      console.log('🤖 INICIANDO SERVICIO DE BAILEYS (WHATSAPP - FASE 1)');
      console.log(`🔒 Instancia dueña: ${InstanceLockService.getOwnerId()}`);
      console.log(`📦 Versión protocolo WA Web: ${this.waVersionCache ? this.waVersionCache.join('.') : 'embebida'}`);
      console.log(`💾 Auth state en RAM: ${stats.cachedKeys} llaves (db=${stats.dbEnabled})`);
      console.log('======================================================\n');

      this.statusConexion = 'CONECTANDO';

      // Configuración limpia de Baileys 6.7.24:
      // - markOnlineOnConnect: false -> el celular del spa sigue recibiendo notificaciones
      // - fireInitQueries: true (comportamiento oficial de Baileys, sin IQs caseros)
      // - Sin noopPlaceholderCache falso ni ev.flush() forzado
      const currentSocket = makeWASocket({
        ...(this.waVersionCache ? { version: this.waVersionCache } : {}),
        auth: state,
        logger: pino({ level: 'warn' }),
        browser: Browsers.windows('Desktop'),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        shouldIgnoreJid: (jid) =>
          !jid
            ? false
            : Boolean(isJidBroadcast(jid) || isJidGroup(jid) || jid.endsWith('@newsletter') || jid.includes('@broadcast')),
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 25000,
        keepAliveIntervalMs: 30000,
        emitOwnEvents: false,
        retryRequestDelayMs: 250,
        getMessage: async (key) => {
          if (key?.id && this.mensajeStore.has(key.id)) {
            return this.mensajeStore.get(key.id);
          }
          return undefined;
        },
      });
      this.socket = currentSocket;

      currentSocket.ws.on('frame', () => {
        if (this.socket === currentSocket) {
          this.ultimoEventoEntranteMs = Date.now();
        }
      });

      this.unsubProcess = currentSocket.ev.process(async (events) => {
        if (this.socket !== currentSocket || this.isShuttingDown) return;

        // 1. Guardado de credenciales inmediato en wa_auth_keys (sin debounce de 15s)
        if (events['creds.update']) {
          try {
            await saveCreds();
          } catch (e) {
            console.error('[Baileys] Error guardando credenciales:', e);
          }
        }

        // 2. Control de estado de conexión con política explícita por código
        if (events['connection.update']) {
          const { connection, lastDisconnect, qr } = events['connection.update'];

          if (qr) {
            this.qrCode = qr;
            this.statusConexion = 'ESPERANDO_QR';
            console.log('\n📲 ESCANEA ESTE CÓDIGO QR EN TU WHATSAPP (Dispositivos vinculados):\n');
            qrcode.generate(qr, { small: true });
            console.log('👆 Abre WhatsApp > Dispositivos Vinculados > Vincular un dispositivo.\n');
          }

          if (connection === 'close') {
            if (this.isShuttingDown) return;

            const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
            const decision = this.evaluarDesconexion(statusCode);
            this.addDebugEvent('CONEXION_CERRADA', { statusCode, accion: decision.accion, motivo: decision.motivo });

            if (this.reconectarTimeout) {
              clearTimeout(this.reconectarTimeout);
              this.reconectarTimeout = null;
            }

            if (decision.accion === 'DETENER_ALERTA_401') {
              this.statusConexion = 'SESION_EXPIRADA_401';
              this.qrCode = null;
              console.error(`🚨 [Baileys] ALERTA 401: ${decision.motivo}`);
              return;
            }

            if (decision.accion === 'CEDER_SESION_440') {
              this.statusConexion = 'DESCONECTADO';
              console.warn(`⚠️ [Baileys] ${decision.motivo}`);
              this.limpiarSocketPrevio('Sesión cedida por código 440');
              await InstanceLockService.release();
              return;
            }

            if (decision.accion === 'DETENER_ALERTA_CRITICA') {
              this.statusConexion = 'BLOQUEADO_O_INCOMPATIBLE';
              console.error(`🚨 [Baileys] ALERTA CRÍTICA: ${decision.motivo}`);
              return;
            }

            this.statusConexion = 'DESCONECTADO';
            const esperaMs =
              decision.accion === 'RECONECTAR_INMEDIATO'
                ? 1500
                : this.calcularBackoffMs(this.intentosReconexion++);

            console.log(`⚠️ [Baileys] ${decision.motivo} Reintento en ${Math.round(esperaMs / 1000)}s...`);
            this.reconectarTimeout = setTimeout(() => {
              if (!this.isShuttingDown) void this.iniciar();
            }, esperaMs);
          } else if (connection === 'open') {
            this.statusConexion = 'CONECTADO';
            this.qrCode = null;
            this.intentosReconexion = 0;
            const ahora = Date.now();
            this.conectadoDesdeMs = ahora;
            this.ultimoEventoEntranteMs = ahora;
            this.addDebugEvent('CONEXION_ABIERTA', { usuario: currentSocket.user?.id });
            console.log('\n✅ ¡BAILEYS CONECTADO EXITOSAMENTE A WHATSAPP!');
            console.log(`📱 Usuario conectado: ${currentSocket.user?.id || 'Sesión Activa'}\n`);
          }
        }

        // 2B. Escuchar contactos entrantes para mapear LIDs <-> teléfonos reales sin consultar BD masivamente
        const contactosActualizados = [
          ...(events['contacts.upsert'] || []),
          ...(events['contacts.update'] || []),
        ] as any[];
        if (contactosActualizados.length > 0) {
          for (const c of contactosActualizados) {
            const lidCandidate = c?.lid || (typeof c?.id === 'string' && c.id.endsWith('@lid') ? c.id : '');
            const jidCandidate =
              c?.jid || (typeof c?.id === 'string' && c.id.endsWith('@s.whatsapp.net') ? c.id : '');
            if (lidCandidate && jidCandidate) {
              await this.registrarMapeoLidTelefono(lidCandidate, jidCandidate);
            }
          }
        }

        // 3. Procesar mensajes entrantes por cola independiente por chat
        if (events['messages.upsert']) {
          const { messages, type } = events['messages.upsert'];
          console.log(`[Baileys] 📥 Mensajes entrantes detectados (Cantidad: ${messages.length}, Tipo: ${type})`);
          this.addDebugEvent('UPSERT_EVENTO', {
            tipo: type,
            cantidad: messages.length,
            remitentes: messages.map((m) => m.key?.remoteJid),
          });

          const ahoraSeg = Math.floor(Date.now() / 1000);
          for (const m of messages) {
            if (type === 'append') {
              const rawTs: any = m.messageTimestamp;
              const tsSeg =
                typeof rawTs === 'object' && rawTs !== null && 'low' in rawTs
                  ? Number(rawTs.low)
                  : Number(rawTs || 0);
              // Ventana de 30 min para no descartar comprobantes enviados durante una reconexión
              if (tsSeg > 0 && ahoraSeg - tsSeg > 1800) {
                continue;
              }
            }
            const claveChat = m.key?.remoteJid ? jidNormalizedUser(m.key.remoteJid) : 'global';
            const origenUpsert: 'notify' | 'append' = type === 'append' ? 'append' : 'notify';
            this.encolarMensajeChat(claveChat, () => this.procesarMensajeEntrante(m, origenUpsert));
          }
        }
      });
    } finally {
      this.isStarting = false;
    }
  }

  /**
   * Limpia únicamente la nueva tabla wa_auth_keys y solicita un nuevo código QR.
   * NO borra complejos.whatsapp_token (permanece como respaldo histórico).
   */
  public static async desvincularYReiniciar(): Promise<void> {
    try {
      if (this.reconectarTimeout) {
        clearTimeout(this.reconectarTimeout);
        this.reconectarTimeout = null;
      }
      this.limpiarSocketPrevio('Reinicio manual solicitado (relink)');
      if (!this.authHandle) {
        this.authHandle = await WaAuthStateService.load('primary');
      }
      await this.authHandle.clearAll();
      this.authHandle = null;
      this.statusConexion = 'DESCONECTADO';
      this.qrCode = null;
      this.intentosReconexion = 0;
      this.procesadosCache.clear();
      this.silenciosTemporales.clear();
      this.eventosDebug = [];
      console.log('🔄 Sesión en wa_auth_keys limpiada. Generando nuevo QR...');
      this.reconectarTimeout = setTimeout(() => {
        if (!this.isShuttingDown) void this.iniciar();
      }, 1500);
    } catch (err) {
      console.error('Error desvinculando sesión:', err);
    }
  }

  /**
   * Procesa cada mensaje entrante con resolución LID bajo demanda y atención humana
   */
  public static async procesarMensajeEntrante(
    m: WAMessage,
    origenUpsert: 'notify' | 'append' = 'notify'
  ): Promise<void> {
    if (!this.socket) return;

    const rawJid = m.key?.remoteJid || '';
    this.addDebugEvent('PROCESAR_ITEM', {
      rawJid,
      fromMe: m.key?.fromMe,
      id: m.key?.id,
      tieneMensaje: !!m.message,
      stubType: m.messageStubType,
      stubParams: m.messageStubParameters,
    });

    if (!m.message || !m.key) {
      if (m.messageStubType === 2 && rawJid && !isJidGroup(rawJid) && !isJidBroadcast(rawJid) && !rawJid.endsWith('@newsletter')) {
        if (m.key?.fromMe && m.key?.id) {
          this.socket.sendReceipt(rawJid, undefined, [m.key.id], 'sender' as any).catch(() => {});
        } else {
          console.warn(
            `[Baileys] ⚠️ Mensaje entrante sin cuerpo descifrado de ${rawJid} (stubType=2, params=${JSON.stringify(m.messageStubParameters || [])})`
          );
        }
      }
      return;
    }

    this.guardarMensajeEnStore(m.key.id, m.message);

    // 1. Filtrar grupos, difusiones y canales
    if (
      !rawJid ||
      isJidGroup(rawJid) ||
      isJidBroadcast(rawJid) ||
      rawJid.includes('@broadcast') ||
      rawJid.endsWith('@newsletter')
    ) {
      return;
    }

    const normalizedJid = jidNormalizedUser(rawJid);

    // Deduplicación por ID de mensaje
    const msgId = m.key.id || '';
    if (!msgId || this.procesadosCache.has(msgId)) return;
    this.procesadosCache.add(msgId);
    if (this.procesadosCache.size > 2000) {
      this.procesadosCache.clear();
    }

    // Desenvolver contenido del mensaje ANTES de evaluar fromMe
    let messageContent: any = m.message;
    while (
      messageContent?.ephemeralMessage?.message ||
      messageContent?.viewOnceMessage?.message ||
      messageContent?.viewOnceMessageV2?.message ||
      messageContent?.documentWithCaptionMessage?.message ||
      messageContent?.deviceSentMessage?.message
    ) {
      messageContent =
        messageContent.ephemeralMessage?.message ||
        messageContent.viewOnceMessage?.message ||
        messageContent.viewOnceMessageV2?.message ||
        messageContent.documentWithCaptionMessage?.message ||
        messageContent.deviceSentMessage?.message;
    }

    // Si viene de un LID pero trae senderPn / participantPn / remoteJidAlt / participant con teléfono real, mapearlo
    if (isLidUser(normalizedJid)) {
      const lidRaw = normalizedJid.split('@')[0].replace(/\D/g, '');
      const candidatosPn = [
        (m.key as any)?.remoteJidAlt,
        m.key?.senderPn,
        m.key?.participantPn,
        m.key?.participant,
      ];
      for (const cand of candidatosPn) {
        if (!cand) continue;
        const candNorm = jidNormalizedUser(String(cand));
        if (candNorm && !isLidUser(candNorm)) {
          const resuelto = await this.registrarMapeoLidTelefono(lidRaw, candNorm);
          if (resuelto) break;
        }
      }
    }

    // 2. Extraer teléfono limpio y resolver LID bajo demanda (1 fila filtrada si no está en caché)
    let telefonoLimpio = normalizedJid.split('@')[0].replace(/\D/g, '');
    const esLid = isLidUser(normalizedJid);

    if (esLid && !this.lidToPhoneMap.has(telefonoLimpio)) {
      try {
        const resLid: any = await Promise.race([
          supabase
            .from('clientes')
            .select('telefono_wa')
            .eq('email', `lid:${telefonoLimpio}`)
            .maybeSingle(),
          new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
        ]);
        const telDb = String(resLid?.data?.telefono_wa || '').replace(/\D/g, '');
        if (telDb && telDb.length >= 10 && !esIdentificadorLid(telDb)) {
          const ten = telDb.slice(-10);
          const phoneNorm = ten.startsWith('3') && ten.length === 10 ? `57${ten}` : telDb;
          this.lidToPhoneMap.set(telefonoLimpio, phoneNorm);
        }
      } catch {}
    }

    if (this.lidToPhoneMap.has(telefonoLimpio)) {
      const telReal = this.lidToPhoneMap.get(telefonoLimpio)!;
      this.addDebugEvent('LID_RESUELTO', { lid: telefonoLimpio, telefonoReal: telReal });
      telefonoLimpio = telReal;
    }

    // 3. Manejo de mensajes propios (m.key.fromMe)
    if (m.key.fromMe) {
      const myNormalizedJid = this.socket.user?.id ? jidNormalizedUser(this.socket.user.id) : '';
      const myNormalizedLid = this.socket.user?.lid ? jidNormalizedUser(this.socket.user.lid) : '';
      const esChatPropio =
        (myNormalizedJid && areJidsSameUser(normalizedJid, myNormalizedJid)) ||
        (myNormalizedLid && areJidsSameUser(normalizedJid, myNormalizedLid)) ||
        telefonoLimpio === this.socket.user?.id?.split(':')[0]?.replace(/\D/g, '');

      if (!esChatPropio) {
        if (this.botEnviadosIds.has(msgId)) return;

        const textoHumanoOriginal = String(
          messageContent?.conversation ||
            messageContent?.extendedTextMessage?.text ||
            messageContent?.imageMessage?.caption ||
            messageContent?.videoMessage?.caption ||
            ''
        ).trim();
        const textoHumanoNorm = textoHumanoOriginal.toLowerCase();

        if (textoHumanoNorm === '#bot' || textoHumanoNorm === '/bot') {
          this.reactivarChat(telefonoLimpio);
          return;
        }

        if (origenUpsert !== 'notify') return;

        const esMensajeProtocolo = Boolean(
          messageContent?.protocolMessage ||
            messageContent?.senderKeyDistributionMessage ||
            messageContent?.reactionMessage ||
            messageContent?.keepInChatMessage ||
            messageContent?.pinInChatMessage ||
            messageContent?.pollUpdateMessage
        );
        const esContenidoHumanoReal = Boolean(
          messageContent?.conversation ||
            messageContent?.extendedTextMessage?.text ||
            messageContent?.imageMessage ||
            messageContent?.videoMessage ||
            messageContent?.audioMessage ||
            messageContent?.documentMessage ||
            messageContent?.stickerMessage
        );
        if (esMensajeProtocolo || !esContenidoHumanoReal) return;

        const rawTs: any = m.messageTimestamp;
        const tsSeg =
          typeof rawTs === 'object' && rawTs !== null && 'low' in rawTs
            ? Number(rawTs.low)
            : Number(rawTs || 0);
        const tsMs = tsSeg > 0 ? tsSeg * 1000 : 0;
        if (tsMs > 0 && this.conectadoDesdeMs > 0 && tsMs < this.conectadoDesdeMs - 5000) {
          return;
        }

        if (this.tuvoEnvioBotReciente(telefonoLimpio) || this.esTextoPropioDelBot(textoHumanoOriginal)) {
          return;
        }

        await this.delay(1500);
        if (this.botEnviadosIds.has(msgId) || this.tuvoEnvioBotReciente(telefonoLimpio)) {
          return;
        }

        this.silenciarChatTemporalmente(telefonoLimpio, 'respuesta humana manual');
        return;
      }
      this.addDebugEvent('CHAT_PROPIO_TEST', { telefonoLimpio });
      console.log(`[Baileys] 🧪 Mensaje de prueba recibido en chat propio: ${telefonoLimpio}`);
    }

    this.addDebugEvent('MENSAJE_ENTRANTE', { rawJid, normalizedJid, telefonoLimpio, fromMe: m.key.fromMe });
    console.log(`[Baileys] 📨 Mensaje entrante de: ${rawJid} -> Normalizado: ${normalizedJid} (Teléfono: ${telefonoLimpio})`);

    // 4. Exclusiones permanentes y silencio temporal persistido
    const esExcluido = await BotExclusionsService.esNumeroExcluido(telefonoLimpio);
    if (esExcluido) {
      this.addDebugEvent('IGNORADO_ATENCION_HUMANA', { telefonoLimpio });
      console.log(`[Baileys] 👤 Mensaje de ${telefonoLimpio} ignorado (en lista de atención humana).`);
      return;
    }

    if (!m.key.fromMe && (await this.estaSilenciadoTemporalmente(telefonoLimpio))) {
      this.addDebugEvent('IGNORADO_SILENCIO_TEMPORAL', { telefonoLimpio });
      console.log(`[Baileys] 🤫 Mensaje de ${telefonoLimpio} ignorado (chat en atención humana temporal).`);
      return;
    }

    // 5. Extraer texto y adjuntos
    let texto =
      messageContent.conversation ||
      messageContent.extendedTextMessage?.text ||
      messageContent.imageMessage?.caption ||
      '';

    if (messageContent.buttonsResponseMessage) {
      texto =
        messageContent.buttonsResponseMessage.selectedButtonId ||
        messageContent.buttonsResponseMessage.selectedDisplayText ||
        '';
    } else if (messageContent.templateButtonReplyMessage) {
      texto =
        messageContent.templateButtonReplyMessage.selectedId ||
        messageContent.templateButtonReplyMessage.selectedDisplayText ||
        '';
    } else if (messageContent.interactiveResponseMessage) {
      const nativeFlow = messageContent.interactiveResponseMessage.nativeFlowResponseMessage;
      if (nativeFlow?.paramsJson) {
        try {
          const parsed = JSON.parse(nativeFlow.paramsJson);
          texto = parsed.id || messageContent.interactiveResponseMessage.body?.text || '';
        } catch {
          texto = messageContent.interactiveResponseMessage.body?.text || '';
        }
      } else {
        texto = messageContent.interactiveResponseMessage.body?.text || '';
      }
    } else if (messageContent.listResponseMessage?.singleSelectReply?.selectedRowId) {
      texto = messageContent.listResponseMessage.singleSelectReply.selectedRowId;
    }

    let directBuffer: Buffer | undefined;
    let mediaType: string | undefined;

    if (messageContent.imageMessage) {
      try {
        const stream = await downloadMediaMessage(m as any, 'buffer', {});
        directBuffer = stream as Buffer;
        mediaType = messageContent.imageMessage.mimetype || 'image/jpeg';
        if (!texto) texto = 'comprobante_imagen';
      } catch (mediaErr) {
        console.error('[Baileys] Error descargando imagen de mensaje:', mediaErr);
      }
    }

    if (!texto && !directBuffer) {
      console.log(`[Baileys] Mensaje sin texto ni imagen descargable recibido de ${telefonoLimpio}. Ignorando.`);
      return;
    }

    if (
      m.key.fromMe &&
      (texto.includes('BIENVENIDA A JL MÍMATE NAILS') ||
        texto.includes('ABRIR AGENDA:') ||
        texto.includes('Conversación reiniciada con éxito') ||
        texto.includes('Recibimos tu comprobante de pago'))
    ) {
      return;
    }

    console.log(`[Baileys] 💬 Procesando texto de ${telefonoLimpio}: "${texto}"`);

    await this.delay(1000 + Math.random() * 1000);

    const complejos = await BookingService.getComplejos();
    const complejo: Complejo = complejos[0];
    const nombrePush = m.pushName || undefined;

    const telefonoNormalizado = telefonoLimpio.startsWith('57')
      ? telefonoLimpio
      : telefonoLimpio.length === 10
      ? `57${telefonoLimpio}`
      : telefonoLimpio;

    const jidDestino = m.key.fromMe ? `${telefonoNormalizado}@s.whatsapp.net` : rawJid;

    this.addDebugEvent('TEXTO_PROCESANDO', { telefonoNormalizado, texto, jidDestino });

    if (directBuffer && !AIReceptionistService.esDerivacionInmediataAsesor(texto)) {
      const nombreDest = nombrePush ? ` ${nombrePush}` : '';
      const msgEspera =
        `🌸 *¡Hola${nombreDest}!* Recibimos tu comprobante de pago 💕.\n\n` +
        `⏳ Estamos confirmando tu transferencia, por favor espera un momento mientras validamos los datos... 🔍✨`;

      await this.enviarConTipeoHumano(jidDestino, msgEspera);
    }

    const respuestaBot = await WhatsAppFlow.procesarMensaje(
      telefonoNormalizado,
      texto,
      nombrePush,
      complejo,
      undefined,
      mediaType,
      directBuffer
    );

    await this.enviarConTipeoHumano(jidDestino, respuestaBot);

    const textoNorm = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const pidioAsesor = /\b(asesor|asesora|encargad[oa]|humano|contacto_asesor)\b/.test(textoNorm);
    const esQuejaOReclamo = AIReceptionistService.esQuejaOInconsistencia(texto);
    const esDerivacionAsesor =
      pidioAsesor ||
      esQuejaOReclamo ||
      Boolean(typeof respuestaBot === 'object' && respuestaBot?.esDerivacionAsesor);
    const flujoPidioPausa = Boolean(typeof respuestaBot === 'object' && respuestaBot?.pausarBot);

    if (!m.key.fromMe && (esDerivacionAsesor || flujoPidioPausa)) {
      const motivo = esQuejaOReclamo
        ? 'inconsistencia, queja, problema o reclamo'
        : esDerivacionAsesor
        ? 'clienta derivada a asesor'
        : 'requiere atención humana';

      this.silenciarChatTemporalmente(telefonoNormalizado, motivo);

      if (esDerivacionAsesor) {
        console.log(`[Baileys] 🚨 Derivación inmediata a asesor activada para ${telefonoNormalizado} (${motivo}).`);
        await this.enviarConTipeoHumano(
          jidDestino,
          `💬 Una encargada del spa te atenderá personalmente por este chat. Mientras tanto, el asistente virtual quedará en pausa para no interrumpirlas 🌸`
        );
      }
    }
  }

  /**
   * Envía un mensaje con tipeo humano; nunca tumba el socket global por un timeout individual.
   */
  private static async enviarConTipeoHumano(
    remoteJid: string,
    response: string | BotResponse,
    esProactivo: boolean = false
  ): Promise<boolean> {
    if (!this.socket) return false;

    const targetJid = jidNormalizedUser(remoteJid);
    const textoFinal = this.formatearTextoParaBaileys(response);
    if (!textoFinal.trim()) {
      console.warn(`[Baileys] Texto final vacío para ${targetJid}, no se envía mensaje.`);
      return false;
    }
    let enviadoOk = false;

    if (!esProactivo) {
      try {
        await Promise.race([
          this.socket.sendPresenceUpdate('composing', targetJid),
          this.delay(2000),
        ]);
      } catch {}

      const msTipeo = Math.min(1800 + textoFinal.length * 10, 3800) + Math.random() * 500;
      await this.delay(msTipeo);

      try {
        await Promise.race([
          this.socket.sendPresenceUpdate('paused', targetJid),
          this.delay(1500),
        ]);
      } catch {}
    } else {
      await this.delay(350);
    }

    this.marcarEnvioBotEnCurso(targetJid);
    try {
      const sent: any = await Promise.race([
        this.socket.sendMessage(targetJid, { text: textoFinal }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Send message Timed Out (20s)')), 20000)
        ),
      ]);
      if (sent?.key?.id) {
        this.botEnviadosIds.add(sent.key.id);
        if (this.botEnviadosIds.size > 2000) this.botEnviadosIds.clear();
        this.procesadosCache.add(sent.key.id);
        this.guardarMensajeEnStore(sent.key.id, sent.message);
      }
      this.marcarEnvioBotEnCurso(targetJid);
      this.addDebugEvent('RESPUESTA_TEXTO_ENVIADA', { destinatario: targetJid, preview: textoFinal.slice(0, 60) });
      const textoLog = textoFinal.replace(/\r?\n/g, ' \\n ');
      console.log(`[Baileys] 🤖 Respuesta enviada a ${targetJid}: "${textoLog}"`);
      enviadoOk = true;
    } catch (sendErr: any) {
      // NO llamar reconectarSuave() aquí: un envío lento no debe tumbar la sesión de todas las clientas
      console.error('[Baileys] ❌ Error enviando mensaje a:', targetJid, sendErr?.message || sendErr);
      this.addDebugEvent('ERROR_ENVIO', { destinatario: targetJid, error: String(sendErr) });

      if (isLidUser(targetJid)) {
        const lidOnly = targetJid.split('@')[0].replace(/\D/g, '');
        const telReal = this.lidToPhoneMap.get(lidOnly);
        if (telReal) {
          const fallbackJid = `${telReal}@s.whatsapp.net`;
          this.marcarEnvioBotEnCurso(fallbackJid);
          try {
            console.log(`[Baileys] 🔄 Reintentando envío a través de JID telefónico: ${fallbackJid}`);
            const sentFallback = await this.socket.sendMessage(fallbackJid, { text: textoFinal });
            if (sentFallback?.key?.id) {
              this.botEnviadosIds.add(sentFallback.key.id);
              this.procesadosCache.add(sentFallback.key.id);
              this.guardarMensajeEnStore(sentFallback.key.id, sentFallback.message);
            }
            this.marcarEnvioBotEnCurso(fallbackJid);
            this.addDebugEvent('RESPUESTA_FALLBACK_ENVIADA', { destinatario: fallbackJid });
            enviadoOk = true;
          } catch (fallbackErr) {
            console.error('[Baileys] ❌ Fallback telefónico también falló:', fallbackErr);
          }
        }
      }
    }
    return enviadoOk;
  }

  private static formatearTextoParaBaileys(response: string | BotResponse): string {
    if (typeof response === 'string') return response;

    let texto = response.texto || '';

    if (response.interactive) {
      if (response.interactive.type === 'list') {
        const sections = response.interactive.action?.sections || [];
        const itemsText: string[] = [];
        let indexGlobal = 1;

        for (const sec of sections) {
          if (sec.title) {
            itemsText.push(`\n📌 *${sec.title.toUpperCase()}*`);
          }
          for (const row of sec.rows || []) {
            const desc = row.description ? ` _(${row.description})_` : '';
            itemsText.push(`${indexGlobal}️⃣ *${row.title}*${desc}`);
            indexGlobal++;
          }
        }

        if (itemsText.length > 0) {
          texto += `\n\n${itemsText.join('\n')}\n\n👉 *Responde con el número de tu opción (ej. 1).*`;
        }
      } else if (response.interactive.type === 'cta_url') {
        const action = response.interactive.action as any;
        const url = action?.parameters?.url;
        const label = action?.parameters?.display_text || 'Abrir enlace';
        if (url && !texto.includes(url)) {
          texto += `\n\n🔗 *${label}:*\n${url}`;
        }
      }
    }

    return texto;
  }

  static async enviarMensajeDirecto(
    telefono: string,
    mensaje: string | BotResponse,
    botones?: Array<{ id: string; title: string }>
  ): Promise<boolean> {
    for (let i = 0; i < 5 && (!this.socket || this.statusConexion !== 'CONECTADO'); i++) {
      await this.delay(2000);
    }
    if (!this.socket || this.statusConexion !== 'CONECTADO') {
      this.addDebugEvent('ENVIO_DIRECTO_SIN_CONEXION', { telefono });
      console.warn(`[Baileys] ⚠️ Envío directo a ${telefono} no realizado: WhatsApp no está conectado.`);
      return false;
    }
    let clean = telefono.replace(/\D/g, '');
    if (this.lidToPhoneMap.has(clean)) {
      clean = this.lidToPhoneMap.get(clean)!;
    } else if (!esIdentificadorLid(telefono) && clean.length === 10 && clean.startsWith('3')) {
      clean = `57${clean}`;
    }
    if (await BotExclusionsService.esNumeroExcluido(clean)) {
      this.fallosPermanentesEnvio.set(this.claveSilencio(clean), Date.now());
      console.log(`[Baileys] Envío directo a ${clean} cancelado (número en lista de exclusión/atención humana).`);
      return false;
    }

    const esDestinoLid = esIdentificadorLid(telefono) || clean.length >= 14;
    let remoteJid = esDestinoLid ? `${clean}@lid` : `${clean}@s.whatsapp.net`;

    if (!esDestinoLid) {
      try {
        const results: any = await Promise.race([
          this.socket.onWhatsApp(clean),
          new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
        if (results && results[0] && results[0].exists) {
          if (results[0].jid) {
            remoteJid = results[0].jid;
          }
          if (results[0].lid && results[0].jid) {
            await this.registrarMapeoLidTelefono(String(results[0].lid), String(results[0].jid));
          }
        }
      } catch (e) {
        console.warn('[Baileys] No se pudo verificar el número con onWhatsApp, se intenta envío directo:', e);
      }
    }

    let textoSalida = mensaje;
    if (botones && botones.length > 0 && typeof mensaje === 'string') {
      const opciones = botones.map((b, i) => `${i + 1}️⃣ ${b.title}`).join('\n');
      textoSalida = `${mensaje}\n\n${opciones}\n\n👉 Responde con el número de tu opción.`;
    }

    return await this.enviarConTipeoHumano(remoteJid, textoSalida, true);
  }

  public static getSocketUser(): any {
    return this.socket?.user || null;
  }

  public static async reconectarSuave(): Promise<void> {
    try {
      if (this.isStarting || this.isShuttingDown) return;
      this.addDebugEvent('RECONEXION_MANUAL', { timestamp: new Date().toISOString() });
      if (this.reconectarTimeout) {
        clearTimeout(this.reconectarTimeout);
        this.reconectarTimeout = null;
      }
      this.intentosReconexion = 0;
      this.statusConexion = 'CONECTANDO';
      this.limpiarSocketPrevio('Reconexión manual solicitada');
      this.reconectarTimeout = setTimeout(() => {
        if (!this.isShuttingDown) void this.iniciar();
      }, 1500);
    } catch (e: any) {
      console.error('[Baileys] Error reconectando:', e?.message);
    }
  }

  static getEstado() {
    const wsAny = (this.socket as any)?.ws;
    const wsInactivo =
      this.statusConexion === 'CONECTADO' &&
      wsAny &&
      (wsAny.isClosed === true || wsAny.isClosing === true || (typeof wsAny.isOpen === 'boolean' && !wsAny.isOpen));
    const ahora = Date.now();
    return {
      status: wsInactivo ? 'CONECTANDO' : this.statusConexion,
      tieneQr: !!this.qrCode,
      qr: this.qrCode,
      whitelist: this.getWhitelist(),
      usuarioConectado: this.socket?.user?.id || null,
      wsAbierto: Boolean(wsAny?.isOpen && !wsAny?.isClosed && !wsAny?.isClosing),
      esDuenioCandado: InstanceLockService.isOwner(),
      instanciaId: InstanceLockService.getOwnerId(),
      ultimoPingOkHaceSeg: null,
      ultimoEventoHaceSeg: this.ultimoEventoEntranteMs ? Math.round((ahora - this.ultimoEventoEntranteMs) / 1000) : null,
      uptimeConexionSeg:
        this.conectadoDesdeMs && this.statusConexion === 'CONECTADO'
          ? Math.round((ahora - this.conectadoDesdeMs) / 1000)
          : 0,
    };
  }
}
