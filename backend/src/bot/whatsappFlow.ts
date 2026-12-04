import { BookingService, Complejo, Cancha, HorarioDisponible, getMontoAnticipoFijo, requiereAnticipoParaFecha, formatearCuentasRecaudoMensaje, getLlaveNumero, getTitularLimpio, enriquecerCancha, esIdentificadorLid, extraerDigitosLid, obtenerNombreRealManicurista, formatearHora12h, formatearFechaHora12h, COMPLEJO_COLUMNS_SIN_TOKEN } from '../services/bookingService.js';
import { ReceiptVerificationService } from '../services/receiptVerificationService.js';
import { AIReceptionistService, CitaActivaResumen, ContextoClientaCitas } from '../services/aiReceptionistService.js';
import { NLUIntentService } from '../services/nluIntentService.js';
import { supabase } from '../config/supabase.js';
import { notificarCambioReservas } from '../services/realtimeService.js';
import { SessionStoreService } from '../services/sessionStoreService.js';

export interface InteractiveRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveSection {
  title?: string;
  rows: InteractiveRow[];
}

export interface BotInteractiveMessage {
  type: 'list';
  header?: string;
  body: string;
  footer?: string;
  action: {
    button: string; // Max 20 chars
    sections: InteractiveSection[];
  };
}

export interface BotCtaUrlAction {
  name: 'cta_url';
  parameters: {
    display_text: string;
    url: string;
  };
}

export interface BotCtaUrlMessage {
  type: 'cta_url';
  header?: string;
  body: string;
  footer?: string;
  action: BotCtaUrlAction;
}

export interface BotResponse {
  texto: string;
  interactive?: BotInteractiveMessage | BotCtaUrlMessage;
  urlRedirect?: string;
  pausarBot?: boolean;
  esDerivacionAsesor?: boolean;
}

interface UserSession {
  paso: 'INICIO' | 'ATENDIENDO' | 'SELECCION_CANCHA' | 'SELECCION_FECHA' | 'SELECCION_HORA' | 'CONFIRMACION' | 'ESPERA_PAGO' | 'PEDIDO_ESPERA_DIRECCION';
  complejoId?: string;
  canchasDisponibles?: Cancha[];
  canchaSeleccionada?: Cancha;
  fechaSeleccionada?: string; // YYYY-MM-DD
  horariosDisponibles?: HorarioDisponible[];
  horarioSeleccionado?: HorarioDisponible;
  reservaId?: string;
  nombreCliente?: string;
  ultimoMensaje: number;
  linkEnviado?: boolean;
  linkEnviadoAt?: number;
  pedidoInfo?: {
    detalle: string;
    total: number;
    direccion?: string;
    items?: string[];
  };
}

const sesiones: Map<string, UserSession> = new Map();
const REGEX_HORARIO_REAL_WA = /\[HORARIO_REAL:([^|\]]+)\|([^\]]+)\]/i;

const RESERVA_COMPROBANTE_COLS =
  'id, cancha_id, cliente_id, fecha_inicio, fecha_fin, estado, valor_total, valor_anticipo_requerido, notas, expiracion_reserva, canchas!inner(id, nombre, complejo_id), clientes(id, nombre, telefono_wa)';
const RESERVA_COMPROBANTE_COLS_SIMPLE =
  'id, cancha_id, cliente_id, fecha_inicio, fecha_fin, estado, valor_total, valor_anticipo_requerido, notas, expiracion_reserva, canchas(id, nombre, complejo_id), clientes(id, nombre, telefono_wa)';
const RESERVA_RECORDATORIO_RESP_COLS =
  'id, cancha_id, cliente_id, fecha_inicio, fecha_fin, estado, valor_total, valor_anticipo_requerido, notas, canchas!inner(id, nombre, complejo_id, complejos!inner(id, slug, nombre, tipo_negocio, direccion)), clientes(id, nombre, telefono_wa)';
const RESERVA_MISMO_DIA_COLS =
  'id, cancha_id, cliente_id, fecha_inicio, fecha_fin, estado, notas, canchas(id, nombre)';

/**
 * Concatena una nota nueva a las notas existentes de una reserva sin sobrescribir
 * metadatos críticos ([HORARIO_REAL:...], Servicio:, Agendado en cabina por:, etc.).
 */
function anexarNotaReserva(notasActuales: string | null | undefined, nuevaNota: string): string {
  const prev = String(notasActuales || '').trim();
  const next = String(nuevaNota || '').trim();
  if (!next) return prev;
  if (!prev) return next;
  return `${prev} | ${next}`;
}

function hidratarHorarioRealWa<T extends { fecha_inicio?: string; fecha_fin?: string; notas?: string | null }>(r: T): T {
  if (!r) return r;
  const match = (r.notas || '').match(REGEX_HORARIO_REAL_WA);
  if (match && match[1] && match[2]) {
    const iniMs = new Date(match[1].trim()).getTime();
    const finMs = new Date(match[2].trim()).getTime();
    if (!isNaN(iniMs) && !isNaN(finMs) && finMs > iniMs) {
      return {
        ...r,
        fecha_inicio: new Date(iniMs).toISOString(),
        fecha_fin: new Date(finMs).toISOString(),
      };
    }
  }
  return r;
}

export class WhatsAppFlow {
  /**
   * Construye enlaces a la agenda web separando ?lid= de ?tel= para nunca prellenar un LID como celular real.
   */
  private static construirUrlAgendaSpa(
    baseUrl: string,
    opts: { telefono?: string; nombre?: string; reagendarId?: string }
  ): string {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const queryParams = new URLSearchParams();
    if (opts.reagendarId) queryParams.set('reagendar', opts.reagendarId);
    const rawTel = String(opts.telefono || '').replace(/\D/g, '');
    if (rawTel) {
      if (esIdentificadorLid(opts.telefono) || rawTel.length >= 14) {
        queryParams.set('lid', rawTel);
      } else if (rawTel.length >= 10) {
        queryParams.set('tel', rawTel);
      }
    }
    if (opts.nombre) queryParams.set('nombre', opts.nombre);
    const qs = queryParams.toString();
    return `${cleanBase}${opts.reagendarId ? '/' : ''}${qs ? `?${qs}` : ''}`;
  }

