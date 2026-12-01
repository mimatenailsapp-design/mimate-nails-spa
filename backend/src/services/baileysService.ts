import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  WASocket,
  proto,
  WAMessage,
  generateWAMessageFromContent,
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
import path from 'path';
import fs from 'fs';
import { WhatsAppFlow, BotResponse } from '../bot/whatsappFlow.js';
import { AIReceptionistService } from './aiReceptionistService.js';
import { BookingService, Complejo, esIdentificadorLid, extraerDigitosLid } from './bookingService.js';
import { BotExclusionsService } from './botExclusionsService.js';
import { supabase } from '../config/supabase.js';

export class BaileysService {
  private static socket: WASocket | null = null;
  private static qrCode: string | null = null;
  private static statusConexion: 'DESCONECTADO' | 'ESPERANDO_QR' | 'CONECTANDO' | 'CONECTADO' = 'DESCONECTADO';
  private static procesadosCache = new Set<string>();

  // IDs de mensajes enviados por el propio bot (para distinguirlos de los escritos por una persona desde el celular/WhatsApp Web)
  private static botEnviadosIds = new Set<string>();

  // Silencio temporal del bot por chat (atención humana en curso): teléfono normalizado -> timestamp de expiración
  private static silenciosTemporales = new Map<string, number>();
  private static readonly SILENCIO_HUMANO_MS = 1 * 60 * 60 * 1000; // 1 hora, se renueva con cada mensaje humano
  private static fallosPermanentesEnvio = new Map<string, number>();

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
    this.silenciosTemporales.set(clave, Date.now() + this.SILENCIO_HUMANO_MS);
    this.addDebugEvent('BOT_SILENCIADO_TEMPORAL', { telefono: clave, motivo });
    console.log(`[Baileys] 🤫 Bot silenciado temporalmente para ${clave} (${motivo}) por ${this.SILENCIO_HUMANO_MS / 3600000} h.`);
  }

  public static reactivarChat(tel: string): void {
    const clave = this.claveSilencio(tel);
    if (this.silenciosTemporales.delete(clave)) {
      this.addDebugEvent('BOT_REACTIVADO', { telefono: clave });
      console.log(`[Baileys] 🔊 Bot reactivado para ${clave}.`);
    }
  }

  public static estaSilenciadoTemporalmente(tel: string): boolean {
    const clave = this.claveSilencio(tel);
    const exp = this.silenciosTemporales.get(clave);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.silenciosTemporales.delete(clave);
      return false;
    }
    return true;
  }
  private static mensajeStore = new Map<string, proto.IMessage>();
  public static eventosDebug: Array<{ hora: string; tipo: string; detalle: any }> = [];
  private static isStarting = false;
  private static reconectarTimeout: NodeJS.Timeout | null = null;
  private static flushInterval: NodeJS.Timeout | null = null;
  private static watchdogInterval: NodeJS.Timeout | null = null;
  private static unsubProcess: (() => void) | null = null;
  private static colasPorChat = new Map<string, Promise<void>>();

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

  // Mapeo oficial verificado directamente por los servidores de WhatsApp (onWhatsApp) y dispositivos autorizados
  public static lidToPhoneMap: Map<string, string> = new Map([
    // Contacto 3134862536 (LID oficial verificado por WhatsApp server)
    ['272627444801659', '573134862536'],

    // Contacto 3022779797 (LID oficial verificado por WhatsApp server)
    ['263677336907937', '573022779797'],

    // Contacto 3108108166 (Clienta autorizada oficial)
    ['207953860776112', '573108108166'],

    // Contacto 3217176154 (Clienta autorizada oficial)
    ['163436390572209', '573217176154'],

    // Bot Mímate Nails Spa (Teléfono propio 3223739845)
    ['89296748961918', '573223739845'],
  ]);

  private static ultimoSyncLids = 0;

  /**
   * Registra en memoria y persiste en BD (columna `email = lid:<digitos>`) el vínculo
   * entre un LID interno de WhatsApp y su número telefónico real, reparando filas antiguas si existieran.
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

    // Persistir vínculo y reparar si el LID quedó guardado como telefono_wa anteriormente
    void (async () => {
      try {
        const sinPais = phoneNorm.replace(/^57/, '');
        const { data: filas } = await supabase
          .from('clientes')
          .select('id, telefono_wa, email')
          .or(
            `telefono_wa.eq.${lidDigits},email.eq.lid:${lidDigits},telefono_wa.eq.${phoneNorm},telefono_wa.eq.${sinPais}`
          );

        if (!filas || filas.length === 0) return;

        const filaPhone = filas.find(
          (f) => f.telefono_wa === phoneNorm || f.telefono_wa === sinPais
        );
        const filaLid = filas.find(
          (f) => f.telefono_wa === lidDigits || f.email === `lid:${lidDigits}`
        );

        if (filaPhone && filaLid && filaPhone.id !== filaLid.id) {
          await supabase
            .from('reservas')
            .update({ cliente_id: filaPhone.id })
            .eq('cliente_id', filaLid.id);
          await supabase
            .from('clientes')
            .update({ email: `lid:${lidDigits}` })
            .eq('id', filaPhone.id);
          await supabase.from('clientes').delete().eq('id', filaLid.id);
          console.log(`[Baileys] 🔧 Clienta unificada (${lidDigits} -> ${phoneNorm}) en BD.`);
        } else if (!filaPhone && filaLid && esIdentificadorLid(filaLid.telefono_wa)) {
          await supabase
            .from('clientes')
            .update({ telefono_wa: phoneNorm, email: `lid:${lidDigits}` })
            .eq('id', filaLid.id);
          console.log(`[Baileys] 🔧 Teléfono real restaurado en cliente (${lidDigits} -> ${phoneNorm}).`);
        } else if (filaPhone && filaPhone.email !== `lid:${lidDigits}`) {
          await supabase
            .from('clientes')
            .update({ email: `lid:${lidDigits}` })
            .eq('id', filaPhone.id);
        }
      } catch (errPersist) {
        console.warn('[Baileys] Error persistiendo vínculo LID->teléfono:', errPersist);
      }
    })();

    return phoneNorm;
  }

  /**
   * Lee mapeos locales lid-mapping-*.json guardados por Baileys para hidratar `lidToPhoneMap` al iniciar.
   */
  private static async cargarMapeosLidLocales(authDir: string): Promise<void> {
    try {
      if (!fs.existsSync(authDir)) return;
      const files = await fs.promises.readdir(authDir);
      let cargados = 0;
      for (const f of files) {
        if (!f.startsWith('lid-mapping-') || !f.endsWith('.json')) continue;
        try {
          const content = await fs.promises.readFile(path.join(authDir, f), 'utf-8');
          const valor = String(JSON.parse(content) || '').replace(/\D/g, '');
          if (!valor) continue;

          if (f.endsWith('_reverse.json')) {
            const lidDigits = f.replace('lid-mapping-', '').replace('_reverse.json', '').replace(/\D/g, '');
            if (lidDigits.length >= 14 && valor.length >= 10 && valor.length <= 13) {
              const phoneNorm = valor.length === 10 && valor.startsWith('3') ? `57${valor}` : valor;
              this.lidToPhoneMap.set(lidDigits, phoneNorm);
              cargados++;
            }
          } else {
            const pnDigits = f.replace('lid-mapping-', '').replace('.json', '').replace(/\D/g, '');
            if (valor.length >= 14 && pnDigits.length >= 10 && pnDigits.length <= 13) {
              const phoneNorm = pnDigits.length === 10 && pnDigits.startsWith('3') ? `57${pnDigits}` : pnDigits;
              this.lidToPhoneMap.set(valor, phoneNorm);
              cargados++;
            }
          }
        } catch {}
      }
    } catch {}
  }

  /**
   * Hidrata en memoria los vínculos LID -> teléfono ya guardados en Supabase sin consultar servidores de WhatsApp.
   */
  private static async cargarMapeosLidDesdeBD(): Promise<void> {
    try {
      const { data: filas } = await supabase
        .from('clientes')
        .select('telefono_wa, email')
        .ilike('email', 'lid:%')
        .limit(500);
      if (!filas) return;
      for (const c of filas) {
        const lidEmail = extraerDigitosLid(c.email);
        const rawPhone = String(c.telefono_wa || '').replace(/\D/g, '');
        if (!lidEmail || !rawPhone || rawPhone.length < 10 || esIdentificadorLid(rawPhone)) continue;
        const ten = rawPhone.slice(-10);
        const phoneNorm = ten.startsWith('3') && ten.length === 10 ? `57${ten}` : rawPhone;
        this.lidToPhoneMap.set(lidEmail, phoneNorm);
      }
    } catch {}
  }

  /**
   * Sincroniza en segundo plano únicamente números pendientes sin LID mapeado (sin saturar WhatsApp ni los logs)
   */
  public static async sincronizarLids(forzar: boolean = false): Promise<void> {
    try {
      if (!this.socket || (!forzar && this.statusConexion !== 'CONECTADO')) return;
      const ahora = Date.now();
      if (!forzar && ahora - this.ultimoSyncLids < 15 * 60 * 1000) {
        return; // Cooldown de 15 min para no saturar consultas IQ hacia WhatsApp
      }
      this.ultimoSyncLids = ahora;

      const yaMapeados = new Set(Array.from(this.lidToPhoneMap.values()));
      const pendientes: string[] = [];

      try {
        const { data: dbClientes } = await supabase
          .from('clientes')
          .select('telefono_wa, email')
          .not('telefono_wa', 'is', null)
          .limit(300);
        if (dbClientes) {
          for (const c of dbClientes) {
            const raw = String(c.telefono_wa || '').replace(/\D/g, '');
            if (!raw || raw.length < 10 || esIdentificadorLid(raw)) continue;

            const ten = raw.slice(-10);
            const phoneNorm = ten.startsWith('3') && ten.length === 10 ? `57${ten}` : raw;

            const lidEmail = extraerDigitosLid(c.email);
            if (lidEmail) {
              this.lidToPhoneMap.set(lidEmail, phoneNorm);
              yaMapeados.add(phoneNorm);
            } else if (!yaMapeados.has(phoneNorm) && phoneNorm.length <= 13) {
              pendientes.push(phoneNorm);
            }
          }
        }
      } catch (errClientes) {
        console.warn('[Baileys] Error cargando teléfonos para LIDs:', errClientes);
      }

      const lotePendientes = Array.from(new Set(pendientes)).slice(0, 20);

      if (lotePendientes.length > 0 && this.socket) {
        const results: any = await Promise.race([
          this.socket.onWhatsApp(...lotePendientes),
          new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
        ]);
        if (results && Array.isArray(results)) {
          let nuevos = 0;
          for (const r of results) {
            if (r.lid && r.jid) {
              const lidDigits = String(r.lid).split('@')[0].replace(/\D/g, '');
              const yaExistia = this.lidToPhoneMap.has(lidDigits);
              const ok = await this.registrarMapeoLidTelefono(String(r.lid), String(r.jid));
              if (ok && !yaExistia) nuevos++;
            }
          }
          this.addDebugEvent('SYNC_LIDS_SUCCESS', { consultados: lotePendientes.length, nuevos });
          if (forzar && nuevos > 0) {
            console.log(`[Baileys] 🔗 Sincronización de LIDs completada (${nuevos} nuevos vinculados).`);
          }
        }
      }
    } catch (errSync: any) {
      this.addDebugEvent('SYNC_LIDS_ERROR', { error: errSync?.message || String(errSync) });
    }
  }

  public static addDebugEvent(tipo: string, detalle: any) {
    this.eventosDebug.unshift({
      hora: new Date().toLocaleTimeString('es-CO', { timeZone: 'America/Bogota' }),
      tipo,
      detalle,
    });
    if (this.eventosDebug.length > 50) this.eventosDebug.pop();
  }

  /**
   * Obtiene la lista blanca de números autorizados.
   * Lista blanca desactivada: retorna vacío ya que el bot opera en MODO ABIERTO universal.
   */
  public static getWhitelist(): string[] {
    return [];
  }

  /**
   * MODO ABIERTO: el bot responde a cualquier número entrante (salvo los que estén restringidos).
   */
  public static estaEnListaBlanca(_telefonoLimpio: string): boolean {
    return true;
  }

  /**
   * Simula retardo humano (espera asíncrona)
   */
  private static delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Restaura la sesión desde la base de datos de Supabase si el disco local está vacío (como en Render)
   */
  private static async restaurarSesionDesdeSupabase(authDir: string): Promise<boolean> {
    const credsPath = path.join(authDir, 'creds.json');
    if (fs.existsSync(credsPath)) return true;

    try {
      const complejos = await BookingService.getComplejos();
      const tokenData = complejos[0]?.whatsapp_token;
      if (!tokenData || !tokenData.includes('"creds.json"')) return false;

      const bundle = JSON.parse(tokenData);
      let restaurados = 0;
      for (const [nombreArchivo, contenido] of Object.entries(bundle)) {
        const strContenido = contenido as string;
        fs.writeFileSync(path.join(authDir, nombreArchivo), strContenido, 'utf-8');
        restaurados++;
      }
      console.log(`💾 Sesión de Baileys restaurada exitosamente desde Supabase (${restaurados} archivos).`);
      return true;
    } catch (err) {
      console.error('Error restaurando sesión de Baileys desde Supabase:', err);
      return false;
    }
  }

  /**
   * Respalda automáticamente los archivos de sesión en Supabase de forma 100% asíncrona para no bloquear el Event Loop
   */
  private static debounceGuardado: NodeJS.Timeout | null = null;
  private static respaldarSesionEnSupabase(authDir: string, inmediato: boolean = false): void {
    if (this.debounceGuardado) clearTimeout(this.debounceGuardado);

    const ejecutarRespaldo = async () => {
      try {
        const credsPath = path.join(authDir, 'creds.json');
        if (!fs.existsSync(credsPath)) return;

        const files = await fs.promises.readdir(authDir);
        const bundle: Record<string, string> = {};
        for (const f of files) {
          const filePath = path.join(authDir, f);
          try {
            const stat = await fs.promises.stat(filePath);
            if (stat.isFile()) {
              bundle[f] = await fs.promises.readFile(filePath, 'utf-8');
            }
          } catch {}
        }

        const serialized = JSON.stringify(bundle);
        const complejos = await BookingService.getComplejos();
        const complejoId = complejos[0]?.id;
        if (complejoId) {
          await supabase
            .from('complejos')
            .update({ whatsapp_token: serialized })
            .eq('id', complejoId);
          console.log(`💾 Sesión de WhatsApp respaldada permanentemente en Supabase (${Object.keys(bundle).length} archivos).`);
        }
      } catch (err) {
        console.error('Error respaldando sesión en Supabase:', err);
      }
    };

    if (inmediato) {
      ejecutarRespaldo();
    } else {
      this.debounceGuardado = setTimeout(ejecutarRespaldo, 2000);
    }
  }

  /**
   * Inicializa la conexión de Baileys con blindaje anti-baneo
   */
  static async iniciar(): Promise<void> {
    if (this.isStarting) {
      console.log('[Baileys] ⏳ Ya hay una inicialización en curso. Omitiendo llamada duplicada.');
      return;
    }
    this.isStarting = true;

    if (this.reconectarTimeout) {
      clearTimeout(this.reconectarTimeout);
      this.reconectarTimeout = null;
    }

    // Si ya existía un socket previo, desvincular listeners primero y cerrarlo para evitar colisiones o bucles de reconexión
    this.limpiarSocketPrevio('Reinicio de instancia Baileys');

    try {
      const authDir = path.join(process.cwd(), 'baileys_auth_info');
      if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir, { recursive: true });
      }

      // 1. Restaurar sesión previa de Supabase si estamos en un contenedor nuevo (como Render)
      await this.restaurarSesionDesdeSupabase(authDir);
      await this.cargarMapeosLidLocales(authDir);
      await this.cargarMapeosLidDesdeBD();

      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      // Asegurar que cada nueva sesión Signal (session-*.json) o PreKey (pre-key-*.json) se respalde en Supabase
      const originalKeysSet = state.keys.set.bind(state.keys);
      state.keys.set = async (data) => {
        await originalKeysSet(data);
        this.respaldarSesionEnSupabase(authDir);
      };

      const { version } = await fetchLatestBaileysVersion();

      console.log('\n======================================================');
      console.log('🤖 INICIANDO SERVICIO BLINDADO DE BAILEYS (WHATSAPP)');
      console.log(`📦 Versión del protocolo WhatsApp Web: ${version.join('.')}`);
      const whitelist = this.getWhitelist();
      if (whitelist.length > 0) {
        console.log(`🛡️  MODO LISTA BLANCA ACTIVO: Solo responderá a: [${whitelist.join(', ')}]`);
      } else {
        console.log('⚠️  MODO ABIERTO: Sin lista blanca (responderá a todos los chats)');
      }
      console.log('======================================================\n');

      this.statusConexion = 'CONECTANDO';

      // Bloquear solicitudes PeerDataOperation (PLACEHOLDER_MESSAGE_RESEND) hacia el celular
      // que causaban las notificaciones en ráfaga de "Sincronizando con WhatsApp en Windows"
      const noopPlaceholderCache = {
        get: <T>(_key: string): T | undefined => true as unknown as T,
        set: (): void => {},
        del: (): void => {},
        flushAll: (): void => {},
      };

      // Blindaje de conexión: fireInitQueries desactivado para evitar Time-out 408 en 'init queries'
      const currentSocket = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'warn' }),
        browser: Browsers.windows('Desktop'),
        fireInitQueries: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        placeholderResendCache: noopPlaceholderCache,
        shouldIgnoreJid: (jid) =>
          !jid ? false : Boolean(isJidBroadcast(jid) || isJidGroup(jid) || jid.endsWith('@newsletter') || jid.includes('@broadcast')),
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 20000,
        keepAliveIntervalMs: 20000,
        emitOwnEvents: false,
        retryRequestDelayMs: 150,
        getMessage: async (key) => {
          if (key?.id && this.mensajeStore.has(key.id)) {
            const msg = this.mensajeStore.get(key.id);
            this.addDebugEvent('REINTENTO_GETMESSAGE', { id: key.id });
            return msg;
          }
          return undefined;
        },
      });
      this.socket = currentSocket;

      // Diagnóstico ligero de tramas entrantes directas (solo chats 1:1, sin grupos ni estados)
      currentSocket.ws.on('CB:message', (node: any) => {
        try {
          const from = String(node?.attrs?.from || '');
          if (!from || isJidGroup(from) || isJidBroadcast(from) || from.endsWith('@newsletter') || from.includes('@broadcast')) {
            return;
          }
          console.log(
            `[Baileys] 📡 Trama CB:message recibida de=${from} tipo=${node?.attrs?.type || 'text'} offline=${Boolean(node?.attrs?.offline)} id=${node?.attrs?.id || ''}`
          );
        } catch {}
      });

      // Garantizar que ningún evento entrante quede retenido en el buffer interno de Baileys
      if (this.flushInterval) clearInterval(this.flushInterval);
      this.flushInterval = setInterval(() => {
        try {
          if (this.socket?.ev?.isBuffering()) {
            this.socket.ev.flush();
          }
        } catch (e) {}
      }, 300);

      // Watchdog anti-zombie (detecta WebSockets colgados tras hibernación en Render)
      if (this.watchdogInterval) clearInterval(this.watchdogInterval);
      this.watchdogInterval = setInterval(() => {
        try {
          if (this.statusConexion !== 'CONECTADO' || !this.socket || this.isStarting) return;
          const wsAny = (this.socket as any)?.ws;
          const wsCerrado =
            wsAny &&
            (wsAny.isClosed === true ||
              wsAny.isClosing === true ||
              (typeof wsAny.isOpen === 'boolean' && !wsAny.isOpen) ||
              (typeof wsAny.socket?.readyState === 'number' && wsAny.socket.readyState > 1));
          if (wsCerrado) {
            console.warn('⚠️ [Baileys] Socket inactivo detectado tras hibernación/red. Reconectando automáticamente...');
            void this.reconectarSuave();
          }
        } catch {}
      }, 45000);

      // Procesar todos los eventos de forma ordenada verificando que provengan del socket activo actual
      this.unsubProcess = currentSocket.ev.process(async (events) => {
        if (this.socket !== currentSocket) return;

        // 1. Guardado de credenciales independiente y no bloqueante
        if (events['creds.update']) {
          try {
            await saveCreds();
            this.respaldarSesionEnSupabase(authDir);
          } catch (e) {
            console.error('Error guardando credenciales:', e);
          }
        }

        // 2. Control de estado de conexión
        if (events['connection.update']) {
          const update = events['connection.update'];
          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            this.qrCode = qr;
            this.statusConexion = 'ESPERANDO_QR';
            console.log('\n📲 ESCANEA ESTE CÓDIGO QR EN TU WHATSAPP (Dispositivos vinculados):\n');
            qrcode.generate(qr, { small: true });
            console.log('👆 Abre WhatsApp > Dispositivos Vinculados > Vincular un dispositivo.\n');
          }

          if (connection === 'close') {
            this.statusConexion = 'DESCONECTADO';
            const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
            const debeReconectar = statusCode !== DisconnectReason.loggedOut;

            this.addDebugEvent('CONEXION_CERRADA', { statusCode, debeReconectar });
            console.log(`⚠️ Conexión de Baileys cerrada (Código: ${statusCode}). Reconectando: ${debeReconectar}`);

            if (this.reconectarTimeout) {
              clearTimeout(this.reconectarTimeout);
              this.reconectarTimeout = null;
            }

            if (statusCode === DisconnectReason.loggedOut) {
              console.log('❌ Sesión cerrada desde el celular. Limpiando credenciales antiguas...');
              try {
                fs.rmSync(authDir, { recursive: true, force: true });
                const complejos = await BookingService.getComplejos();
                if (complejos[0]?.id) {
                  await supabase.from('complejos').update({ whatsapp_token: null }).eq('id', complejos[0].id);
                }
              } catch (e) {
                console.error('Error limpiando authDir:', e);
              }
              this.reconectarTimeout = setTimeout(() => this.iniciar(), 6000);
            } else if (debeReconectar) {
              // Retardo controlado para evitar spam o tormentas de reconexión
              this.reconectarTimeout = setTimeout(() => this.iniciar(), 5000);
            }
          } else if (connection === 'open') {
            this.statusConexion = 'CONECTADO';
            this.qrCode = null;
            this.addDebugEvent('CONEXION_ABIERTA', { usuario: currentSocket.user?.id });
            console.log('\n✅ ¡BAILEYS CONECTADO EXITOSAMENTE A WHATSAPP!');
            console.log(`📱 Usuario conectado: ${currentSocket.user?.id || 'Sesión Activa'}\n`);
            this.respaldarSesionEnSupabase(authDir);
            setTimeout(() => {
              if (this.socket === currentSocket && this.statusConexion === 'CONECTADO') {
                void this.sincronizarLids();
              }
            }, 12000);
          }
        }

        // 2B. Escuchar contactos entrantes para mapear LIDs <-> teléfonos reales automáticamente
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

        // 3. Procesar mensajes entrantes por cola independiente por chat (sin bloquear otros chats ni ev.process)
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
              // Ignorar historial antiguo (>10 min), pero sí atender mensajes offline recientes tras despertar de Render
              if (tsSeg > 0 && ahoraSeg - tsSeg > 600) {
                continue;
              }
            }
            const claveChat = m.key?.remoteJid ? jidNormalizedUser(m.key.remoteJid) : 'global';
            this.encolarMensajeChat(claveChat, () => this.procesarMensajeEntrante(m));
          }
        }
      });
  } finally {
    this.isStarting = false;
  }
}

  /**
   * Limpia credenciales y solicita un nuevo código QR
   */
  public static async desvincularYReiniciar(): Promise<void> {
    const authDir = path.join(process.cwd(), 'baileys_auth_info');
    try {
      if (this.reconectarTimeout) {
        clearTimeout(this.reconectarTimeout);
        this.reconectarTimeout = null;
      }
      this.limpiarSocketPrevio('Reinicio manual solicitado');
      fs.rmSync(authDir, { recursive: true, force: true });
      const complejos = await BookingService.getComplejos();
      if (complejos[0]?.id) {
        await supabase.from('complejos').update({ whatsapp_token: null }).eq('id', complejos[0].id);
      }
      this.statusConexion = 'DESCONECTADO';
      this.qrCode = null;
      this.procesadosCache.clear();
      this.eventosDebug = [];
      console.log('🔄 Sesión limpiada por completo. Generando nuevo QR...');
      setTimeout(() => this.iniciar(), 1000);
    } catch (err) {
      console.error('Error desvinculando sesión:', err);
    }
  }

  /**
   * Procesa cada mensaje con las protecciones de lista blanca y comportamiento humano
   */
  public static async procesarMensajeEntrante(m: WAMessage): Promise<void> {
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
      // Si es un eco antiguo emitido por una instancia previa de Baileys (3EB0...), acusar recibo para limpiarlo de la cola
      if (m.messageStubType === 2 && m.key?.fromMe && m.key?.id?.startsWith('3EB0') && rawJid) {
        this.socket.sendReceipt(rawJid, undefined, [m.key.id], 'sender' as any).catch(() => {});
      } else if (rawJid && !isJidGroup(rawJid) && !isJidBroadcast(rawJid) && !rawJid.endsWith('@newsletter')) {
        console.warn(
          `[Baileys] ⚠️ Mensaje entrante sin cuerpo descifrado de ${rawJid} (fromMe=${Boolean(m.key?.fromMe)}, stubType=${m.messageStubType}, params=${JSON.stringify(m.messageStubParameters || [])})`
        );
      }
      return;
    }

    // Guardar copia del mensaje en almacén para reintentos de cifrado
    if (m.key.id && m.message) {
      this.mensajeStore.set(m.key.id, m.message);
    }

    // 1. BLINDAJE: Filtrar grupos, difusiones y canales
    if (
      !rawJid ||
      isJidGroup(rawJid) ||
      isJidBroadcast(rawJid) ||
      rawJid.includes('@broadcast') ||
      rawJid.endsWith('@newsletter')
    ) {
      return;
    }

    // Normalizar JID a formato base sin sufijos de dispositivo (ej. 57313...:1@s.whatsapp.net -> 57313...@s.whatsapp.net)
    const normalizedJid = jidNormalizedUser(rawJid);

    // Deduplicación por ID de mensaje
    const msgId = m.key.id || '';
    if (!msgId || this.procesadosCache.has(msgId)) return;
    this.procesadosCache.add(msgId);
    if (this.procesadosCache.size > 2000) {
      this.procesadosCache.clear();
    }

    // Si viene de un LID pero trae senderPn / participantPn / remoteJidAlt / participant con teléfono real, mapearlo
    if (isLidUser(normalizedJid)) {
      const lidRaw = normalizedJid.split('@')[0].replace(/\D/g, '');
      const candidatosPn = [
        m.key?.senderPn,
        m.key?.participantPn,
        (m.key as any)?.remoteJidAlt,
        m.key?.participant,
      ];
      for (const cand of candidatosPn) {
        if (!cand) continue;
        const candNorm = jidNormalizedUser(String(cand));
        if (candNorm && !isLidUser(candNorm)) {
          const resuelto = await this.registrarMapeoLidTelefono(lidRaw, candNorm);
          if (resuelto) {
            break;
          }
        }
      }
    }

    // 2. Extraer teléfono limpio y resolver LID de WhatsApp sin bloquear la respuesta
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
        } else {
          void this.sincronizarLids();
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

      // Mensaje enviado desde el celular / WhatsApp Web hacia una clienta (chat ordinario)
      if (!esChatPropio) {
        // Esperar un instante por si es el eco de un mensaje del propio bot cuyo ID aún no se registró
        await this.delay(1500);
        if (this.botEnviadosIds.has(msgId)) return;

        // Mensaje escrito por una persona (admin / especialista): silenciar el bot SOLO para este chat
        const textoHumano = (
          m.message.conversation ||
          m.message.extendedTextMessage?.text ||
          ''
        ).trim().toLowerCase();

        if (textoHumano === '#bot' || textoHumano === '/bot') {
          this.reactivarChat(telefonoLimpio);
        } else {
          this.silenciarChatTemporalmente(telefonoLimpio, 'respuesta humana');
        }
        return;
      }
      this.addDebugEvent('CHAT_PROPIO_TEST', { telefonoLimpio });
      console.log(`[Baileys] 🧪 Mensaje de prueba recibido en chat propio: ${telefonoLimpio}`);
    }

    this.addDebugEvent('MENSAJE_ENTRANTE', { rawJid, normalizedJid, telefonoLimpio, fromMe: m.key.fromMe });
    console.log(`[Baileys] 📨 Mensaje entrante de: ${rawJid} -> Normalizado: ${normalizedJid} (Teléfono: ${telefonoLimpio})`);

    // 4. MODO ABIERTO: Verificar si el número está en la lista de exclusión (atención humana / bot silenciado)
    const esExcluido = await BotExclusionsService.esNumeroExcluido(telefonoLimpio);
    if (esExcluido) {
      this.addDebugEvent('IGNORADO_ATENCION_HUMANA', { telefonoLimpio });
      console.log(`[Baileys] 👤 Mensaje de ${telefonoLimpio} ignorado (en lista de atención humana).`);
      return;
    }

    // 4B. SILENCIO TEMPORAL: una persona (admin / especialista) está atendiendo este chat, el bot no interviene
    if (!m.key.fromMe && this.estaSilenciadoTemporalmente(telefonoLimpio)) {
      this.addDebugEvent('IGNORADO_SILENCIO_TEMPORAL', { telefonoLimpio });
      console.log(`[Baileys] 🤫 Mensaje de ${telefonoLimpio} ignorado (chat en atención humana temporal).`);
      return;
    }

    // 5. Desenvolver contenido del mensaje si viene encapsulado (efímeros, view-once, multimedia con caption, deviceSent)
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

    // Extraer texto y adjuntos del mensaje (incluyendo clics de botones interactivos)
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

    // Evitar bucle en chat propio: nunca auto-responder a los propios mensajes emitidos por el bot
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

    // 6. BLINDAJE Y PRIVACIDAD:
    // NO marcar mensajes como leídos (readMessages desactivado) para no alterar las insignias de mensajes
    // no leídos ni poner en azul los chats personales o clientes en el WhatsApp del usuario.
    // Se mantiene un retardo natural antes de responder para simular presencia humana.
    await this.delay(1000 + Math.random() * 1000);

    // 7. Obtener complejo/spa
    const complejos = await BookingService.getComplejos();
    const complejo: Complejo = complejos[0];
    const nombrePush = m.pushName || undefined;

    // Normalizar a formato Colombia internacional estándar (573XXXXXXXXX) para consultas en BD
    const telefonoNormalizado = telefonoLimpio.startsWith('57')
      ? telefonoLimpio
      : telefonoLimpio.length === 10
      ? `57${telefonoLimpio}`
      : telefonoLimpio;

    // Enviar respuesta al chat de origen (o a número telefónico si es chat propio)
    const jidDestino = m.key.fromMe
      ? `${telefonoNormalizado}@s.whatsapp.net`
      : rawJid;

    this.addDebugEvent('TEXTO_PROCESANDO', { telefonoNormalizado, texto, jidDestino });

    // Si envió imagen de comprobante, enviar de inmediato mensaje de espera (salvo si reporta una queja o inconsistencia)
    if (directBuffer && !AIReceptionistService.esDerivacionInmediataAsesor(texto)) {
      const nombreDest = nombrePush ? ` ${nombrePush}` : '';
      const msgEspera =
        `🌸 *¡Hola${nombreDest}!* Recibimos tu comprobante de pago 💕.\n\n` +
        `⏳ Estamos confirmando tu transferencia, por favor espera un momento mientras validamos los datos... 🔍✨`;

      await this.enviarConTipeoHumano(jidDestino, msgEspera);
    }

    // 8. Procesar con el cerebro de WhatsAppFlow (IA Gemini + Supabase)
    const respuestaBot = await WhatsAppFlow.procesarMensaje(
      telefonoNormalizado,
      texto,
      nombrePush,
      complejo,
      undefined,
      mediaType,
      directBuffer
    );

    // 9. Enviar respuesta adaptada para Baileys con presencia de tipeo humano
    await this.enviarConTipeoHumano(jidDestino, respuestaBot);

    // 10. Si la clienta pidió asesor, reportó inconsistencia/queja/problema/reclamo o el flujo indicó atención humana, pausar el bot 1 hora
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
   * Envía un mensaje simulando comportamiento humano (escribiendo...) y adaptando menús interactivos
   */
  private static async enviarConTipeoHumano(
    remoteJid: string,
    response: string | BotResponse,
    esProactivo: boolean = false
  ): Promise<boolean> {
    if (!this.socket) return false;

    // Responder SIEMPRE directamente al chat exacto desde donde provino el mensaje
    const targetJid = jidNormalizedUser(remoteJid);
    const textoFinal = this.formatearTextoParaBaileys(response);
    if (!textoFinal.trim()) {
      console.warn(`[Baileys] Texto final vacío para ${targetJid}, no se envía mensaje.`);
      return false;
    }
    let enviadoOk = false;

    if (!esProactivo) {
      // 1. Simular presencia de "escribiendo..." (composing) con timeout corto para nunca bloquear el envío
      try {
        await Promise.race([
          this.socket.sendPresenceUpdate('composing', targetJid),
          this.delay(2000),
        ]);
      } catch (e) {
        // Ignorar si falla presencia
      }

      // 2. Retardo natural proporcional a la longitud del texto (1.5s a 3.5s)
      const msTipeo = Math.min(1800 + textoFinal.length * 10, 3800) + Math.random() * 500;
      await this.delay(msTipeo);

      // 3. Pausar presencia
      try {
        await Promise.race([
          this.socket.sendPresenceUpdate('paused', targetJid),
          this.delay(1500),
        ]);
      } catch (e) {}
    } else {
      await this.delay(350);
    }

    // 4. Envío garantizado del mensaje en formato texto estándar con timeout anti-bloqueo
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
        if (sent.message) {
          this.mensajeStore.set(sent.key.id, sent.message);
        }
      }
      this.addDebugEvent('RESPUESTA_TEXTO_ENVIADA', { destinatario: targetJid, preview: textoFinal.slice(0, 60) });
      const textoLog = textoFinal.replace(/\r?\n/g, ' \\n ');
      console.log(`[Baileys] 🤖 Respuesta enviada a ${targetJid}: "${textoLog}"`);
      enviadoOk = true;
    } catch (sendErr: any) {
      console.error('[Baileys] ❌ Error enviando mensaje a:', targetJid, sendErr?.message || sendErr);
      this.addDebugEvent('ERROR_ENVIO', { destinatario: targetJid, error: String(sendErr) });
      const errMsg = String(sendErr?.message || '');
      if (errMsg.includes('Connection Closed') || errMsg.includes('Timed Out')) {
        void this.reconectarSuave();
      }

      // Fallback: si falló el envío a un @lid, intentar enviar directamente al número telefónico normalizado @s.whatsapp.net
      if (isLidUser(targetJid)) {
        const lidOnly = targetJid.split('@')[0].replace(/\D/g, '');
        const telReal = this.lidToPhoneMap.get(lidOnly);
        if (telReal) {
          const fallbackJid = `${telReal}@s.whatsapp.net`;
          try {
            console.log(`[Baileys] 🔄 Reintentando envío a través de JID telefónico: ${fallbackJid}`);
            const sentFallback = await this.socket.sendMessage(fallbackJid, { text: textoFinal });
            if (sentFallback?.key?.id) {
              this.botEnviadosIds.add(sentFallback.key.id);
              this.procesadosCache.add(sentFallback.key.id);
              if (sentFallback.message) {
                this.mensajeStore.set(sentFallback.key.id, sentFallback.message);
              }
            }
            this.addDebugEvent('RESPUESTA_FALLBACK_ENVIADA', { destinatario: fallbackJid });
            const textoLogFallback = textoFinal.replace(/\r?\n/g, ' \\n ');
            console.log(`[Baileys] 🤖 Respuesta enviada por fallback telefónico a ${fallbackJid}: "${textoLogFallback}"`);
            enviadoOk = true;
          } catch (fallbackErr) {
            console.error('[Baileys] ❌ Fallback telefónico también falló:', fallbackErr);
          }
        }
      }
    }
    return enviadoOk;
  }

  /**
   * Adapta las respuestas interactivas de Meta (botones/listas) a formato de texto legible
   * con números claros para que el usuario responda con 1, 2, 3...
   */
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

  /**
   * Envía un mensaje proactivo o recordatorio directo a través de Baileys
   */
  static async enviarMensajeDirecto(
    telefono: string,
    mensaje: string | BotResponse,
    botones?: Array<{ id: string; title: string }>
  ): Promise<boolean> {
    // Si el socket está reconectándose (p. ej. tras hibernar el servidor), esperar hasta 10 s a que vuelva a estar conectado
    // (si no vuelve, index.ts reintenta el envío automáticamente a los 1, 3 y 8 minutos)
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

    // Solo consultar onWhatsApp para números telefónicos reales (evita falsos envíos usando un LID como teléfono)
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

    // Si tiene botones, estructurarlos como opciones numeradas para compatibilidad universal en cualquier teléfono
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
      if (this.isStarting) return;
      this.addDebugEvent('RECONEXION_MANUAL', { timestamp: new Date().toISOString() });
      if (this.reconectarTimeout) {
        clearTimeout(this.reconectarTimeout);
        this.reconectarTimeout = null;
      }
      this.statusConexion = 'CONECTANDO';
      this.limpiarSocketPrevio('Reconexión suave');
      this.reconectarTimeout = setTimeout(() => {
        void this.iniciar();
      }, 1500);
    } catch (e: any) {
      console.error('[Baileys] Error reconectando:', e?.message);
    }
  }

  /**
   * Estado actual de Baileys para consulta en endpoints
   */
  static getEstado() {
    const wsAny = (this.socket as any)?.ws;
    const wsInactivo =
      this.statusConexion === 'CONECTADO' &&
      wsAny &&
      (wsAny.isClosed === true || wsAny.isClosing === true || (typeof wsAny.isOpen === 'boolean' && !wsAny.isOpen));
    return {
      status: wsInactivo ? 'CONECTANDO' : this.statusConexion,
      tieneQr: !!this.qrCode,
      qr: this.qrCode,
      whitelist: this.getWhitelist(),
      usuarioConectado: this.socket?.user?.id || null,
    };
  }
}