  /**
   * Consulta en tiempo real si la clienta ya tiene citas próximas activas en Supabase
   * para responder de forma contextual en lugar de enviar el saludo genérico con link.
   */
  private static async obtenerContextoClientaActiva(telefono: string): Promise<ContextoClientaCitas | undefined> {
    try {
      const digits = String(telefono || '').replace(/\D/g, '');
      if (digits.length < 7) return undefined;
      const esLid = esIdentificadorLid(telefono) || digits.length >= 14;
      const conPais = !esLid && digits.length === 10 && digits.startsWith('3') ? `57${digits}` : digits;
      const sinPais = !esLid && conPais.startsWith('57') && conPais.length === 12 ? conPais.slice(2) : digits;

      const { data: clientes } = await supabase
        .from('clientes')
        .select('id, nombre, telefono_wa')
        .or(
          esLid
            ? `email.eq.lid:${digits},telefono_wa.eq.${digits}`
            : `telefono_wa.eq.${conPais},telefono_wa.eq.${sinPais}`
        );

      if (!clientes || clientes.length === 0) return undefined;

      const clienteIds = clientes.map((c) => c.id);
      const nombreCliente = clientes.find((c) => c.nombre?.trim())?.nombre?.trim();
      const telRealEncontrado = clientes.find(
        (c) => c.telefono_wa && !esIdentificadorLid(c.telefono_wa)
      )?.telefono_wa;
      const telefonoContexto = telRealEncontrado
        ? String(telRealEncontrado).replace(/\D/g, '')
        : conPais;

      // Incluir citas desde hace 2 horas hacia adelante (cubre clientas llegando tarde o justo a su turno)
      const desdeIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const { data: reservas } = await supabase
        .from('reservas')
        .select('id, fecha_inicio, fecha_fin, estado, valor_total, valor_anticipo_requerido, notas, canchas(id, nombre)')
        .in('cliente_id', clienteIds)
        .in('estado', ['confirmada', 'pendiente_pago'])
        .gte('fecha_inicio', desdeIso)
        .order('fecha_inicio', { ascending: true })
        .limit(5);

      if (!reservas || reservas.length === 0) {
        return { nombre: nombreCliente, telefonoLimpio: telefonoContexto, citasActivas: [] };
      }

      const hoyCol = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
      const citasActivas: CitaActivaResumen[] = reservas.map((rRaw: any) => {
        const r = hidratarHorarioRealWa(rRaw);
        const notasStr = String(r.notas || '');
        const dIni = new Date(r.fecha_inicio);
        const dFin = new Date(r.fecha_fin || dIni.getTime() + 60 * 60 * 1000);

        const fechaLegible = dIni.toLocaleDateString('es-CO', {
          weekday: 'long',
          day: 'numeric',
          month: 'long',
          timeZone: 'America/Bogota',
        });
        const horaInicio = formatearFechaHora12h(dIni);
        const horaFin = formatearFechaHora12h(dFin);
        const fechaCol = dIni.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
        const matchServ = notasStr.match(/Servicio:\s*([^|[\n]+)/i);
        const servicio = matchServ?.[1]?.trim() || 'Servicio de uñas';
        const canchaEnr = r.canchas ? enriquecerCancha(r.canchas) : null;
        const especialista = canchaEnr?.nombre || r.canchas?.nombre || 'Especialista del spa';

        return {
          id: r.id,
          fechaLegible,
          horaInicio,
          horaFin,
          servicio,
          especialista,
          estado: r.estado === 'pendiente_pago' ? 'pendiente_pago' : 'confirmada',
          valorTotal: Number(r.valor_total || 0),
          anticipoRequerido: Number(r.valor_anticipo_requerido || 0),
          esHoy: fechaCol === hoyCol,
        };
      });

      return {
        nombre: nombreCliente,
        telefonoLimpio: telefonoContexto,
        citasActivas,
      };
    } catch (e) {
      console.warn('[WhatsAppFlow] Error consultando contexto de citas activas:', e);
      return undefined;
    }
  }

  /**
   * Formatea un resumen legible de las citas activas de la clienta
   */
  private static formatearResumenCitasActivas(citas: CitaActivaResumen[]): string {
    return citas
      .slice(0, 3)
      .map((c) => {
        const estadoTxt =
          c.estado === 'confirmada'
            ? '✅ Confirmada'
            : `⏳ Pendiente de abono ($${c.anticipoRequerido.toLocaleString('es-CO')})`;
        return (
          `📅 *${c.fechaLegible}* (${c.horaInicio} - ${c.horaFin})\n` +
          `💅 Servicio: *${c.servicio}*\n` +
          `👩‍🎨 Especialista: *${c.especialista}*\n` +
          `📌 Estado: ${estadoTxt}`
        );
      })
      .join('\n\n');
  }

  /**
   * Procesa el mensaje identificando a qué complejo deportivo pertenece
   * y genera respuestas interactivas de menú desplegable para WhatsApp
   */
  static async procesarMensaje(
    telefono: string,
    texto: string,
    nombrePush?: string,
    complejoDirecto?: Complejo,
    mediaId?: string,
    mediaType?: string,
    directImageBuffer?: Buffer
  ): Promise<BotResponse> {
    let session: UserSession | undefined;
    try {
      const ahora = Date.now();
      session = sesiones.get(telefono);

      // Si no está en RAM (ej. tras reinicio del contenedor), hidratar 1 fila desde wa_sesiones
      if (!session) {
        const persistida = await SessionStoreService.obtener(telefono);
        if (persistida) {
          session = {
            paso: (persistida.paso as UserSession['paso']) || 'INICIO',
            complejoId: persistida.complejoId,
            reservaId: persistida.reservaId,
            linkEnviado: persistida.linkEnviado,
            linkEnviadoAt: persistida.linkEnviadoAt,
            fechaSeleccionada: persistida.datosJson?.fechaSeleccionada,
            nombreCliente: persistida.datosJson?.nombreCliente,
            ultimoMensaje: persistida.ultimoMensaje,
          };
          sesiones.set(telefono, session);
        }
      }

      // Obtener complejo asignado
      const complejo = complejoDirecto || (await BookingService.getComplejos())[0];

      if (!session || ahora - session.ultimoMensaje > 4 * 60 * 60 * 1000 || session.complejoId !== complejo.id) {
        session = { paso: 'INICIO', complejoId: complejo.id, ultimoMensaje: ahora };
        sesiones.set(telefono, session);
      }
      session.ultimoMensaje = ahora;

      const input = texto.trim().toLowerCase();

      // Manejo de reinicio explícito para pruebas o limpiar conversaciones previas
      if (input === 'reiniciar' || input === 'reset' || input === 'limpiar' || input === 'borrar') {
        sesiones.delete(telefono);
        session = { paso: 'INICIO', complejoId: complejo.id, ultimoMensaje: ahora, linkEnviado: true };
        sesiones.set(telefono, session);
        const esSpa = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';
        if (esSpa) {
          const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
          const urlAgenda = this.construirUrlAgendaSpa(baseUrl, { telefono, nombre: nombrePush });

          const textoReinicio =
            `🔄 *Conversación reiniciada con éxito* 🌸\n\n` +
            `¡Hola reina! Tu sesión anterior ha sido limpiada por completo.\n` +
            `Para agendar tu cita, ver nuestros servicios y elegir tu manicurista preferida, toca el botón a continuación:\n\n` +
            `¡Te esperamos con amor para consentirte! 💕💅`;

          return {
            texto: `${textoReinicio}\n\n📅 *Agenda tu cita aquí:*\n${urlAgenda}`,
            urlRedirect: urlAgenda,
            interactive: {
              type: 'cta_url',
              header: '🌸 JL Mímate Nails Spa',
              body: textoReinicio,
              footer: 'JL Mímate Nails',
              action: {
                name: 'cta_url',
                parameters: {
                  display_text: '📅 Abrir Agenda',
                  url: urlAgenda,
                },
              },
            },
          };
        }
        return {
          texto: `🔄 *Conversación reiniciada con éxito.*\n\nEscribe *HOLA* para comenzar tu reserva en *${complejo.nombre}*.`,
        };
      }

      // 0. INTERCEPTACIÓN PRIORITARIA: Quejas, inconsistencias, problemas, reclamos o solicitud directa de asesor
      // Procede de inmediato al flujo de asesor sin pedirle escribir *ASESOR* ni enviarla al flujo de agenda/pago
      if (texto && texto.trim().length > 0 && AIReceptionistService.esDerivacionInmediataAsesor(texto)) {
        const esQueja = AIReceptionistService.esQuejaOInconsistencia(texto);
        session.paso = 'ATENDIENDO';
        session.linkEnviado = true;
        const derivacion = AIReceptionistService.generarRespuestaDerivacionHumana(complejo, {
          esQuejaOInconsistencia: esQueja,
          nombreClienta: nombrePush,
        });
        return {
          texto: derivacion.respuestaTexto || '👩‍💼 Enseguida nuestra encargada te atenderá personalmente por aquí.',
          pausarBot: true,
          esDerivacionAsesor: true,
        };
      }

      // Detección de respuesta al menú de recordatorio (Confirmar, Cancelar o Reagendar)
      const resRecordatorio = await this.manejarRespuestaRecordatorio(telefono, texto, input, complejo, session);
      if (resRecordatorio) {
        return resRecordatorio;
      }

      const esSpa = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';

      // 1. Detección de comprobante de pago o seguimiento de pre-reserva pendiente
      // Solo si envió imagen, si está en espera de pago, o si menciona pago/comprobante explícitamente teniendo una reserva pendiente
      const esConsultaPago = ['comprobante', 'abono', 'pago', 'transferencia', 'transferi', 'nequi', 'daviplata', 'cuenta', 'cuentas', 'soporte', 'pagar'].some(k => input.includes(k));
      if (mediaId || directImageBuffer || session.paso === 'ESPERA_PAGO' || esConsultaPago) {
        const resComprobante = await this.manejarRecepcionComprobante(telefono, complejo, session, mediaId, mediaType, texto, directImageBuffer);
        if (resComprobante) {
          return resComprobante;
        }
      }

      const inputNormalizado = input.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

      // ==============================================================================
      // FLUJO INTELIGENTE ANTI-BUCLE Y CONTEXTUAL PARA JL MÍMATE NAILS SPA
      // ==============================================================================
      if (esSpa && !mediaId && !directImageBuffer) {
        // Consultar si la clienta ya tiene citas próximas activas en Supabase
        const contextoClienta = await this.obtenerContextoClientaActiva(telefono);
        const tieneCitasActivas = Boolean(contextoClienta && contextoClienta.citasActivas.length > 0);
        const nombreClientaSaludo = contextoClienta?.nombre || nombrePush;

        // A. Agradecimientos, confirmaciones cortas o cortesías (CERO repetición de link)
        const cortesiasAgradecimiento = [
          'gracias',
          'muchas gracias',
          'muchisimas gracias',
          'mil gracias',
          'gracias hermosa',
          'gracias reina',
          'gracias nena',
          'gracias bonita',
          'muy amable',
          'ok gracias',
          'listo gracias',
          'vale gracias',
          'dale gracias',
        ];
        const cortesiasConfirmacion = [
          'ok',
          'oka',
          'okey',
          'okay',
          'oki',
          'okis',
          'listo',
          'lista',
          'vale',
          'dale',
          'perfecto',
          'bueno',
          'super',
          'genial',
          'excelente',
          'ya miro',
          'ya voy a mirar',
          'ya vi',
          'ya voy a entrar',
          'ya voy a agendar',
          'ya entro',
          'ya estoy mirando',
          'ya lo abro',
        ];

        const esAgradecimiento = cortesiasAgradecimiento.some(
          (c) => inputNormalizado === c || inputNormalizado.startsWith(c + ' ') || inputNormalizado.endsWith(' ' + c)
        );
        const esConfirmacionCorta = cortesiasConfirmacion.some(
          (c) => inputNormalizado === c || inputNormalizado.startsWith(c + ' ') || inputNormalizado.endsWith(' ' + c)
        );

        if (esAgradecimiento || esConfirmacionCorta) {
          session.paso = 'ATENDIENDO';
          if (tieneCitasActivas) session.linkEnviado = true;
          if (esAgradecimiento) {
            return {
              texto: `🌸 ¡Con muchísimo gusto, mi reina! 💕💅 Aquí estamos super atentas si tienes cualquier duda o necesitas ayuda con tu cita.`,
            };
          } else {
            return {
              texto: `🌸 ¡Dale hermosa! 💕 Si necesitas ayuda con tu cita o cualquier servicio, por aquí estamos para colaborarte.`,
            };
          }
        }

        // B. MANEJO CONTEXTUAL CUANDO LA CLIENTA YA TIENE CITA(S) ACTIVA(S)
        // Nunca responder con saludo genérico + link de agenda si ya tiene cita; analizar su intención y contexto real.
        if (tieneCitasActivas && contextoClienta) {
          session.linkEnviado = true;
          session.paso = 'ATENDIENDO';
          const proxima = contextoClienta.citasActivas[0];
          const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
          const linkReagendar = this.construirUrlAgendaSpa(baseUrl, {
            reagendarId: proxima.id,
            telefono: contextoClienta.telefonoLimpio,
          });

          // B1. Solicitud explícita de link para agendar OTRA cita adicional
          const pideLinkExplicito = [
            'pasame el link',
            'pasar el link',
            'pasa el link',
            'mandame el link',
            'manda el link',
            'enviame el link',
            'envia el link',
            'otro turno',
            'otra cita',
            'agendar otra',
            'abrir agenda',
            'ver agenda',
          ].some((k) => inputNormalizado.includes(k)) || ['link', 'enlace', 'agenda', 'menu'].includes(inputNormalizado);

          if (pideLinkExplicito) {
            return await this.manejarReenvioLink(telefono, session, complejo, nombreClientaSaludo);
          }

          // B2. Aviso de llegada, retraso o en camino (notifica al equipo y silencia el bot para atención humana)
          const esAvisoLlegadaORetraso = [
            'voy tarde',
            'llego tarde',
            'llegare tarde',
            'voy retrasad',
            'me demoro',
            'me atras',
            'un poco tarde',
            'minutos tarde',
            'estoy llegando',
            'ya voy llegando',
            'voy llegando',
            'ya llegue',
            'estoy afuera',
            'en camino',
            'ya sali',
          ].some((k) => inputNormalizado.includes(k));

          if (esAvisoLlegadaORetraso) {
            const saludo = nombreClientaSaludo ? ` ${nombreClientaSaludo}` : ' reina';
            return {
              texto:
                `🌸 ¡Gracias por avisarnos,${saludo}! 💕 Ya tomamos nota para tu cita de *${proxima.servicio}* (${proxima.horaInicio}) con *${proxima.especialista}*.\n\n` +
                `Le paso el mensaje a nuestra encargada por aquí mismo para coordinarte si hace falta 💅✨`,
              pausarBot: true,
            };
          }

          // B3. Intención de reagendar, cambiar horario/fecha o cancelar su cita activa
          const esCambioOCancelacion = [
            'reagendar',
            'reprogramar',
            'cambiar mi cita',
            'cambiar la cita',
            'cambiar de hora',
            'cambiar de dia',
            'mover mi cita',
            'mover la cita',
            'correr mi cita',
            'cancelar mi cita',
            'cancelar la cita',
            'no puedo ir',
            'no puedo asistir',
            'no alcanzo',
            'no voy a poder',
          ].some((k) => inputNormalizado.includes(k));

          if (esCambioOCancelacion) {
            const saludo = nombreClientaSaludo ? ` ${nombreClientaSaludo}` : ' reina';
            return {
              texto:
                `🌸 ¡Hola${saludo}! 💕 Veo tu próxima cita registrada:\n\n` +
                `${this.formatearResumenCitasActivas([proxima])}\n\n` +
                `🔄 *Si deseas cambiar fecha u hora*, puedes reagendarla directamente aquí (tu abono se transfiere automático):\n👉 ${linkReagendar}\n\n` +
                `💬 Si prefieres cancelarla o necesitas ayuda especial con el cambio, escribe *ASESOR* y nuestra encargada te atiende personalmente.`,
            };
          }

          // B4. Consulta sobre los detalles de su cita (hora, día, especialista, confirmación)
          const esConsultaMiCita = [
            'mi cita',
            'mis citas',
            'a que hora',
            'que hora es',
            'que hora tengo',
            'que dia tengo',
            'cuando es mi cita',
            'cuando tengo cita',
            'con quien tengo',
            'recordar mi cita',
            'tengo cita',
            'si quede agendada',
            'quede agendada',
            'quedo agendada',
          ].some((k) => inputNormalizado.includes(k));

          if (esConsultaMiCita) {
            const saludo = nombreClientaSaludo ? ` ${nombreClientaSaludo}` : ' reina';
            const titulo =
              contextoClienta.citasActivas.length > 1
                ? `Aquí tienes tus próximas *${contextoClienta.citasActivas.length} citas* agendadas:`
                : `Aquí tienes los detalles de tu próxima cita:`;
            return {
              texto:
                `🌸 ¡Hola${saludo}! 💕 ${titulo}\n\n` +
                `${this.formatearResumenCitasActivas(contextoClienta.citasActivas)}\n\n` +
                `📍 *Dirección:* Pereira, Cuba (Calle 66 bis #26-57)\n` +
                `💬 Si necesitas hacer algún cambio o tienes alguna duda, cuéntame por aquí o escribe *ASESOR*.`,
            };
          }

          // B5. Saludo simple teniendo cita activa -> saludo personalizado con contexto (SIN mandar link genérico)
          const esSaludoSimpleConCita = [
            'hola',
            'hola!',
            'buenas',
            'buen dia',
            'buenos dias',
            'buenas tardes',
            'buenas noches',
            'ola',
            'hey',
          ].some((s) => inputNormalizado === s || inputNormalizado === `${s}!`);

          if (esSaludoSimpleConCita) {
            const saludo = nombreClientaSaludo ? ` ${nombreClientaSaludo}` : ' reina';
            const estadoCorto =
              proxima.estado === 'confirmada'
                ? 'confirmada'
                : `pendiente de abono ($${proxima.anticipoRequerido.toLocaleString('es-CO')})`;
            return {
              texto:
                `🌸 ¡Hola${saludo}! 💕 Qué gusto saludarte. Veo que tienes tu cita de *${proxima.servicio}* (${estadoCorto}) el *${proxima.fechaLegible}* a las *${proxima.horaInicio}* con *${proxima.especialista}*.\n\n` +
                `¿En qué te podemos colaborar hoy? (dudas sobre tu cita, cambios, servicios o hablar con una encargada) 💅✨`,
            };
          }

          // B6. Cualquier otra pregunta o mensaje libre -> IA con contexto real de sus citas (sin repetir bienvenida ni link)
          const consultaContextual = await AIReceptionistService.responderConsulta(
            texto,
            complejo,
            true,
            true,
            contextoClienta
          );
          if (consultaContextual.esPreguntaOAtencion && consultaContextual.respuestaTexto) {
            return {
              texto: consultaContextual.respuestaTexto,
              pausarBot: Boolean(consultaContextual.esSolicitudHumano),
              esDerivacionAsesor: Boolean(consultaContextual.esSolicitudHumano),
            };
          }
        }

        // C. Solicitud explícita de link / reabrir agenda / problemas para abrir (clientas sin cita activa)
        const palabrasLink = [
          'link',
          'el link',
          'enlace',
          'el enlace',
          'pasame el link',
          'pasar el link',
          'pasa el link',
          'mandame el link',
          'manda el link',
          'enviame el link',
          'envia el link',
          'no me abre',
          'no abre',
          'no puedo entrar',
          'abrir agenda',
          'ver agenda',
          'donde agendo',
          'donde puedo agendar',
          'agenda',
          'la pagina',
          'pagina',
          'web',
          'agendar',
          'agendame',
        ];
        const esSolicitudExplicitaLink =
          input === 'menu' ||
          input === 'inicio' ||
          input === 'cancelar' ||
          palabrasLink.some((k) => inputNormalizado === k || inputNormalizado.includes(k));

        if (esSolicitudExplicitaLink) {
          if (session.linkEnviado) {
            return await this.manejarReenvioLink(telefono, session, complejo, nombrePush);
          } else {
            return await this.manejarInicio(telefono, session, complejo, nombrePush, texto);
          }
        }

        // D. Saludo cuando el link YA fue enviado previamente (No repetir bienvenida ni link)
        const esSaludoSimple = [
          'hola',
          'hola!',
          'buenas',
          'buen dia',
          'buenos dias',
          'buenas tardes',
          'buenas noches',
          'ola',
          'hey',
        ].some((s) => inputNormalizado === s || inputNormalizado.startsWith(s + ' '));

        if (session.linkEnviado && esSaludoSimple) {
          session.paso = 'ATENDIENDO';
          const saludoNombre = nombrePush ? ` ${nombrePush}` : ' reina';
          return {
            texto: `🌸 ¡Hola de nuevo${saludoNombre}! 💕 ¿En qué te podemos consentir o colaborar hoy? Cuéntanos si tienes alguna duda sobre nuestros servicios o si necesitas ayuda con tu cita.`,
          };
        }

        // E. Preguntas en lenguaje natural (servicios, precios, ubicación, horarios, dudas, etc.)
        const tienePreguntaNatural =
          AIReceptionistService.esSolicitudHumano(input) ||
          AIReceptionistService.esPreguntaFrecuente(input);

        if (session.linkEnviado || tienePreguntaNatural) {
          const consulta = await AIReceptionistService.responderConsulta(
            texto,
            complejo,
            true,
            Boolean(session.linkEnviado),
            contextoClienta
          );
          if (consulta.esPreguntaOAtencion && consulta.respuestaTexto) {
            session.linkEnviado = true;
            session.paso = 'ATENDIENDO';
            return {
              texto: consulta.respuestaTexto,
              pausarBot: Boolean(consulta.esSolicitudHumano),
              esDerivacionAsesor: Boolean(consulta.esSolicitudHumano),
            };
          }
        }

        // F. Primer mensaje de bienvenida para Spa (solo para clientas nuevas sin cita activa)
        if (!session.linkEnviado) {
          return await this.manejarInicio(telefono, session, complejo, nombrePush, texto);
        }
      }

      // ==============================================================================
      // FLUJO TRADICIONAL PARA OTROS NEGOCIOS
      // ==============================================================================
      const esSaludoOLinkDirecto = [
        'hola',
        'hola!',
        'buenas',
        'buen dia',
        'buenos dias',
        'buenas tardes',
        'buenas noches',
        'menu',
        'inicio',
        'empezar',
        'comenzar',
        'agendar',
        'agenda',
        'link',
        'enlace',
        'cita',
        'citas',
      ].includes(input);

      const esSoloSaludo =
        esSaludoOLinkDirecto ||
        input.startsWith('hola') ||
        input.startsWith('buenas') ||
        input.includes('cita') ||
        input.includes('agend');

      if (esSoloSaludo || input === 'cancelar' || input === 'menu' || input === 'inicio') {
        session.paso = 'INICIO';
        session.canchaSeleccionada = undefined;
        session.fechaSeleccionada = undefined;
        session.horariosDisponibles = undefined;
        session.reservaId = undefined;

        if (esSpa && !mediaId && !directImageBuffer) {
          return await this.manejarInicio(telefono, session, complejo, nombrePush, texto);
        }
      }

      // Detección inteligente de consultas libres (FAQ) y derivación a asesor humano para otros negocios
      if (!mediaId && (AIReceptionistService.esSolicitudHumano(input) || AIReceptionistService.esPreguntaFrecuente(input))) {
        const consulta = await AIReceptionistService.responderConsulta(texto, complejo);
        if (consulta.esPreguntaOAtencion && consulta.respuestaTexto) {
          return {
            texto: consulta.respuestaTexto,
            pausarBot: Boolean(consulta.esSolicitudHumano),
            esDerivacionAsesor: Boolean(consulta.esSolicitudHumano),
          };
        }
      }

      // 3. COMPRENSIÓN NATURAL DE CONTEXTO GLOBAL (Primer mensaje, segundo mensaje o en cualquier paso)
      const esComandoSistema = input.startsWith('cancha_') ||
        input.startsWith('fecha_') ||
        input.startsWith('hora_') ||
        input.startsWith('hora2_') ||
        input === 'contacto_asesor' ||
        input === 'menu' ||
        input === 'reiniciar' ||
        input === 'cancelar';

      if (!mediaId && !esComandoSistema && !esSoloSaludo) {
        if (!session.canchasDisponibles || session.canchasDisponibles.length === 0) {
          session.canchasDisponibles = await BookingService.getCanchas(complejo.id);
        }

        const respuestaContexto = await this.manejarContextoNatural(
          telefono,
          texto,
          input,
          session,
          complejo,
          nombrePush
        );

        if (respuestaContexto) {
          return respuestaContexto;
        }
      }

      // 4. FLUJO GUIADO DE RESERVAS Y CITAS
      switch (session.paso) {
        case 'INICIO':
          return await this.manejarInicio(telefono, session, complejo, nombrePush, texto);

        case 'ATENDIENDO':
          if (esSpa) {
            return {
              texto: `🌸 ¡Hola reina! 💕 Cuéntanos qué servicio o consulta tienes, o escribe *AGENDA* si deseas abrir el calendario de citas para reservar.`,
            };
          }
          return await this.manejarInicio(telefono, session, complejo, nombrePush, texto);

        case 'SELECCION_CANCHA':
          return await this.manejarSeleccionCancha(input, session);

        case 'SELECCION_FECHA':
          return await this.manejarSeleccionFecha(input, session);

        case 'SELECCION_HORA':
          return await this.manejarSeleccionHora(input, session, telefono, complejo);

        case 'ESPERA_PAGO':
          return await this.manejarEsperaPago(input, session, complejo, mediaId, mediaType, directImageBuffer);

        default:
          session.paso = 'INICIO';
          const esSpaDef = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';
          return {
            texto: esSpaDef
              ? `🌸 ¡Hola reina! Escribe *HOLA* o *MENU* para consultar nuestros servicios y agendar tu cita en *${complejo.nombre}* 💕💅.`
              : `¡Hola! Escribe *HOLA* para comenzar tu reserva en *${complejo.nombre}*.`,
          };
      }
    } catch (globalErr: any) {
      console.error('Error general procesando flujo de WhatsApp:', globalErr);
      return {
        texto: '👋 ¡Hola! Ocurrió una pequeña interrupción en nuestro sistema. Por favor escribe *HOLA* o *MENU* para continuar.',
      };
    } finally {
      if (session) {
        SessionStoreService.guardarConversacion(telefono, {
          paso: session.paso,
          complejoId: session.complejoId,
          reservaId: session.reservaId,
          linkEnviado: session.linkEnviado,
          linkEnviadoAt: session.linkEnviadoAt,
          datosJson:
            session.fechaSeleccionada || session.nombreCliente
              ? {
                  fechaSeleccionada: session.fechaSeleccionada,
                  nombreCliente: session.nombreCliente,
                }
              : null,
          ultimoMensaje: session.ultimoMensaje,
        });
      }
    }
  }

  /**
   * Procesa comprensión de lenguaje natural para reservas y citas en cualquier momento
   */
  private static async manejarContextoNatural(
    telefono: string,
    texto: string,
    input: string,
    session: UserSession,
    complejo: Complejo,
    nombrePush?: string
  ): Promise<BotResponse | null> {
    const canchas = session.canchasDisponibles || (await BookingService.getCanchas(complejo.id));
    session.canchasDisponibles = canchas;

    const ctx = await NLUIntentService.extraerContexto(texto, complejo, canchas);
    if (!ctx.esContextual) {
      return null;
    }

    if (ctx.intencion === 'RESERVA') {
      await BookingService.getOrCreateCliente(telefono, nombrePush);

      // Determinar cancha
      let cancha = ctx.cancha || session.canchaSeleccionada;
      if (!cancha && canchas.length === 1) {
        cancha = canchas[0];
      }

      // Determinar fecha
      let fecha = ctx.fecha || session.fechaSeleccionada;
      if (!fecha && ctx.hora) {
        fecha = NLUIntentService.formatearIso(NLUIntentService.getFechaHoraColombia());
      }

      const hora = ctx.hora;
      const duracionHoras = ctx.duracionHoras || 1;

      // CASO 1: Cancha + Fecha + Hora
      if (cancha && fecha && hora) {
        session.canchaSeleccionada = cancha;
        session.fechaSeleccionada = fecha;

        const horarios = await BookingService.getHorariosDisponibles(cancha.id, fecha);
        session.horariosDisponibles = horarios;

        const horaPrefix = hora.slice(0, 5);
        const slotMatch = horarios.find((h) => h.hora_inicio.startsWith(horaPrefix));

        if (slotMatch && slotMatch.disponible) {
          const idHora = duracionHoras === 2 ? `hora2_${horaPrefix}` : `hora_${horaPrefix}`;
          return await this.manejarSeleccionHora(idHora, session, telefono, complejo);
        } else {
          // El horario solicitado no está disponible
          const nombreEsp = obtenerNombreRealManicurista(cancha);
          const horaSolicitadaFmt = formatearHora12h(horaPrefix);
          const disponibles = horarios.filter((h) => h.disponible);
          if (disponibles.length === 0) {
            session.paso = 'SELECCION_FECHA';
            return {
              texto: `⚠️ *Horario no disponible*\n\n` +
                `El turno de las *${horaSolicitadaFmt}* para *${nombreEsp}* el *${fecha}* ya se encuentra reservado.\n\n` +
                `❌ Lamentablemente no quedan más turnos libres para esta fecha en este espacio.\n` +
                `👉 Por favor escribe otra fecha (ej. *"mañana"*, *"el sábado"*) o escribe *MENU*.`,
            };
          }

          session.paso = 'SELECCION_HORA';
          const filasAlt: InteractiveRow[] = disponibles.slice(0, 6).map((h) => {
            const precioFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(h.precio);
            return {
              id: `hora_${h.hora_inicio.slice(0, 5)}`,
              title: `${formatearHora12h(h.hora_inicio)} a ${formatearHora12h(h.hora_fin)}`.slice(0, 24),
              description: `${precioFmt} • Disponible hoy`.slice(0, 72),
            };
          });

          const textoRespuesta = `⚠️ *Horario ocupado*\n\n` +
            `El turno de las *${horaSolicitadaFmt}* para *${nombreEsp}* el *${fecha}* ya fue reservado por otro usuario.\n\n` +
            `✨ *¡Pero tenemos estos turnos disponibles para ti hoy con ${nombreEsp}!*:\n` +
            `Por favor selecciona tu horario alternativo del menú desplegable a continuación:`;

          return {
            texto: textoRespuesta,
            interactive: {
              type: 'list',
              header: 'Horarios Disponibles',
              body: textoRespuesta,
              footer: 'Elige del menú o escribe ASESOR',
              action: {
                button: 'Ver Horarios',
                sections: [{ title: 'Turnos Disponibles', rows: filasAlt }],
              },
            },
          };
        }
      }

      // CASO 2: Cancha + Fecha (sin hora)
      if (cancha && fecha && !hora) {
        session.canchaSeleccionada = cancha;
        return await this.manejarSeleccionFecha(fecha, session);
      }

      // CASO 3: Fecha + Hora (sin Cancha identificada y hay múltiples canchas)
      if (!cancha && fecha && hora && canchas.length > 1) {
        session.fechaSeleccionada = fecha;
        const canchasLibres: Cancha[] = [];
        for (const c of canchas) {
          try {
            const hDisponibles = await BookingService.getHorariosDisponibles(c.id, fecha);
            const tieneTurno = hDisponibles.some((h) => h.hora_inicio.startsWith(hora.slice(0, 5)) && h.disponible);
            if (tieneTurno) canchasLibres.push(c);
          } catch (e) {}
        }

        if (canchasLibres.length === 1) {
          session.canchaSeleccionada = canchasLibres[0];
          session.horariosDisponibles = await BookingService.getHorariosDisponibles(canchasLibres[0].id, fecha);
          const idHora = duracionHoras === 2 ? `hora2_${hora.slice(0, 5)}` : `hora_${hora.slice(0, 5)}`;
          return await this.manejarSeleccionHora(idHora, session, telefono, complejo);
        }

        if (canchasLibres.length > 1) {
          session.paso = 'SELECCION_CANCHA';
          const horaLibreFmt = formatearHora12h(hora);
          const rows: InteractiveRow[] = canchasLibres.map((c) => ({
            id: `cancha_${c.id}`,
            title: c.nombre.slice(0, 24),
            description: `Libre a las ${horaLibreFmt} • $${c.precio_estandar.toLocaleString('es-CO')}`.slice(0, 72),
          }));

          const textoResp = `📅 Para el *${fecha}* a las *${horaLibreFmt}* tenemos disponibles los siguientes espacios en *${complejo.nombre}*:\n\n` +
            `👉 Selecciona en cuál de ellos deseas tu reserva o cita:`;

          return {
            texto: textoResp,
            interactive: {
              type: 'list',
              header: 'Canchas Disponibles',
              body: textoResp,
              footer: 'Elige del menú o escribe ASESOR',
              action: {
                button: 'Elegir Cancha',
                sections: [{ title: `Libres a las ${hora.slice(0, 5)}`, rows }],
              },
            },
          };
        }
      }

      // CASO 4: Solo Cancha
      if (cancha && !fecha && !hora) {
        return await this.manejarSeleccionCancha(`cancha_${cancha.id}`, session);
      }
    }

    return null;
  }

  private static async manejarInicio(
    telefono: string,
    session: UserSession,
    complejo: Complejo,
    nombrePush?: string,
    textoMensaje?: string
  ): Promise<BotResponse> {
    await BookingService.getOrCreateCliente(telefono, nombrePush);

    // Consultar ÚNICAMENTE las canchas de esta empresa
    const canchas = await BookingService.getCanchas(complejo.id);
    session.canchasDisponibles = canchas;
    session.paso = 'SELECCION_CANCHA';

    if (canchas.length === 0) {
      return {
        texto: `👋 ¡Hola ${nombrePush || ''}! Bienvenido a las reservas 24/7 de *${complejo.nombre}*.\n\n⚠️ Este spa aún no tiene manicuristas activas registradas.`,
      };
    }

    // COMPRENSIÓN DE CONTEXTO INICIAL: Si la clienta escribió directamente lo que busca
    // Ejemplos: "Hola quiero manicura hoy a las 3pm", "Cita con Manicurista 1 mañana a las 11"
    if (textoMensaje && textoMensaje.trim().length > 3) {
      const inputLimpio = textoMensaje.trim().toLowerCase();
      const esSoloSaludo = ['hola', 'buenas', 'buen dia', 'buenos dias', 'buenas tardes', 'menu', 'reiniciar'].includes(inputLimpio);

      if (!esSoloSaludo) {
        const contexto = this.extraerContextoReserva(textoMensaje, canchas);
        if (contexto.cancha) {
          session.canchaSeleccionada = contexto.cancha;
          if (contexto.fecha) {
            session.fechaSeleccionada = contexto.fecha;
            session.paso = 'SELECCION_HORA';
            if (contexto.hora) {
              const horarios = await BookingService.getHorariosDisponibles(contexto.cancha.id, contexto.fecha);
              session.horariosDisponibles = horarios;
              const turnoMatch = horarios.find((h) => h.hora_inicio.startsWith(contexto.hora!) && h.disponible);
              if (turnoMatch) {
                return await this.manejarSeleccionHora(`hora_${turnoMatch.hora_inicio.slice(0, 5)}`, session, telefono, complejo);
              }
            }
            return await this.manejarSeleccionFecha(contexto.fecha, session);
          }
          return await this.manejarSeleccionCancha(`cancha_${contexto.cancha.id}`, session);
        }
      }
    }

    const esSpa = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';

    if (esSpa) {
      session.paso = 'ATENDIENDO';
      session.linkEnviado = true;
      session.linkEnviadoAt = Date.now();
      const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
      const urlAgenda = this.construirUrlAgendaSpa(baseUrl, { telefono, nombre: nombrePush });

      const exigeAnticipo = (Number(complejo.porcentaje_anticipo_minimo) || 0) > 0;
      const montoFijo = getMontoAnticipoFijo(complejo);
      const montoFijoFmt = '$' + montoFijo.toLocaleString('es-CO');
      const textoAnticipo = exigeAnticipo
        ? `💅 Pre-reserva fácil con abono fijo de ${montoFijoFmt} para asegurar tu cupo.`
        : `💅 Sin cobros anticipados (pagas en el spa).`;

      const saludoNombre = nombrePush ? ` ${nombrePush}` : '';
      const textoSpa =
        `🌸✨ *¡HOLA${saludoNombre ? saludoNombre.toUpperCase() : ' REINA'}! BIENVENIDA A JL MÍMATE NAILS* ✨🌸\n\n` +
        `Nos alegra mucho saludarte. Para agendar tu cita, ver nuestros servicios y elegir tu manicurista preferida, abre nuestra agenda en el siguiente enlace:\n\n` +
        `📅 *ABRIR AGENDA:*\n👉 ${urlAgenda}\n\n` +
        `📍 Pereira, Cuba (Calle 66 bis #26-57)\n` +
        `${textoAnticipo}\n\n` +
        `¡Te esperamos con amor para consentirte! 💕`;

      return {
        texto: textoSpa,
        urlRedirect: urlAgenda,
        interactive: {
          type: 'cta_url',
          header: '🌸 JL Mímate Nails Spa',
          body: textoSpa,
          footer: 'JL Mímate Nails',
          action: {
            name: 'cta_url',
            parameters: {
              display_text: 'Abrir Agenda',
              url: urlAgenda,
            },
          },
        },
      };
    }

    const rows: InteractiveRow[] = canchas.slice(0, 9).map((c) => ({
      id: `cancha_${c.id}`,
      title: c.nombre.slice(0, 24),
      description: `${c.deporte.toUpperCase().replace('_', ' ')} • $${c.precio_estandar.toLocaleString('es-CO')}`.slice(0, 72),
    }));

    // Opción para hablar directamente con un encargado o asesor
    rows.push({
      id: 'contacto_asesor',
      title: '💬 Hablar con Asesor',
      description: 'Atención personalizada con encargado',
    });

    const textoRespuesta = `👋 ¡Hola ${nombrePush || ''}! Bienvenido a las reservas 24/7 de *${complejo.nombre}*.\n\n` +
      `• Abre el menú desplegable a continuación para seleccionar tu cancha o servicio ⚽🎾.\n` +
      `• O puedes escribir *ASESOR* en cualquier momento para hablar con un encargado.`;

    return {
      texto: textoRespuesta,
      interactive: {
        type: 'list',
        header: complejo.nombre.slice(0, 60),
        body: textoRespuesta,
        footer: 'Elige del menú o escribe ASESOR',
        action: {
          button: 'Elegir Opción',
          sections: [
            {
              title: 'Canchas y Opciones',
              rows,
            },
          ],
        },
      },
    };
  }

  /**
   * Reenvía el enlace de agendamiento cuando la clienta lo pide explícitamente (link, agenda, no me abre, etc.)
   */
  private static async manejarReenvioLink(
    telefono: string,
    session: UserSession,
    complejo: Complejo,
    nombrePush?: string
  ): Promise<BotResponse> {
    session.paso = 'ATENDIENDO';
    session.linkEnviado = true;
    session.linkEnviadoAt = Date.now();
    const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
    const urlAgenda = this.construirUrlAgendaSpa(baseUrl, { telefono, nombre: nombrePush });

    const saludoNombre = nombrePush ? ` ${nombrePush}` : '';
    const textoReenvio =
      `🌸 ¡Claro que sí${saludoNombre ? saludoNombre : ', reina'}! Aquí tienes nuevamente el enlace directo para agendar tu cita y elegir tu manicurista preferida:\n\n` +
      `📅 *ABRIR AGENDA:*\n👉 ${urlAgenda}\n\n` +
      `📍 Pereira, Cuba (Calle 66 bis #26-57)\n` +
      `¡Te esperamos con amor para consentirte! 💕💅`;

    return {
      texto: textoReenvio,
      urlRedirect: urlAgenda,
      interactive: {
        type: 'cta_url',
        header: '🌸 JL Mímate Nails Spa',
        body: textoReenvio,
        footer: 'JL Mímate Nails',
        action: {
          name: 'cta_url',
          parameters: {
            display_text: 'Abrir Agenda',
            url: urlAgenda,
          },
        },
      },
    };
  }

  private static async manejarSeleccionCancha(input: string, session: UserSession): Promise<BotResponse> {
    if (!session.canchasDisponibles || session.canchasDisponibles.length === 0) {
      session.paso = 'INICIO';
      return { texto: '⚠️ Sesión expirada. Por favor escribe *HOLA* para iniciar tu reserva.' };
    }

    let canchaEncontrada: Cancha | undefined;

    if (input.startsWith('cancha_')) {
      const id = input.replace('cancha_', '');
      canchaEncontrada = session.canchasDisponibles.find((c) => c.id === id);
    } else {
      const idx = parseInt(input, 10) - 1;
      if (!isNaN(idx) && session.canchasDisponibles[idx]) {
        canchaEncontrada = session.canchasDisponibles[idx];
      } else {
        canchaEncontrada = session.canchasDisponibles.find(
          (c) => c.nombre.toLowerCase().includes(input) || input.includes(c.nombre.toLowerCase())
        );
      }
    }

    if (!canchaEncontrada) {
      return {
        texto: '⚠️ Por favor selecciona una opción válida del menú desplegable de manicuristas.',
      };
    }

    session.canchaSeleccionada = canchaEncontrada;
    session.paso = 'SELECCION_FECHA';

    const hoy = this.getFechaHoraColombia();
    const nombresDias = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const nombresMeses = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

    const filasProximosDias: InteractiveRow[] = [];

    // Generar opciones para los próximos 6 días
    for (let i = 0; i < 6; i++) {
      const d = new Date(hoy);
      d.setDate(hoy.getDate() + i);
      const fechaIso = this.formatearIso(d);

      const nombreDia = nombresDias[d.getDay()];
      const nombreMes = nombresMeses[d.getMonth()];
      const diaStr = String(d.getDate()).padStart(2, '0');

      let etiqueta = `${nombreDia} ${diaStr} ${nombreMes}`;
      if (i === 0) etiqueta = `Hoy (${nombreDia})`;
      else if (i === 1) etiqueta = `Mañana (${nombreDia})`;

      filasProximosDias.push({
        id: `fecha_${fechaIso}`,
        title: etiqueta.slice(0, 24),
        description: `Reservar para el ${fechaIso}`,
      });
    }

    const filasPersonalizadas: InteractiveRow[] = [
      {
        id: 'fecha_personalizada',
        title: '✏️ Otra fecha',
        description: 'Escribe cualquier fecha del año',
      },
      {
        id: 'contacto_asesor',
        title: '💬 Hablar con Asesor',
        description: 'Atención con un encargado del local',
      },
    ];

    const sections: InteractiveSection[] = [
      { title: 'Fechas Próximas'.slice(0, 24), rows: filasProximosDias },
      { title: 'Otras Opciones'.slice(0, 24), rows: filasPersonalizadas },
    ];

    const texto = `💅 Especialista: *${session.canchaSeleccionada.nombre}*\n\n` +
      `¿Para qué fecha deseas tu cita?\n` +
      `• Despliega el menú tocando *[Elegir Fecha]*.\n` +
      `• O puedes **escribir directamente la fecha que quieras** (ej: *"18 de octubre"*, *"el viernes"*).\n` +
      `• O escribe *ASESOR* en cualquier momento para hablar con una encargada.`;

    return {
      texto,
      interactive: {
        type: 'list',
        header: 'Selección de Fecha',
        body: texto,
        footer: 'Elige del menú o escribe ASESOR',
        action: {
          button: 'Elegir Fecha',
          sections,
        },
      },
    };
  }

  /**
   * Obtiene la fecha y hora actual en la zona horaria de Colombia (America/Bogota, UTC-5)
   */
  public static getFechaHoraColombia(): Date {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hour12: false,
    }).formatToParts(new Date());

    const get = (type: string) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10);
    return new Date(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  }

  /**
   * Obtiene la fecha de hoy en Colombia en formato YYYY-MM-DD
   */
  public static getHoyColombiaStr(): string {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());

    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return `${y}-${m}-${d}`;
  }

  /**
   * Formatea un Date a YYYY-MM-DD
   */
  public static formatearIso(d: Date): string {
    const anio = d.getFullYear();
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const dia = String(d.getDate()).padStart(2, '0');
    return `${anio}-${mes}-${dia}`;
  }

  private static interpretarFecha(input: string): string | null {
    if (!input) return null;
    const limpio = input.toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const hoy = this.getFechaHoraColombia();

    // 1. Detección directa de fecha ISO YYYY-MM-DD en cualquier parte de la cadena (ej. fecha_2026-10-06, 2026-10-06)
    const isoMatch = limpio.match(/(20\d{2}-\d{2}-\d{2})/);
    if (isoMatch) return isoMatch[1];

    // 2. Comandos y palabras clave para hoy / mañana / pasado mañana
    if (limpio.includes('pasado manana') || limpio === '3') {
      const p = new Date(hoy);
      p.setDate(hoy.getDate() + 2);
      return this.formatearIso(p);
    }
    if (limpio.includes('hoy') || limpio === '1') {
      return this.formatearIso(hoy);
    }
    if (limpio.includes('manana') || limpio === '2') {
      const m = new Date(hoy);
      m.setDate(hoy.getDate() + 1);
      return this.formatearIso(m);
    }

    // 3. Formato texto natural: "mar 06 oct", "18 de octubre", "el 25 de noviembre de 2026", "6 oct"
    const meses: Record<string, number> = {
      enero: 0, ene: 0,
      febrero: 1, feb: 1,
      marzo: 2, mar: 2,
      abril: 3, abr: 3,
      mayo: 4, may: 4,
      junio: 5, jun: 5,
      julio: 6, jul: 6,
      agosto: 7, ago: 7,
      septiembre: 8, sep: 8, sept: 8,
      octubre: 9, oct: 9,
      noviembre: 10, nov: 10,
      diciembre: 11, dic: 11,
    };

    const regexTextoMes = /(?:(?:dom|lun|mar|mie|jue|vie|sab|domingo|lunes|martes|miercoles|jueves|viernes|sabado)\s+)?(\d{1,2})\s+(?:de\s+)?([a-z]+)(?:\s+(?:de\s+)?(\d{4}))?/;
    const matchTextoMes = limpio.match(regexTextoMes);
    if (matchTextoMes) {
      const dia = parseInt(matchTextoMes[1], 10);
      const nombreMes = matchTextoMes[2];
      if (meses[nombreMes] !== undefined) {
        const mes = meses[nombreMes];
        const anio = matchTextoMes[3] ? parseInt(matchTextoMes[3], 10) : hoy.getFullYear();
        const d = new Date(anio, mes, dia);
        if (!matchTextoMes[3] && d < hoy && (hoy.getTime() - d.getTime()) > 86400000) {
          d.setFullYear(anio + 1);
        }
        return this.formatearIso(d);
      }
    }

    // 4. Formato DD/MM o DD-MM o DD/MM/AAAA (ej. 15/10 o 15-10-2026)
    const regexBarra = /(?:^|\s|[^\d\-])(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?(?:\s|[^\d\-]|$)/;
    const matchBarra = limpio.match(regexBarra);
    if (matchBarra) {
      const dia = parseInt(matchBarra[1], 10);
      const mes = parseInt(matchBarra[2], 10) - 1;
      const anio = matchBarra[3] ? parseInt(matchBarra[3], 10) : hoy.getFullYear();
      const d = new Date(anio, mes, dia);
      if (!matchBarra[3] && d < hoy && (hoy.getTime() - d.getTime()) > 86400000) {
        d.setFullYear(anio + 1);
      }
      return this.formatearIso(d);
    }

    // 5. Días de la semana relativos: "lunes", "el próximo viernes", "el otro sábado"
    const diasSemana: Record<string, number> = {
      domingo: 0, dom: 0,
      lunes: 1, lun: 1,
      martes: 2, mar: 2,
      miercoles: 3, mie: 3,
      jueves: 4, jue: 4,
      viernes: 5, vie: 5,
      sabado: 6, sab: 6,
    };

    for (const [nombreDia, targetDay] of Object.entries(diasSemana)) {
      const regWord = new RegExp(`\\b${nombreDia}\\b`, 'i');
      if (regWord.test(limpio)) {
        const esProximaSemana = limpio.includes('proxim') || limpio.includes('otra') || limpio.includes('siguiente');
        const diaActual = hoy.getDay();
        let diff = targetDay - diaActual;

        if (diff <= 0) {
          diff += 7; // Próximo día
        }
        if (esProximaSemana && diff < 7) {
          diff += 7; // Próxima semana
        }

        const fechaCalculada = new Date(hoy);
        fechaCalculada.setDate(hoy.getDate() + diff);
        return this.formatearIso(fechaCalculada);
      }
    }

    return null;
  }

  private static async manejarSeleccionFecha(input: string, session: UserSession): Promise<BotResponse> {
    const inputLimpio = input.toLowerCase().trim();

    // Si el usuario tocó "✏️ Escribir otra fecha" en el menú desplegable
    if (inputLimpio === 'fecha_personalizada' || inputLimpio.includes('otra fecha') || inputLimpio === 'otra') {
      return {
        texto: `📅 *Escribe la fecha que deseas para tu cita:*\n\nPuedes escribirla con total libertad como prefieras:\n` +
          `• Por nombre del mes: *"18 de octubre"*, *"5 de noviembre"*\n` +
          `• Por números: *"18/10"*, *"25/11/2026"*\n` +
          `• Por día relativo: *"el próximo viernes"*, *"el otro sábado"*\n\n` +
          `✍️ Escribe tu fecha aquí abajo:`,
      };
    }

    const fecha = this.interpretarFecha(input);

    if (!fecha) {
      return {
        texto: '⚠️ No entendí la fecha. Puedes seleccionar una fecha sugerida en el menú tocando *Elegir Fecha*, o escribir libremente la fecha que quieras (ej. *"18 de octubre"*, *"el próximo viernes"* o *"15/10"*).',
      };
    }

    // Validar que no sea una fecha en el pasado usando la fecha de Colombia (UTC-5)
    const hoyStr = this.getHoyColombiaStr();
    if (fecha < hoyStr) {
      return {
        texto: `⚠️ La fecha que ingresaste (*${fecha}*) ya pasó. Por favor escribe una fecha futura (ejemplo: *"18 de octubre"* o *"el próximo sábado"*).`,
      };
    }

    session.fechaSeleccionada = fecha;
    session.paso = 'SELECCION_HORA';

    const horarios: HorarioDisponible[] = await BookingService.getHorariosDisponibles(session.canchaSeleccionada!.id, fecha);
    const disponibles = horarios.filter((h: HorarioDisponible) => h.disponible);
    session.horariosDisponibles = disponibles;

    if (disponibles.length === 0) {
      session.paso = 'SELECCION_FECHA';
      return {
        texto: `❌ No hay horarios disponibles para el *${fecha}* en *${session.canchaSeleccionada!.nombre}*.\nPor favor selecciona otra fecha desde el menú desplegable.`,
      };
    }

    // WhatsApp permite un máximo de 10 filas por mensaje interactivo de tipo lista
    const filas1Hora: InteractiveRow[] = [];
    const filas2Horas: InteractiveRow[] = [];

    // Opciones de 1 hora (hasta 5 opciones)
    for (const h of disponibles.slice(0, 5)) {
      const precioFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(h.precio);
      filas1Hora.push({
        id: `hora_${h.hora_inicio.slice(0, 5)}`,
        title: `${formatearHora12h(h.hora_inicio)}-${formatearHora12h(h.hora_fin)} (1h)`.slice(0, 24),
        description: `${precioFmt} • 60 min`.slice(0, 72),
      });
    }

    // Opciones de 2 horas seguidas (hasta 4 opciones si hay horas consecutivas libres)
    for (let i = 0; i < disponibles.length - 1; i++) {
      const h1 = disponibles[i];
      const h2 = disponibles[i + 1];
      if (h1 && h2 && h1.hora_fin === h2.hora_inicio && filas2Horas.length < 4) {
        const precioTotal2h = h1.precio + h2.precio;
        const precioTotalFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(precioTotal2h);
        filas2Horas.push({
          id: `hora2_${h1.hora_inicio.slice(0, 5)}`,
          title: `${formatearHora12h(h1.hora_inicio)}-${formatearHora12h(h2.hora_fin)} (2h)`.slice(0, 24),
          description: `${precioTotalFmt} • 120 min seguidos`.slice(0, 72),
        });
      }
    }

    const sections: InteractiveSection[] = [];
    if (filas1Hora.length > 0) {
      sections.push({ title: 'Turnos de 1 Hora', rows: filas1Hora });
    }
    if (filas2Horas.length > 0) {
      sections.push({ title: 'Turnos de 2 Horas', rows: filas2Horas });
    }

    const texto = `📅 *${session.canchaSeleccionada!.nombre}* el *${fecha}*\n\n` +
      `¡Hay turnos disponibles de 1 y 2 horas! Despliega el menú a continuación para seleccionar el horario:\n` +
      `• _(Si necesitas un horario especial o ayuda, escribe *ASESOR* para hablar con un encargado)_`;

    return {
      texto,
      interactive: {
        type: 'list',
        header: 'Horarios Disponibles',
        body: texto,
        footer: 'Elige del menú o escribe ASESOR',
        action: {
          button: 'Elegir Horario',
          sections,
        },
      },
    };
  }

  private static async manejarSeleccionHora(
    input: string,
    session: UserSession,
    telefono: string,
    complejo: Complejo
  ): Promise<BotResponse> {
    if (!session.horariosDisponibles || session.horariosDisponibles.length === 0) {
      session.paso = 'SELECCION_FECHA';
      return { texto: '⚠️ Horarios no cargados. Por favor selecciona nuevamente la fecha.' };
    }

    const esBloque2h = input.startsWith('hora2_') || input.includes('2 horas') || input.includes('2h');
    let duracionHoras = esBloque2h ? 2 : 1;
    let horario: HorarioDisponible | undefined;
    let horaIniNorm = '';
    let horaFinNorm = '';
    let precioTotal = 0;

    if (esBloque2h) {
      const horaLimpia = input.replace('hora2_', '').replace('hora_', '').slice(0, 5);
      const h1Idx = session.horariosDisponibles.findIndex((h) => h.hora_inicio.startsWith(horaLimpia));
      const h1 = session.horariosDisponibles[h1Idx];
      const h2 = session.horariosDisponibles[h1Idx + 1];

      if (h1 && h2 && h1.hora_fin === h2.hora_inicio) {
        horario = h1;
        horaIniNorm = h1.hora_inicio.slice(0, 5);
        horaFinNorm = h2.hora_fin.slice(0, 5);
        precioTotal = h1.precio + h2.precio;
      } else if (h1) {
        duracionHoras = 1;
        horario = h1;
        horaIniNorm = h1.hora_inicio.slice(0, 5);
        horaFinNorm = h1.hora_fin.slice(0, 5);
        precioTotal = h1.precio;
      }
    } else {
      if (input.startsWith('hora_')) {
        const horaLimpia = input.replace('hora_', '').slice(0, 5);
        horario = session.horariosDisponibles.find((h) => h.hora_inicio.startsWith(horaLimpia));
      } else {
        const idx = parseInt(input, 10) - 1;
        if (!isNaN(idx) && session.horariosDisponibles[idx]) {
          horario = session.horariosDisponibles[idx];
        } else {
          horario = session.horariosDisponibles.find((h) => input.includes(h.hora_inicio.slice(0, 5)));
        }
      }
      if (horario) {
        horaIniNorm = horario.hora_inicio.slice(0, 5);
        horaFinNorm = horario.hora_fin.slice(0, 5);
        precioTotal = horario.precio;
      }
    }

    if (!horario || !horaIniNorm || !horaFinNorm) {
      return {
        texto: '⚠️ Opción de horario inválida. Despliega el menú y selecciona uno de los turnos disponibles.',
      };
    }

    session.horarioSeleccionado = horario;

    const cliente = await BookingService.getOrCreateCliente(telefono);
    if (!cliente) {
      return {
        texto: '⚠️ No fue posible identificar un número telefónico válido para completar esta reserva.',
      };
    }

    const formatearTimestampIso = (fecha: string, hora: string): string => {
      const match = hora.match(/^(\d{1,2}):(\d{2})/);
      const hh = match ? match[1].padStart(2, '0') : '00';
      const mm = match ? match[2].padStart(2, '0') : '00';
      return `${fecha}T${hh}:${mm}:00Z`;
    };

    const fechaInicioIso = formatearTimestampIso(session.fechaSeleccionada!, horaIniNorm);
    const fechaFinIso = formatearTimestampIso(session.fechaSeleccionada!, horaFinNorm);

    try {
      // Re-verificar en tiempo real que el horario siga verdaderamente libre y no haya sido tomado
      const horariosActuales = await BookingService.getHorariosDisponibles(session.canchaSeleccionada!.id, session.fechaSeleccionada!);
      const turnoLibre = horariosActuales.find((h) => h.hora_inicio.startsWith(horaIniNorm) && h.disponible);
      if (!turnoLibre) {
        return {
          texto: '⚠️ *Horario no disponible*\n\nEste turno acaba de ser apartado por otro usuario o se encuentra bloqueado. Por favor despliega el menú para seleccionar un horario libre.',
        };
      }

      const exigeAnticipo = requiereAnticipoParaFecha(complejo, session.fechaSeleccionada);
      const montoFijo = getMontoAnticipoFijo(complejo);
      const anticipoCalculado = exigeAnticipo ? Math.min(precioTotal, montoFijo) : 0;

      const reserva = await BookingService.crearPreReserva({
        canchaId: session.canchaSeleccionada!.id,
        clienteId: cliente.id,
        fechaInicio: fechaInicioIso,
        fechaFin: fechaFinIso,
        valorTotal: precioTotal,
        montoAnticipo: anticipoCalculado,
        exigeAnticipo: exigeAnticipo,
      });

      const totalFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(precioTotal);
      const horaIniFmt = formatearHora12h(horaIniNorm);
      const horaFinFmt = formatearHora12h(horaFinNorm);

      // CASO A: EL ESCENARIO NO EXIGE ABONO / ANTICIPO (CONFIRMACIÓN INMEDIATA)
      if (!exigeAnticipo) {
        session.reservaId = reserva.id;
        session.paso = 'INICIO';

        const esSpa = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';
        const nombreEspecialistaConfirm = obtenerNombreRealManicurista(session.canchaSeleccionada);

        if (esSpa) {
          return {
            texto: `🌸✨ *¡CITA 100% CONFIRMADA EN JL MÍMATE NAILS!* ✨🌸\n\n` +
              `🏢 Spa: *${complejo.nombre}*\n` +
              `💅 Especialista: *${nombreEspecialistaConfirm}*\n` +
              `📅 Fecha: *${session.fechaSeleccionada}*\n` +
              `⏰ Horario: *${horaIniFmt} a ${horaFinFmt}*\n` +
              `💰 Valor: *${totalFmt}*\n\n` +
              `📍 Te esperamos con todo el amor en nuestro spa (Pereira, Cuba - Calle 66 bis #26-57).\n` +
              `🗺️ Cómo llegar: https://maps.app.goo.gl/KdSvqi1b2iAe5xgg8\n` +
              `✨ El pago lo realizas directamente en el spa al recibir tu atención (sin cobro anticipado).\n\n` +
              `🔔 Te enviaremos un recordatorio 1 día antes con opciones interactivas para gestionar tu cita. ¡Nos vemos para consentirte reina! 💕💅`,
          };
        }

        return {
          texto: `🌸✨ *¡CITA 100% CONFIRMADA EN JL MÍMATE NAILS!* ✨🌸\n\n` +
            `🏢 Spa: *${complejo.nombre}*\n` +
            `💅 Especialista: *${nombreEspecialistaConfirm}*\n` +
            `📅 Fecha: *${session.fechaSeleccionada}*\n` +
            `⏰ Horario: *${horaIniFmt} a ${horaFinFmt}*\n` +
            `💰 Valor: *${totalFmt}*\n\n` +
            `📍 Te esperamos con todo el amor en nuestro spa (Pereira, Cuba - Calle 66 bis #26-57).\n` +
            `🗺️ Cómo llegar: https://maps.app.goo.gl/KdSvqi1b2iAe5xgg8\n` +
            `✨ El pago lo realizas directamente en el spa al recibir tu atención (sin cobro anticipado).\n\n` +
            `🔔 Te enviaremos un recordatorio 1 día antes con opciones para gestionar tu cita. ¡Nos vemos para consentirte reina! 💕💅`,
        };
      }

      // CASO B: EL ESCENARIO EXIGE ABONO (BLOQUEO TEMPORAL DE 15 MIN Y ESPERA DE COMPROBANTE)
      session.reservaId = reserva.id;
      session.paso = 'ESPERA_PAGO';

      const anticipoFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(reserva.valor_anticipo_requerido);
      const cuentasMsg = formatearCuentasRecaudoMensaje(complejo);

      return {
        texto: `🔒 *¡Cita apartada temporalmente por 15 minutos!*\n\n` +
          `🏢 Spa: *${complejo.nombre}*\n` +
          `💅 Especialista: *${obtenerNombreRealManicurista(session.canchaSeleccionada)}*\n` +
          `📅 Fecha: *${session.fechaSeleccionada}*\n` +
          `⏰ Horario: *${horaIniFmt} a ${horaFinFmt}*\n` +
          `💰 Total: *${totalFmt}*\n` +
          (Number(reserva.valor_anticipo_requerido) >= precioTotal
            ? `💵 Valor a transferir (100% del servicio): *${anticipoFmt}*\n` +
              `🏠 Saldo restante en el spa: *$0* (¡Servicio cubierto!)\n\n`
            : `💵 Anticipo requerido: *${anticipoFmt}*\n\n`) +
          `📲 *Cuentas Oficiales de Recaudo:*\n` +
          `${cuentasMsg}\n\n` +
          `📸 *¿Cómo confirmar?*\n` +
          `Realiza la transferencia y *envía aquí la foto o captura del comprobante*.\n` +
          `🤖 Nuestro sistema con Inteligencia Artificial lo auditará al instante para confirmar tu cita, o será validado por la administración.\n\n` +
          `💬 _¿Tienes alguna duda con el pago o tu cita? Escribe *ASESOR* en cualquier momento para hablar con un encargado._`,
      };
    } catch (err: any) {
      console.error('Error al apartar turno en reserva:', err);
      return {
        texto: this.formatearErrorAmigable(err),
      };
    }
  }

  private static formatearErrorAmigable(err: any): string {
    const raw = (err?.message || '').toLowerCase();

    // 1. Conflicto de turno ya reservado por otro usuario
    if (
      raw.includes('apartado por otra') ||
      raw.includes('conflict') ||
      raw.includes('23p01') ||
      raw.includes('solapad') ||
      raw.includes('no_doble_reserva')
    ) {
      return (
        '⚠️ *¡Horario no disponible!*\n\n' +
        'Este turno acaba de ser apartado por otra persona hace un momento.\n' +
        'Por favor selecciona otro horario disponible o escribe *MENU* para volver a empezar.'
      );
    }

    // 2. Mantenimiento o especialista bloqueada
    if (raw.includes('bloquead') || raw.includes('mantenimiento') || raw.includes('inactiva')) {
      return (
        '⚠️ *Horario no disponible*\n\n' +
        'Esta especialista se encuentra temporalmente fuera de servicio en ese rango horario.\n' +
        'Por favor selecciona otro horario o escribe *MENU*.'
      );
    }

    // 3. Fallo genérico / base de datos / sintaxis
    return (
      '⚠️ *No pudimos apartar el turno en este momento*\n\n' +
      'Por favor intenta seleccionar otro horario o escribe *MENU* para volver al inicio.'
    );
  }

  private static async manejarEsperaPago(
    input: string,
    session: UserSession,
    complejo: Complejo,
    mediaId?: string,
    mediaType?: string,
    directImageBuffer?: Buffer
  ): Promise<BotResponse> {
    if (!session.reservaId) {
      session.paso = 'INICIO';
      return { texto: 'No hay ninguna reserva en proceso. Escribe *HOLA* para iniciar una nueva.' };
    }

    const exigeAnticipo = (Number(complejo.porcentaje_anticipo_minimo) || 0) > 0;
    const montoFijo = getMontoAnticipoFijo(complejo);
    const anticipoRequerido = session.horarioSeleccionado?.precio
      ? Math.min(session.horarioSeleccionado.precio, montoFijo)
      : montoFijo;

    // ==============================================================================
    // CASO 1: EL CLIENTE ENVIÓ UNA IMAGEN (COMPROBANTE MULTIMEDIA -> OPCIÓN B CON IA)
    // ==============================================================================
    if (directImageBuffer) {
      const mediaDescargado = { buffer: directImageBuffer, mimeType: mediaType || 'image/jpeg' };

      if (mediaDescargado) {
        const llave = getLlaveNumero(complejo);
        const titularLimpio = getTitularLimpio(complejo.titular_cuenta);
        const cuentasOficiales = [complejo.nequi_numero, complejo.daviplata_numero, llave].filter(Boolean) as string[];
        const analisis = await ReceiptVerificationService.analizarComprobante(
          mediaDescargado.buffer,
          mediaDescargado.mimeType,
          anticipoRequerido,
          cuentasOficiales,
          titularLimpio
        );

        // -1. FALLO TÉCNICO DEL SERVICIO IA (timeout / red): NUNCA rechazar a la clienta; proteger cupo y derivar a revisión manual
        if (analisis.error_servicio_ia) {
          const { data: resActual } = await supabase
            .from('reservas')
            .select('notas')
            .eq('id', session.reservaId)
            .maybeSingle();

          await supabase
            .from('reservas')
            .update({
              expiracion_reserva: null,
              notas: anexarNotaReserva(
                resActual?.notas,
                `[COMPROBANTE_RECIBIDO] [REVISION_MANUAL_IA_NO_DISPONIBLE] ${analisis.explicacion}`
              ),
            })
            .eq('id', session.reservaId);

          await supabase
            .from('pagos_anticipos')
            .insert({
              reserva_id: session.reservaId,
              metodo: 'nequi',
              monto: anticipoRequerido,
              referencia_transaccion: `WA_MANUAL_${Date.now()}`,
              estado: 'pendiente',
              comprobante_url: mediaId,
              revisado_por: 'PENDIENTE_ADMIN',
              notas_admin: analisis.explicacion,
            });

          notificarCambioReservas('UPDATE', { id: session.reservaId });

          return {
            texto:
              `📸 *¡Recibimos tu comprobante de pago!* 💕\n\n` +
              `⏳ En este momento la validación automática está tardando más de lo habitual, pero *tu turno ya quedó apartado y protegido* (sin expiración).\n\n` +
              `👩‍💼 Una encargada del spa verificará el abono y te confirmará por este chat en breves minutos. ¡No vuelvas a transferir! ✨`,
          };
        }

        // 0. VERIFICAR QUE SEA UN COMPROBANTE BANCARIO (NO UNA FOTO CUALQUIERA)
        if (analisis.es_comprobante_bancario === false) {
          return {
            texto: `⚠️ *Comprobante no válido* 📄❌\n\nNo detectamos que la imagen enviada corresponda a un comprobante de transferencia bancaria válido.`,
          };
        }

        // 1. FILTRO 1: CUENTA DE DESTINO
        if (analisis.cuenta_coincide === false) {
          return {
            texto: `⚠️ *Cuenta no válida* 🏦❌\n\nEste comprobante fue enviado a una cuenta diferente a las autorizadas por *${complejo.nombre}*.`,
          };
        }

        // 2. FILTRO 2: FECHA ACTUAL
        if (analisis.fecha_coincide === false) {
          return {
            texto: `⚠️ *Fecha no válida* 📅❌\n\nEste comprobante es de otra fecha. La transferencia debe corresponder al día de hoy.`,
          };
        }

        // 3. FILTRO 3: MONTO SOLICITADO
        if (analisis.monto_coincide === false) {
          return {
            texto: `⚠️ *Monto no válido* 💰❌\n\nEl monto de este comprobante no cubre el abono solicitado para confirmar la cita.`,
          };
        }

        // 4. ES COMPROBANTE BANCARIO PERO SE VE DUDOSO POR SU FORMA O FORMATO
        // Solo aquí queda pendiente de aprobación manual por la administración
        if (analisis.es_sospechoso_fraude || analisis.confianza === 'BAJA') {
          const motivos = analisis.indicios_fraude.join(', ') || 'Inconsistencia tipográfica o formato dudoso';
          const { data: resActual } = await supabase
            .from('reservas')
            .select('notas')
            .eq('id', session.reservaId)
            .maybeSingle();

          const { error: errUpdDudoso } = await supabase
            .from('reservas')
            .update({
              expiracion_reserva: null,
              notas: anexarNotaReserva(
                resActual?.notas,
                `[COMPROBANTE_RECIBIDO] ⚠️ [COMPROBANTE_DUDOSO_REVISION_MANUAL] ${motivos} - ${analisis.explicacion}`
              ),
            })
            .eq('id', session.reservaId);

          if (errUpdDudoso) {
            console.error('[ESPERA_PAGO] Error actualizando reserva dudosa:', errUpdDudoso.message);
          }

          const { error: errPagoDudoso } = await supabase
            .from('pagos_anticipos')
            .insert({
              reserva_id: session.reservaId,
              metodo: 'nequi',
              monto: analisis.monto_detectado || anticipoRequerido,
              referencia_transaccion: analisis.referencia_detectada || `WA_DUDOSO_${Date.now()}`,
              estado: 'pendiente',
              comprobante_url: mediaId,
              revisado_por: 'PENDIENTE_ADMIN',
              notas_admin: `Comprobante dudoso en forma: ${motivos} - ${analisis.explicacion}`,
            });

          if (errPagoDudoso) {
            console.error('[ESPERA_PAGO] Error insertando pago dudoso:', errPagoDudoso.message);
          }

          return {
            texto: `📸 *¡Comprobante recibido en revisión especial!* ⏳\n\n` +
              `Detectamos que el comprobante enviado presenta un aspecto visual o formato que requiere validación por parte del equipo del spa (${motivos}).\n\n` +
              `🔒 Tu turno sigue apartado y protegido (expiración pausada) mientras *la administración de ${complejo.nombre} revisa el abono en la cuenta bancaria.* Te notificaremos en breves minutos 💕💅.`,
          };
        }

        // 5. COMPROBANTE AUTÉNTICO Y VÁLIDO (CONFIRMACIÓN 100% AUTOMÁTICA - 3 FILTROS SUPERADOS)
        const refFinal = analisis.referencia_detectada || `IA_WA_${Date.now()}`;
        if (analisis.referencia_detectada) {
          const yaUsada = await ReceiptVerificationService.esReferenciaDuplicada(analisis.referencia_detectada);
          if (yaUsada) {
            return {
              texto: `⚠️ *Comprobante ya utilizado* 📄❌\n\nEste comprobante ya fue registrado en otra reserva previa. Por favor envía un comprobante válido.`,
            };
          }
        }

        // Confirmar automáticamente el abono y la reserva (preservando notas y validando resultado en BD)
        const { data: resNotas } = await supabase
          .from('reservas')
          .select('notas')
          .eq('id', session.reservaId)
          .maybeSingle();

        try {
          await BookingService.registrarPagoAnticipo({
            reservaId: session.reservaId,
            metodo: 'nequi',
            monto: analisis.monto_detectado || anticipoRequerido,
            referencia: refFinal,
            estado: 'aprobado',
            revisadoPor: 'IA_GEMINI',
            notasAdmin: `Auditado y aprobado automáticamente por IA (3 filtros superados): ${analisis.explicacion}`,
            notasReservaFinal: anexarNotaReserva(
              resNotas?.notas,
              `[COMPROBANTE_RECIBIDO] [COMPROBANTE_VALIDO_IA] [CONFIRMADA_AUTOMATICA_IA] Ref: ${refFinal}`
            ),
          });
        } catch (errConf: any) {
          console.error('[ESPERA_PAGO] Error confirmando reserva en BD:', errConf?.message || errConf);
          return {
            texto:
              `📸 *Recibimos tu comprobante válido*, pero en este momento no pudimos actualizar automáticamente el estado de tu turno en la agenda.\n\n` +
              `👩‍💼 Una encargada del spa lo verificará y confirmará manualmente en breves minutos. ¡No vuelvas a transferir! 💕`,
            pausarBot: true,
            esDerivacionAsesor: true,
          };
        }

        session.reservaId = undefined;
        session.paso = 'INICIO';

        const montoFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(analisis.monto_detectado || anticipoRequerido);

        return {
          texto: `🤖⚡ *¡PAGO AUDITADO Y APROBADO POR IA!*\n\n` +
            `✅ Comprobante verificado con éxito:\n` +
            `• Referencia: *#${refFinal}*\n` +
            `• Monto: *${montoFmt}*\n` +
            `• Destino: *${analisis.destinatario_detectado || complejo.nombre}*\n\n` +
            `🌸✨ *¡CITA 100% CONFIRMADA EN JL MÍMATE NAILS!* ✨🌸\n` +
            `🏢 Spa: *${complejo.nombre}*\n` +
            `💅 Especialista: *${obtenerNombreRealManicurista(session.canchaSeleccionada)}*\n` +
            `📅 Fecha: *${session.fechaSeleccionada}*\n` +
            `⏰ Horario: *${formatearHora12h(session.horarioSeleccionado?.hora_inicio)} a ${formatearHora12h(session.horarioSeleccionado?.hora_fin)}*\n\n` +
            `🔔 Te enviaremos un recordatorio previo a tu cita. ¡Nos vemos para consentirte reina! 💕💅`,
        };
      }
    }

    // ==============================================================================
    // CASO 2: EL CLIENTE ESCRIBIÓ TEXTO O CÓDIGO MANUAL (DERIVACIÓN A OPCIÓN A)
    // ==============================================================================
    const { data: resManual } = await supabase
      .from('reservas')
      .select('notas')
      .eq('id', session.reservaId)
      .maybeSingle();

    const { error: errManual } = await supabase
      .from('reservas')
      .update({
        expiracion_reserva: null,
        notas: anexarNotaReserva(
          resManual?.notas,
          `[COMPROBANTE_RECIBIDO] Cliente reportó pago manual vía texto: "${input}". Pendiente de verificación por administrador.`
        ),
      })
      .eq('id', session.reservaId);

    if (errManual) {
      console.error('[ESPERA_PAGO] Error guardando reporte manual de pago:', errManual.message);
    }

    return {
      texto: `📄 *Datos de pago registrados: "${input}"*\n\n` +
        `Tu comprobante/referencia ha sido enviado al visor de control de *${complejo.nombre}*.\n\n` +
        `⏳ Un administrador lo validará en la cuenta bancaria y recibirás un mensaje de confirmación por este chat en cuanto sea aprobado.`,
    };
  }

  /**
   * Procesa la recepción de comprobantes de anticipo enviados por WhatsApp (foto/captura)
   * Verifica con IA (Gemini Vision) que sea un soporte bancario auténtico,
   * pausa el temporizador de 30 minutos para proteger el cupo y notifica al administrador.
   */
  private static async manejarRecepcionComprobante(
    telefono: string,
    complejo: Complejo,
    session: UserSession,
    mediaId?: string,
    mediaType?: string,
    texto?: string,
    directImageBuffer?: Buffer
  ): Promise<BotResponse | null> {
    // 1. Buscar la clienta en SQL con filtro exacto (sin descargar toda la tabla clientes)
    let reservaTarget: any = null;
    let esRecienExpirada = false;
    const cleanTel = telefono.replace(/\D/g, '');
    const esLid = esIdentificadorLid(telefono) || cleanTel.length >= 14;
    const conPais = !esLid && cleanTel.length === 10 && cleanTel.startsWith('3') ? `57${cleanTel}` : cleanTel;
    const sinPais = !esLid && conPais.startsWith('57') && conPais.length === 12 ? conPais.slice(2) : cleanTel;

    const filtroClientes = esLid
      ? `email.eq.lid:${cleanTel},telefono_wa.eq.${cleanTel}`
      : Array.from(new Set([conPais, sinPais, `+${conPais}`].filter((v) => v.length >= 10)))
          .map((v) => `telefono_wa.eq.${v}`)
          .join(',');

    let clienteIds: string[] = [];
    if (filtroClientes) {
      const { data: clientes, error: errClientes } = await supabase
        .from('clientes')
        .select('id, nombre, telefono_wa')
        .or(filtroClientes)
        .limit(10);

      if (errClientes) {
        console.error('[RECEPCION_COMPROBANTE] Error consultando cliente:', errClientes.message);
      } else {
        clienteIds = (clientes || []).map((c) => c.id);
      }
    }

    if (clienteIds.length > 0) {
      let { data: reservas, error: errRes } = await supabase
        .from('reservas')
        .select(RESERVA_COMPROBANTE_COLS)
        .in('cliente_id', clienteIds)
        .eq('canchas.complejo_id', complejo.id)
        .eq('estado', 'pendiente_pago')
        .order('creado_en', { ascending: false })
        .limit(5);

      if (errRes) {
        console.error('[RECEPCION_COMPROBANTE] Error buscando por canchas.complejo_id:', errRes.message);
        const { data: resFallback } = await supabase
          .from('reservas')
          .select(RESERVA_COMPROBANTE_COLS_SIMPLE)
          .in('cliente_id', clienteIds)
          .eq('estado', 'pendiente_pago')
          .order('creado_en', { ascending: false })
          .limit(5);
        reservas = resFallback;
      }

      if (reservas && reservas.length > 0) {
        reservaTarget = hidratarHorarioRealWa(reservas[0]);
        session.reservaId = reservaTarget.id;
      }
    }

    // Fallback: si no encontró por número pero la sesión tenía un reservaId previo
    if (!reservaTarget && session.reservaId) {
      const { data } = await supabase
        .from('reservas')
        .select(RESERVA_COMPROBANTE_COLS_SIMPLE)
        .eq('id', session.reservaId)
        .eq('estado', 'pendiente_pago')
        .maybeSingle();
      if (data) reservaTarget = hidratarHorarioRealWa(data);
    }

    // Fallback de reactivación: si envió comprobante de una pre-reserva recién expirada (últimas 2 h)
    if (!reservaTarget && directImageBuffer && clienteIds.length > 0) {
      const hace2HorasIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const { data: expiradasRecientes } = await supabase
        .from('reservas')
        .select(RESERVA_COMPROBANTE_COLS_SIMPLE)
        .in('cliente_id', clienteIds)
        .eq('estado', 'cancelada')
        .ilike('notas', '%[EXPIRADO]%')
        .gte('creado_en', hace2HorasIso)
        .order('creado_en', { ascending: false })
        .limit(1);

      if (expiradasRecientes && expiradasRecientes.length > 0) {
        reservaTarget = hidratarHorarioRealWa(expiradasRecientes[0]);
        esRecienExpirada = true;
      }
    }

    // Si no tiene reserva pendiente y no envió multimedia, continuar el flujo normal
    if (!reservaTarget) {
      if (mediaId || directImageBuffer) {
        return {
          texto: `🌸 ¡Hola! Recibimos tu imagen, pero en este momento no encontramos una cita pendiente de anticipo a tu nombre.\n\n` +
            `Si deseas consultar servicios o apartar tu cita en *${complejo.nombre}*, escribe *HOLA* o *MENU* 💕💅.`,
        };
      }
      return null;
    }

    // 2. Si envió una imagen (directImageBuffer):
    if (directImageBuffer) {
      const anticipoRequerido = reservaTarget.valor_anticipo_requerido || getMontoAnticipoFijo(complejo);
      const mediaDescargado = { buffer: directImageBuffer, mimeType: mediaType || 'image/jpeg' };

      if (!mediaDescargado) {
        return {
          texto: `⚠️ No pudimos procesar la imagen enviada. Por favor asegúrate de enviar la captura de pantalla o foto del comprobante directamente por este chat 💕.`,
        };
      }

      // Lista de cuentas oficiales configuradas para el negocio
      const llave = getLlaveNumero(complejo);
      const titularLimpio = getTitularLimpio(complejo.titular_cuenta);
      const cuentasOficiales = [complejo.nequi_numero, complejo.daviplata_numero, llave].filter(Boolean) as string[];

      // Analizar con Gemini Vision
      const analisis = await ReceiptVerificationService.analizarComprobante(
        mediaDescargado.buffer,
        mediaDescargado.mimeType,
        anticipoRequerido,
        cuentasOficiales,
        titularLimpio
      );

      // CASO 2.0: FALLO TÉCNICO DE LA IA (timeout / servicio no disponible)
      // NUNCA responder "Cuenta no válida" -> proteger el turno y pasar a revisión manual
      if (analisis.error_servicio_ia) {
        const updatePayload: Record<string, any> = {
          expiracion_reserva: null,
          notas: anexarNotaReserva(
            reservaTarget.notas,
            `[COMPROBANTE_RECIBIDO] [REVISION_MANUAL_IA_NO_DISPONIBLE] ${analisis.explicacion}`
          ),
        };
        if (esRecienExpirada) {
          updatePayload.estado = 'pendiente_pago';
        }

        const { error: errUpdIa } = await supabase
          .from('reservas')
          .update(updatePayload)
          .eq('id', reservaTarget.id);

        if (errUpdIa) {
          console.error('[RECEPCION_COMPROBANTE] Error protegiendo reserva tras timeout IA:', errUpdIa.message);
        }

        const { error: errPagoIa } = await supabase
          .from('pagos_anticipos')
          .insert({
            reserva_id: reservaTarget.id,
            metodo: 'transferencia_bancaria',
            monto: anticipoRequerido,
            referencia_transaccion: `WA_MANUAL_${Date.now()}`,
            estado: 'pendiente',
            comprobante_url: mediaId,
            notas_admin: analisis.explicacion,
            revisado_por: 'PENDIENTE_ADMIN',
          });

        if (errPagoIa) {
          console.error('[RECEPCION_COMPROBANTE] Error registrando pago pendiente tras timeout IA:', errPagoIa.message);
        }

        notificarCambioReservas('UPDATE', { id: reservaTarget.id });

        return {
          texto:
            `📸 *¡Recibimos tu comprobante de pago!* 💕\n\n` +
            `⏳ En este momento la validación automática está tardando más de lo habitual, pero *tu turno ya quedó apartado y protegido* (sin expiración).\n\n` +
            `👩‍💼 Una encargada del spa verificará el abono y te confirmará por este chat en breves minutos. ¡No vuelvas a transferir! ✨`,
        };
      }

      // CASO 2.1: NO ES UN COMPROBANTE BANCARIO (selfie, sticker, uña, forro, meme, etc.)
      if (analisis.es_comprobante_bancario === false) {
        const clienteNombre = reservaTarget.clientes?.nombre || 'reina';
        const nombreManicurista = obtenerNombreRealManicurista(reservaTarget.canchas, 'tu manicurista');
        const horaInicio = formatearFechaHora12h(reservaTarget.fecha_inicio);
        const anticipoFmt = '$' + Number(anticipoRequerido).toLocaleString('es-CO');

        let tiempoRestanteMsg = 'tienes hasta 30 minutos desde tu pre-reserva antes de que el turno se libere automáticamente';
        if (reservaTarget.expiracion_reserva) {
          const expMs = new Date(reservaTarget.expiracion_reserva).getTime();
          const diffMin = Math.round((expMs - Date.now()) / (1000 * 60));
          if (diffMin > 0) {
            tiempoRestanteMsg = `te quedan aproximadamente *${diffMin} minutos* para asegurar tu cupo`;
          }
        }

        return {
          texto: `⚠️ *Comprobante no válido* 📄❌\n\nNo detectamos que la imagen enviada corresponda a un comprobante de transferencia bancaria válido.`,
        };
      }

      // CASO 2.2: FILTRO 1 - CUENTA DE DESTINO
      if (analisis.cuenta_coincide === false) {
        return {
          texto: `⚠️ *Cuenta no válida* 🏦❌\n\nEste comprobante fue enviado a una cuenta diferente a las autorizadas por *${complejo.nombre}*.`,
        };
      }

      // CASO 2.3: FILTRO 2 - FECHA DE LA TRANSFERENCIA
      if (analisis.fecha_coincide === false) {
        return {
          texto: `⚠️ *Fecha no válida* 📅❌\n\nEste comprobante es de otra fecha. La transferencia debe corresponder al día de hoy.`,
        };
      }

      // CASO 2.4: FILTRO 3 - MONTO TRANSFERIDO
      if (analisis.monto_coincide === false) {
        return {
          texto: `⚠️ *Monto no válido* 💰❌\n\nEl monto de este comprobante no cubre el abono solicitado para confirmar la cita.`,
        };
      }

      // CASO 2.5: ES COMPROBANTE BANCARIO PERO SOSPECHOSO DE FRAUDE O DUDOSO POR SU FORMA
      // ÚNICO CASO QUE QUEDA PENDIENTE DE APROBACIÓN MANUAL
      if (analisis.es_sospechoso_fraude || analisis.confianza === 'BAJA') {
        const indicios = analisis.indicios_fraude.join(', ') || 'Inconsistencia visual o formato dudoso';
        const notasDudoso = anexarNotaReserva(
          reservaTarget.notas,
          `[COMPROBANTE_RECIBIDO] ⚠️ [COMPROBANTE_DUDOSO_REVISION_MANUAL] ${indicios} - ${analisis.explicacion}`
        );

        const updateDudosoPayload: Record<string, any> = {
          expiracion_reserva: null,
          notas: notasDudoso,
        };
        if (esRecienExpirada) {
          updateDudosoPayload.estado = 'pendiente_pago';
        }

        const { error: errUpdDudoso } = await supabase
          .from('reservas')
          .update(updateDudosoPayload)
          .eq('id', reservaTarget.id);

        if (errUpdDudoso) {
          console.error('[RECEPCION_COMPROBANTE] Error actualizando reserva dudosa:', errUpdDudoso.message);
          if (errUpdDudoso.code === '23P01') {
            return {
              texto:
                `📸 Recibimos tu comprobante, pero el horario que habías pre-apartado ya fue tomado por otra clienta tras vencer el límite de 30 minutos.\n\n` +
                `👩‍💼 Una encargada del spa te atenderá enseguida para verificar tu pago y asignarte un nuevo horario sin que pierdas tu abono 💕`,
              pausarBot: true,
              esDerivacionAsesor: true,
            };
          }
        }

        const { error: errPagoDudoso } = await supabase
          .from('pagos_anticipos')
          .insert({
            reserva_id: reservaTarget.id,
            metodo: 'transferencia_bancaria',
            monto: analisis.monto_detectado || anticipoRequerido,
            referencia_transaccion: analisis.referencia_detectada || `WA_DUDOSO_${Date.now()}`,
            estado: 'pendiente',
            comprobante_url: mediaId,
            notas_admin: `Comprobante dudoso en forma: ${indicios} - ${analisis.explicacion}`,
            revisado_por: 'PENDIENTE_ADMIN',
          });

        if (errPagoDudoso) {
          console.error('[RECEPCION_COMPROBANTE] Error insertando pago dudoso:', errPagoDudoso.message);
        }

        notificarCambioReservas('UPDATE', { id: reservaTarget.id });

        return {
          texto: `📸 *¡Comprobante recibido en revisión especial!* ⏳\n\n` +
            `Detectamos que el soporte de pago enviado presenta un formato o aspecto visual que requiere validación manual por parte del equipo del spa (${indicios}).\n\n` +
            `🔒 *¡Tu turno está asegurado y protegido!* El límite de 30 minutos ha sido pausado. Una administradora revisará directamente la cuenta bancaria antes de confirmar. Te notificaremos en breves minutos 💕💅. `,
        };
      }

      // CASO 2.6: LA IA CONFIRMA QUE EL COMPROBANTE ES VÁLIDO (3 FILTROS SUPERADOS Y AUTÉNTICO)
      // -> CONFIRMAR LA RESERVA DE FORMA ATÓMICA PRIMERO Y SOLO RESPONDER CONFIRMADA SI SE ACTUALIZÓ EN BD
      const refFinal = analisis.referencia_detectada || `IA_${Date.now()}`;
      if (analisis.referencia_detectada) {
        const yaUsada = await ReceiptVerificationService.esReferenciaDuplicada(analisis.referencia_detectada);
        if (yaUsada) {
          return {
            texto: `⚠️ *Comprobante ya utilizado* 📄❌\n\nEste comprobante ya fue registrado en otra reserva previa. Por favor envía un comprobante válido.`,
          };
        }
      }

      const abonoMonto = analisis.monto_detectado || anticipoRequerido;
      const estadoEsperado = esRecienExpirada ? 'cancelada' : 'pendiente_pago';
      const notaConfirmacion = `[COMPROBANTE_RECIBIDO] [COMPROBANTE_VALIDO_IA] [CONFIRMADA_AUTOMATICA_IA] Ref: ${refFinal} - Abono: ${abonoMonto} COP`;

      // 1. Confirmar la reserva de forma atómica verificando estado previo y resultado
      const { data: reservaActualizada, error: errConfirm } = await supabase
        .from('reservas')
        .update({
          estado: 'confirmada',
          expiracion_reserva: null,
          notas: anexarNotaReserva(reservaTarget.notas, notaConfirmacion),
        })
        .eq('id', reservaTarget.id)
        .eq('estado', estadoEsperado)
        .select('id')
        .maybeSingle();

      if (errConfirm) {
        console.error('[RECEPCION_COMPROBANTE] Error confirmando reserva en BD:', errConfirm.code, errConfirm.message);
        if (errConfirm.code === '23P01') {
          return {
            texto:
              `📸 *Recibimos tu comprobante válido*, pero el turno que habías pre-apartado acaba de ser ocupado tras vencer el tiempo límite.\n\n` +
              `👩‍💼 Una encargada del spa te atenderá enseguida para reagendarte con prioridad usando este mismo abono. ¡No vuelvas a transferir! 💕`,
            pausarBot: true,
            esDerivacionAsesor: true,
          };
        }
        return {
          texto:
            `📸 *Recibimos tu comprobante válido*, pero tuvimos un inconveniente técnico al actualizar la agenda automáticamente.\n\n` +
            `👩‍💼 Una encargada del spa confirmará tu cita manualmente en breves minutos. ¡No vuelvas a transferir! 💕`,
          pausarBot: true,
          esDerivacionAsesor: true,
        };
      }

      if (!reservaActualizada?.id) {
        console.warn('[RECEPCION_COMPROBANTE] 0 filas actualizadas al confirmar reserva:', reservaTarget.id);
        return {
          texto:
            `📸 *Recibimos tu comprobante*, pero el estado de tu reserva cambió mientras lo procesábamos.\n\n` +
            `👩‍💼 Una encargada del spa revisará tu cita de inmediato para confirmarte. ¡No vuelvas a transferir! 💕`,
          pausarBot: true,
          esDerivacionAsesor: true,
        };
      }

      // 2. Registrar el pago aprobado (sin .select() para no generar egress innecesario)
      const { error: errPago } = await supabase
        .from('pagos_anticipos')
        .insert({
          reserva_id: reservaTarget.id,
          metodo: 'transferencia_bancaria',
          monto: abonoMonto,
          referencia_transaccion: refFinal,
          estado: 'aprobado',
          comprobante_url: mediaId,
          revisado_por: 'IA_GEMINI',
          notas_admin: `Auditado y aprobado automáticamente por IA (3 filtros superados): ${analisis.explicacion}`,
        });

      if (errPago) {
        console.error('[RECEPCION_COMPROBANTE] Error registrando pago en pagos_anticipos (reserva ya confirmada):', errPago.message);
      }

      notificarCambioReservas('UPDATE', { id: reservaTarget.id });

      session.reservaId = undefined;
      session.paso = 'INICIO';

      const clienteNombre = reservaTarget.clientes?.nombre || 'reina';
      const nombreManicurista = obtenerNombreRealManicurista(reservaTarget.canchas, 'tu especialista');
      const fechaCita = new Date(reservaTarget.fecha_inicio).toLocaleDateString('es-CO', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        timeZone: 'America/Bogota',
      });
      const horaInicio = formatearFechaHora12h(reservaTarget.fecha_inicio);
      const horaFin = reservaTarget.fecha_fin
        ? formatearFechaHora12h(reservaTarget.fecha_fin)
        : '';

      const abonoFmt = '$' + Number(abonoMonto).toLocaleString('es-CO');
      const saldoPendiente = Math.max(0, (reservaTarget.valor_total || 0) - abonoMonto);
      const saldoFmt = '$' + Number(saldoPendiente).toLocaleString('es-CO');

      return {
        texto:
          `🌸✨ *¡CITA 100% CONFIRMADA EN JL MÍMATE NAILS!* ✨🌸\n\n` +
          `¡Hola *${clienteNombre}*! Tu abono de *${abonoFmt}* fue verificado y aprobado con éxito por nuestro sistema inteligente 💕.\n\n` +
          `📋 *Detalles de tu cita:*\n` +
          `💅 Especialista: *${nombreManicurista}*\n` +
          `📅 Fecha: *${fechaCita}*\n` +
          `⏰ Horario: *${horaInicio}${horaFin ? ` a ${horaFin}` : ''}*\n` +
          `💰 Abono recibido: *${abonoFmt}*\n` +
          `💵 Saldo restante a pagar en el spa: *${saldoFmt}*\n` +
          `${refFinal ? `🔖 Nro. de comprobante: *#${refFinal}*\n` : ''}\n` +
          `📍 Dirección: *${complejo.direccion || 'Calle 140 # 11-45'}*\n` +
          `🗺️ Ubicación: https://maps.app.goo.gl/KdSvqi1b2iAe5xgg8\n\n` +
          `🔔 Te recordaremos tu cita con anticipación. ¡Estamos listas para consentirte y dejarte soñada! 💅💕✨`,
      };
    }

    // 3. Si tiene reserva pendiente y mandó texto (incluso un saludo, preguntas, o cualquier mensaje excepto cancelar):
    if (texto) {
      const tLower = texto.toLowerCase().trim();

      // Si el cliente pide explícitamente cancelar la pre-reserva (se exige palabra explícita, nunca "2")
      if (tLower === 'cancelar' || tLower === 'cancelo' || tLower === 'cancelar cita') {
        const { error: errCancel } = await supabase
          .from('reservas')
          .update({
            estado: 'cancelada',
            notas: anexarNotaReserva(reservaTarget.notas, '[CANCELADA_POR_CLIENTA]'),
          })
          .eq('id', reservaTarget.id)
          .eq('estado', 'pendiente_pago');

        if (errCancel) {
          console.error('[RECEPCION_COMPROBANTE] Error cancelando pre-reserva:', errCancel.message);
          return {
            texto: `⚠️ No pudimos cancelar la pre-reserva en este momento. Por favor intenta de nuevo en unos segundos o escribe *ASESOR* 💕.`,
          };
        }

        notificarCambioReservas('UPDATE', { id: reservaTarget.id });
        session.reservaId = undefined;
        session.paso = 'INICIO';

        return {
          texto:
            `🌸 *PRE-RESERVA CANCELADA* 💕\n\n` +
            `Hemos liberado el turno pre-apartado con éxito.\n\n` +
            `Cuando desees agendar un nuevo horario o servicio, escribe *HOLA* o *MENU*. ¡Te esperamos! ✨`,
        };
      }

      // Si el cliente no está en espera de pago ni pregunta por el comprobante/pago, continuar flujo normal
      const inputTexto = (texto || '').trim().toLowerCase();
      const esConsultaPago = ['comprobante', 'abono', 'pago', 'transferencia', 'transferi', 'nequi', 'daviplata', 'cuenta', 'cuentas', 'soporte', 'pagar'].some(k => inputTexto.includes(k));
      if (!esConsultaPago && session.paso !== 'ESPERA_PAGO') {
        return null;
      }

      // Para consultas de pago o clientes en paso ESPERA_PAGO, enviar instrucciones de transferencia:
      const anticipoRequerido = reservaTarget.valor_anticipo_requerido || getMontoAnticipoFijo(complejo);
      const anticipoFmt = '$' + Number(anticipoRequerido).toLocaleString('es-CO');
      const cuentasMsg = formatearCuentasRecaudoMensaje(complejo);
      const clienteNombre = reservaTarget.clientes?.nombre || 'reina';
      const nombreManicurista = obtenerNombreRealManicurista(reservaTarget.canchas, 'tu manicurista');

        const horaInicio = formatearFechaHora12h(reservaTarget.fecha_inicio);

        const fechaCita = new Date(reservaTarget.fecha_inicio).toLocaleDateString('es-CO', {
          timeZone: 'America/Bogota',
          weekday: 'long',
          day: '2-digit',
          month: '2-digit',
        });

        let tiempoRestanteMsg = 'tienes 30 minutos desde tu pre-reserva para enviar el comprobante';
        if (reservaTarget.expiracion_reserva) {
          const expMs = new Date(reservaTarget.expiracion_reserva).getTime();
          const diffMin = Math.round((expMs - Date.now()) / (1000 * 60));
          if (diffMin > 0) {
            tiempoRestanteMsg = `te quedan aproximadamente *${diffMin} minutos* antes de que el turno se libere`;
          }
        }

      return {
        texto:
          `🌸 *¡Hola ${clienteNombre}! Seguimos con tu turno pre-apartado* 💕\n\n` +
          `💅 Especialista: *${nombreManicurista}*\n` +
          `📅 Fecha: *${fechaCita}* a las *${horaInicio}*\n` +
          `💳 Abono requerido: *${anticipoFmt}*\n\n` +
          `───────────────\n` +
          `📲 *CUENTAS PARA TRANSFERIR:*\n` +
          `${cuentasMsg}\n\n` +
          `📸 *Para confirmar definitivamente tu cita:*\n` +
          `Por favor envía la foto o captura del comprobante por este mismo chat 📄💕 (${tiempoRestanteMsg}).\n\n` +
          `*(Si deseas cancelar esta pre-reserva para iniciar otra, escribe CANCELAR)*`,
      };
    }

    return null;
  }


  /**
   * Extrae cancha, fecha y hora cuando el cliente escribe con contexto natural
   */
  private static extraerContextoReserva(texto: string, canchas: Cancha[]): {
    cancha?: Cancha;
    fecha?: string;
    hora?: string;
  } {
    const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    // 1. Cancha o Recurso
    let canchaMatch: Cancha | undefined;
    for (const c of canchas) {
      const nom = c.nombre.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const deporte = c.deporte.toLowerCase();
      const palabras = nom.split(/[\s\-()]+/);
      const coincide = palabras.some((p) => p.length >= 4 && t.includes(p)) || t.includes(deporte);
      if (coincide) {
        canchaMatch = c;
        break;
      }
    }

    // 2. Fecha
    let fechaMatch: string | undefined;
    const palabrasTexto = texto.split(/\s+/);
    for (let i = 0; i < palabrasTexto.length; i++) {
      const fragmento = palabrasTexto.slice(i, i + 3).join(' ');
      const f = this.interpretarFecha(fragmento);
      if (f) {
        fechaMatch = f;
        break;
      }
    }
    if (!fechaMatch && (t.includes('hoy') || t.includes('manana') || t.includes('viernes') || t.includes('sabado') || t.includes('domingo'))) {
      fechaMatch = this.interpretarFecha(t) || undefined;
    }

    // 3. Hora (ej: "7pm", "19:00", "8:00", "3 de la tarde")
    let horaMatch: string | undefined;
    const horaRegex = /(?:a\s+las\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|de la manana|de la tarde|de la noche)?/i;
    const hMatch = texto.match(horaRegex);
    if (hMatch) {
      let num = parseInt(hMatch[1], 10);
      const sufijo = (hMatch[3] || '').toLowerCase();
      if ((sufijo.includes('pm') || sufijo.includes('tarde') || sufijo.includes('noche')) && num < 12) {
        num += 12;
      }
      if (num >= 6 && num <= 23) {
        horaMatch = `${String(num).padStart(2, '0')}:00`;
      }
    }

    return {
      cancha: canchaMatch,
      fecha: fechaMatch,
      hora: horaMatch,
    };
  }

  /**
   * Procesa respuestas al recordatorio de 1 día antes:
   * 1. Confirmar cita
   * 2. Cancelar cita
   * 3. Cambiar fecha (Reagendar con enlace web y preservación de cita anterior)
   */
  private static async manejarRespuestaRecordatorio(
    telefono: string,
    texto: string,
    input: string,
    complejo: Complejo,
    session: UserSession
  ): Promise<BotResponse | null> {
    const matchId = texto.match(/(?:confirmar|cancelar|reagendar|cambiar_fecha)_cita_([a-zA-Z0-9-]+)/i);
    const idDirecto = matchId ? matchId[1] : null;

    const lineas = texto.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean);
    const ultimaLinea = lineas.length > 0 ? lineas[lineas.length - 1] : input;
    const opcionFinal = ultimaLinea.replace(/^[📅✅❌1️⃣2️⃣3️⃣\s\.\-]+/, '').trim();

    let esConfirmar = false;
    let esCancelar = false;
    let esReagendar = false;

    if (idDirecto !== null) {
      if (texto.includes('confirmar_cita_')) esConfirmar = true;
      else if (texto.includes('cancelar_cita_')) esCancelar = true;
      else if (texto.includes('reagendar_cita_') || texto.includes('cambiar_fecha_')) esReagendar = true;
    } else if (lineas.length > 3) {
      // Mensaje con texto citado/largo: evaluamos la última línea que contiene la selección real del usuario
      if (
        opcionFinal.includes('cambiar fecha') ||
        opcionFinal.includes('reagendar') ||
        opcionFinal.includes('cambio de fecha') ||
        opcionFinal === '3'
      ) {
        esReagendar = true;
      } else if (
        opcionFinal.includes('cancelar') ||
        opcionFinal === '2'
      ) {
        esCancelar = true;
      } else if (
        opcionFinal.includes('confirmar') ||
        opcionFinal.includes('confirmo') ||
        opcionFinal === '1'
      ) {
        esConfirmar = true;
      }
    } else {
      // Mensaje corto o natural directo de la clienta
      const textoLimpio = input.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

      if (
        textoLimpio === '3' ||
        textoLimpio === '3️⃣' ||
        textoLimpio.includes('cambiar fecha') ||
        textoLimpio.includes('cambio de fecha') ||
        textoLimpio.includes('reagendar') ||
        textoLimpio.includes('reprogramar') ||
        textoLimpio.includes('otra fecha') ||
        textoLimpio.includes('otro dia') ||
        textoLimpio.includes('otro horario')
      ) {
        esReagendar = true;
      } else if (
        textoLimpio.includes('cancel') || // cancelar, cancelo, cancelacion, cancelada (nunca "2" ni startsWith("2"))
        textoLimpio.includes('no puedo ir') ||
        textoLimpio.includes('no voy a poder')
      ) {
        esCancelar = true;
      } else if (
        textoLimpio === '1' ||
        textoLimpio === '1️⃣' ||
        textoLimpio.includes('confirm') || // confirmar, confirmo, confirmada, confirmado, si confirmo, reconfirmar
        textoLimpio.includes('asist') ||  // asistire, asisto, voy a asistir
        textoLimpio === 'si' ||
        textoLimpio === 'si voy' ||
        textoLimpio === 'si voy a ir' ||
        textoLimpio === 'claro que si' ||
        textoLimpio === 'alla estare' ||
        textoLimpio === 'ahi estare' ||
        textoLimpio.startsWith('si ')
      ) {
        esConfirmar = true;
      }
    }

    if (!esConfirmar && !esCancelar && !esReagendar) {
      return null;
    }

    // Resetear inmediatamente el paso de la sesión para salir de cualquier flujo anterior
    session.paso = 'INICIO';
    session.canchaSeleccionada = undefined;
    session.fechaSeleccionada = undefined;
    session.horariosDisponibles = undefined;

    let reserva: any = null;

    if (idDirecto) {
      const { data } = await supabase
        .from('reservas')
        .select(RESERVA_RECORDATORIO_RESP_COLS)
        .eq('id', idDirecto)
        .maybeSingle();
      reserva = data;
    }

    if (!reserva) {
      const cleanTel = telefono.replace(/\D/g, '');
      const esLid = esIdentificadorLid(telefono) || cleanTel.length >= 14;
      const conPais = !esLid && cleanTel.length === 10 && cleanTel.startsWith('3') ? `57${cleanTel}` : cleanTel;
      const sinPais = !esLid && conPais.startsWith('57') && conPais.length === 12 ? conPais.slice(2) : cleanTel;

      const filtroClientes = esLid
        ? `email.eq.lid:${cleanTel},telefono_wa.eq.${cleanTel}`
        : Array.from(new Set([conPais, sinPais, `+${conPais}`].filter((v) => v.length >= 10)))
            .map((v) => `telefono_wa.eq.${v}`)
            .join(',');

      let clienteIds: string[] = [];
      if (filtroClientes) {
        const { data: clientes } = await supabase
          .from('clientes')
          .select('id, nombre, telefono_wa')
          .or(filtroClientes)
          .limit(10);
        clienteIds = (clientes || []).map((c) => c.id);
      }

      if (clienteIds.length > 0) {
        const { data: proxReservas } = await supabase
          .from('reservas')
          .select(RESERVA_RECORDATORIO_RESP_COLS)
          .in('cliente_id', clienteIds)
          .eq('canchas.complejo_id', complejo.id)
          .neq('estado', 'cancelada')
          .gte('fecha_inicio', new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString())
          .order('fecha_inicio', { ascending: true })
          .limit(1);

        if (proxReservas && proxReservas.length > 0) {
          reserva = proxReservas[0];
        } else {
          const { data: altReservas } = await supabase
            .from('reservas')
            .select(RESERVA_RECORDATORIO_RESP_COLS)
            .in('cliente_id', clienteIds)
            .neq('estado', 'cancelada')
            .gte('fecha_inicio', new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString())
            .order('fecha_inicio', { ascending: true })
            .limit(1);

          if (altReservas && altReservas.length > 0) {
            reserva = altReservas[0];
          }
        }
      }
    }

    if (!reserva) {
      const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
      const urlAgenda = this.construirUrlAgendaSpa(baseUrl, { telefono });
      const esSpa = complejo.slug === 'mimate-nails' || complejo.tipo_negocio === 'belleza_unas';

      if (esReagendar) {
        const textoSinCita = esSpa
          ? `🌸 *REAGENDAR CITA - JL MÍMATE NAILS* 🌸\n\n` +
            `¡Hola reina! No encontramos una cita activa previa registrada con tu número (*${telefono}*) para reagendar en este momento.\n\n` +
            `👉 Pero no te preocupes, puedes elegir tu servicio, horario y manicurista favorita directamente en nuestra agenda tocando el botón a continuación:\n\n` +
            `¡Te esperamos para consentirte! 💕💅`
          : `📅 *REAGENDAR CITA*\n\nNo encontramos una reserva activa para este número. Toca el botón a continuación para abrir la agenda y seleccionar tu horario:`;

        return {
          texto: textoSinCita,
          urlRedirect: urlAgenda,
          interactive: {
            type: 'cta_url',
            header: esSpa ? '🌸 Abrir Agenda Spa' : '📅 Reservar Turno',
            body: textoSinCita,
            footer: 'JL Mímate Nails',
            action: {
              name: 'cta_url',
              parameters: {
                display_text: '📅 Abrir Agenda',
                url: urlAgenda,
              },
            },
          },
        };
      }

      if (esConfirmar || esCancelar || idDirecto || input.includes('cita')) {
        return {
          texto: esSpa
            ? `🌸 ¡Hola reina! No encontramos una cita activa registrada para confirmar o cancelar con este número en este momento.\n\nSi deseas agendar tu cita, escribe *MENU* o visita nuestra web:\n${baseUrl} 💕`
            : `Hola, no encontramos una reserva activa para confirmar o cancelar en este momento. Si deseas programar un nuevo turno, escribe *MENU*.`,
        };
      }

      return null;
    }

    const cancha = reserva.canchas as any;
    const complejoRes = cancha?.complejos as any || complejo;
    const esSpa = complejoRes?.slug === 'mimate-nails' || complejoRes?.tipo_negocio === 'belleza_unas';
    reserva = hidratarHorarioRealWa(reserva);

    // Buscar si la clienta tiene citas múltiples/consecutivas ese mismo día para confirmar o cancelar todo el bloque
    const dtCita = new Date(reserva.fecha_inicio);
    let citasDelMismoDia: any[] = [reserva];
    if (reserva.cliente_id) {
      const desdeIso = new Date(dtCita.getTime() - 12 * 60 * 60 * 1000).toISOString();
      const hastaIso = new Date(dtCita.getTime() + 12 * 60 * 60 * 1000).toISOString();
      const { data: citasCoincidentes } = await supabase
        .from('reservas')
        .select(RESERVA_MISMO_DIA_COLS)
        .eq('cliente_id', reserva.cliente_id)
        .neq('estado', 'cancelada')
        .gte('fecha_inicio', desdeIso)
        .lte('fecha_inicio', hastaIso);

      if (citasCoincidentes && citasCoincidentes.length > 0) {
        citasDelMismoDia = citasCoincidentes;
      }
    }

    // Ordenar por hora de inicio (la primera cita marca la hora de inicio de atención)
    citasDelMismoDia.sort((a, b) => new Date(a.fecha_inicio).getTime() - new Date(b.fecha_inicio).getTime());
    const primeraCita = citasDelMismoDia[0];

    const fechaCita = new Date(primeraCita.fecha_inicio).toLocaleDateString('es-CO', {
      timeZone: 'America/Bogota',
      weekday: 'long',
      day: '2-digit',
      month: '2-digit',
    });
    const horaInicio = formatearFechaHora12h(primeraCita.fecha_inicio);

    const nombresEspecialistas = Array.from(
      new Set(citasDelMismoDia.map((c) => obtenerNombreRealManicurista(c.canchas, 'tu especialista')))
    ).join(' y ');

    // CASO 1: CONFIRMAR CITA
    if (esConfirmar) {
      const notasActuales = reserva.notas || '';

      // Si la cita está en estado 'pendiente_pago' y aún no tiene comprobante aprobado por IA o por administración
      const tieneComprobanteAprobado = notasActuales.includes('[COMPROBANTE_VALIDO_IA]') || notasActuales.includes('[PAGO_APROBADO]');
      if (reserva.estado === 'pendiente_pago' && !tieneComprobanteAprobado) {
        const totalNum = Number(reserva.valor_total || 25000);
        const montoConfig = getMontoAnticipoFijo(complejoRes);
        const anticipoRequerido = reserva.valor_anticipo_requerido || Math.min(totalNum, montoConfig);
        const anticipoFmt = '$' + Number(anticipoRequerido).toLocaleString('es-CO');
        const totalFmt = '$' + totalNum.toLocaleString('es-CO');
        const saldoNum = Math.max(0, totalNum - anticipoRequerido);
        const saldoFmt = '$' + saldoNum.toLocaleString('es-CO');
        const esTotalidad = saldoNum === 0;

        const cuentasMsg = formatearCuentasRecaudoMensaje(complejoRes);

        return {
          texto:
            `🌸 *Hola ${reserva.clientes?.nombre || 'reina'}, tu turno está pre-apartado* 💕\n\n` +
            `📅 Fecha: *${fechaCita}*\n` +
            `⏰ Hora: *${horaInicio}*\n` +
            `👩‍🎨 Especialista: *${nombresEspecialistas}*\n\n` +
            `💰 Total del servicio: *${totalFmt}*\n` +
            (esTotalidad
              ? `💳 *Valor a transferir (100% del servicio):* *${anticipoFmt}*\n` +
                `🏠 Saldo restante en el spa: *$0* (¡Servicio cubierto!)\n\n`
              : `💳 *Abono requerido:* *${anticipoFmt}*\n` +
                `🏠 Saldo restante en el spa: *${saldoFmt}*\n\n`) +
            `───────────────\n` +
            `📲 *CUENTAS OFICIALES PARA TRANSFERIR:*\n` +
            `${cuentasMsg}\n\n` +
            `📸 *Para confirmar y asegurar tu cupo definitivamente:*\n` +
            `Por favor realiza la transferencia de ${esTotalidad ? `*${anticipoFmt}* (total del servicio)` : `*${anticipoFmt}*`} y envía la *foto o captura de pantalla del comprobante* por este mismo chat 💕.\n\n` +
            `¡Una vez recibamos tu comprobante, tu turno quedará 100% confirmado! 💅✨`,
        };
      }

      for (const c of citasDelMismoDia) {
        const n = c.notas || '';
        if (!n.includes('[CONFIRMADA_POR_CLIENTA]')) {
          await supabase
            .from('reservas')
            .update({ notas: `${n} [CONFIRMADA_POR_CLIENTA]`.replace(/\s*\[POR_CONFIRMAR_CLIENTA\]/g, '').trim() })
            .eq('id', c.id);
        }
      }

      const exigeAnticipo = requiereAnticipoParaFecha(complejoRes, reserva.fecha_inicio) || Number(reserva.valor_anticipo_requerido) > 0;
      let detallePagoConfirmado = '';
      if (exigeAnticipo) {
        detallePagoConfirmado = `\n💳 Tu abono de anticipo se encuentra registrado y validado. El saldo restante lo pagas al finalizar tu servicio en el spa.\n`;
      }

      return {
        texto:
          `🌸✨ *¡CITA CONFIRMADA EXITOSAMENTE!* ✨🌸\n\n` +
          `¡Muchísimas gracias reina! Tu asistencia para el *${fechaCita}* a las *${horaInicio}* con *${nombresEspecialistas}* está 100% reconfirmada.${detallePagoConfirmado}\n` +
          `📍 Te esperamos con todo el amor en nuestro spa (Pereira, Cuba - Calle 66 bis #26-57).\n` +
          `🗺️ Cómo llegar: https://maps.app.goo.gl/KdSvqi1b2iAe5xgg8\n` +
          `¡Nos vemos para consentirte y dejarte hermosa! 💕💅`,
      };
    }

    // CASO 2: CANCELAR CITA
    if (esCancelar) {
      for (const c of citasDelMismoDia) {
        await supabase
          .from('reservas')
          .update({
            estado: 'cancelada',
            notas: `${c.notas || ''} [CANCELADA_POR_CLIENTA]`.trim(),
          })
          .eq('id', c.id);
      }

      session.reservaId = undefined;
      session.paso = 'INICIO';

      return {
        texto:
          `🌸 *CITA CANCELADA*\n\n` +
          `Hemos cancelado tu cita del *${fechaCita}* a las *${horaInicio}* con *${nombresEspecialistas}* y liberado el cupo en la agenda.\n\n` +
          `Lamentamos que no puedas acompañarnos esta vez. Cuando desees volver a consentirte, puedes agendar en cualquier momento escribiendo *MENU* o desde nuestra web. ¡Que tengas un lindo día! 💕`,
      };
    }

    // CASO 3: REAGENDAR (CAMBIAR FECHA)
    if (esReagendar) {
      const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
      const linkReagendar = this.construirUrlAgendaSpa(baseUrl, {
        reagendarId: reserva.id,
        telefono,
      });

      const textoSinLink = esSpa
        ? `🌸 *REAGENDAR CITA - JL MÍMATE NAILS* 🌸\n\n` +
          `¡Claro que sí reina! Abre nuestra agenda en el siguiente enlace para elegir tu nuevo horario:\n\n` +
          `📅 *ABRIR AGENDA:*\n👉 ${linkReagendar}\n\n` +
          `💡 *Ten presente:*\n` +
          `• *Tu abono ya pagado se transfiere automáticamente* a tu nueva cita (no debes pagar ningún anticipo de nuevo).\n` +
          `• Si eliges el mismo servicio, tu excedente a pagar en el spa seguirá siendo el mismo. Si eliges otro servicio, tu abono se descontará del nuevo valor.\n` +
          `• Tu cita actual (*${fechaCita}* a las *${horaInicio}*) *permanece guardada* hasta que confirmes la nueva fecha en el enlace.\n` +
          `• Al confirmar el nuevo horario, la cita anterior se liberará automáticamente y tu nueva cita quedará confirmada de inmediato.\n\n` +
          `¡Te esperamos con amor para consentirte reina! 💕💅`
        : `📅 *CAMBIAR FECHA DE RESERVA*\n\n` +
          `Abre el siguiente enlace para seleccionar tu nuevo horario:\n👉 ${linkReagendar}\n\n` +
          `Tu abono previo se mantendrá y tu reserva actual del *${fechaCita}* a las *${horaInicio}* se mantendrá activa hasta que confirmes la nueva fecha.`;

      return {
        texto: textoSinLink,
        urlRedirect: linkReagendar,
        interactive: {
          type: 'cta_url',
          header: esSpa ? '🌸 Reagendar Cita' : '📅 Reagendar',
          body: textoSinLink,
          footer: 'JL Mímate Nails',
          action: {
            name: 'cta_url',
            parameters: {
              display_text: '📅 Abrir Agenda',
              url: linkReagendar,
            },
          },
        },
      };
    }

    return null;
  }
}
