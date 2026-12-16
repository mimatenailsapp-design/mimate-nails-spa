import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { Complejo, getMontoAnticipoFijo, formatearCuentasRecaudoMensaje, getLlaveNumero, getTitularLimpio, formatearHora12h, normalizarHorasTextoA12h } from './bookingService.js';

export interface ComplejoKnowledge {
  nombre?: string;
  parqueadero?: string;
  calzado?: string;
  servicios?: string;
  eventos?: string;
  telefono_admin?: string;
  informacion_libre?: string;
}

export interface CitaActivaResumen {
  id: string;
  fechaInicioIso?: string;
  fechaLegible: string;
  horaInicio: string;
  horaFin: string;
  servicio: string;
  especialista: string;
  estado: 'confirmada' | 'pendiente_pago';
  valorTotal: number;
  anticipoRequerido: number;
  esHoy: boolean;
}

export interface ContextoClientaCitas {
  nombre?: string;
  telefonoLimpio: string;
  citasActivas: CitaActivaResumen[];
}

export interface ReceptionistResponse {
  esPreguntaOAtencion: boolean;
  esSolicitudHumano?: boolean;
  esQuejaOInconsistencia?: boolean;
  respuestaTexto?: string;
}

export class AIReceptionistService {
  // Memoria conversacional corta en RAM (últimos 8 turnos / 30 min, 0 egress a Supabase)
  private static historialPorChat = new Map<string, Array<{ rol: 'clienta' | 'bot'; texto: string; ts: number }>>();
  private static readonly MAX_CHATS_HISTORIAL = 500;
  private static readonly MAX_TURNOS_HISTORIAL = 8;
  private static readonly TTL_HISTORIAL_MS = 30 * 60 * 1000;

  private static claveChat(telefono?: string): string {
    let d = String(telefono || '').replace(/\D/g, '');
    if (d.length === 10 && d.startsWith('3')) d = `57${d}`;
    return d;
  }

  static registrarTurno(telefono: string | undefined, rol: 'clienta' | 'bot', texto: string): void {
    const clave = this.claveChat(telefono);
    const limpio = String(texto || '').replace(/\s+/g, ' ').trim();
    if (!clave || !limpio) return;

    const ahora = Date.now();
    const existentes = (this.historialPorChat.get(clave) || []).filter(
      (t) => ahora - t.ts <= this.TTL_HISTORIAL_MS
    );
    existentes.push({ rol, texto: limpio.slice(0, 260), ts: ahora });
    if (existentes.length > this.MAX_TURNOS_HISTORIAL) {
      existentes.splice(0, existentes.length - this.MAX_TURNOS_HISTORIAL);
    }

    if (!this.historialPorChat.has(clave) && this.historialPorChat.size >= this.MAX_CHATS_HISTORIAL) {
      const oldestKey = this.historialPorChat.keys().next().value;
      if (oldestKey) this.historialPorChat.delete(oldestKey);
    }
    this.historialPorChat.set(clave, existentes);
  }

  static limpiarHistorial(telefono?: string): void {
    const clave = this.claveChat(telefono);
    if (clave) this.historialPorChat.delete(clave);
  }

  private static obtenerHistorialReciente(telefono?: string): Array<{ rol: 'clienta' | 'bot'; texto: string }> {
    const clave = this.claveChat(telefono);
    if (!clave) return [];
    const ahora = Date.now();
    const vigentes = (this.historialPorChat.get(clave) || []).filter(
      (t) => ahora - t.ts <= this.TTL_HISTORIAL_MS
    );
    if (vigentes.length === 0) {
      this.historialPorChat.delete(clave);
      return [];
    }
    return vigentes.map(({ rol, texto }) => ({ rol, texto }));
  }
  private static normalizarTextoComparacion(texto: string): string {
    return String(texto || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Detecta si el mensaje expresa alguna inconsistencia, queja, problema, reclamo,
   * inconformidad, error de cita/pago/horario o garantía post-servicio.
   */
  static esQuejaOInconsistencia(texto: string): boolean {
    let t = this.normalizarTextoComparacion(texto);
    if (!t) return false;

    // Eliminar expresiones cotidianas inocuas para evitar falsos positivos
    t = t
      .replace(/\b(sin|ningun|cero)\s+(ningun\s+)?(problema|problemas|inconveniente|inconvenientes)\b/g, ' ')
      .replace(/\bno\s+(hay|tengo|tiene|hubo|habria)\s+(ningun\s+)?(problema|problemas|inconveniente|inconvenientes)\b/g, ' ')
      .replace(/\b(menos\s+mal|no\s+esta\s+mal|nada\s+mal)\b/g, ' ')
      .replace(/\b(disculpa|disculpe|que\s+pena|perdona)\s+la\s+molestia\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!t) return false;

    const patronPalabrasDirectas =
      /\b(inconsistencia|inconsistencias|inconsistente|queja|quejas|quejarme|reclamo|reclamos|reclamar|problema|problemas|inconveniente|inconvenientes|inconformidad|inconforme|insatisfecha|insatisfecho|disgustada|disgustado|indignada|decepcionada|pesimo|pesima|garantia)\b/;
    if (patronPalabrasDirectas.test(t)) return true;

    const frasesInconsistenciaOReclamo = [
      // Mal servicio o trato
      'mal servicio',
      'mala atencion',
      'mal trato',
      'muy molesta',
      'estoy molesta',
      'super molesta',
      'grosera',
      'grosero',
      // Inconsistencias de agenda, horario o especialista
      'no concuerda',
      'no coincide',
      'no corresponde',
      'no cuadra',
      'hora equivocada',
      'hora incorrecta',
      'hora mal',
      'otra hora',
      'fecha equivocada',
      'fecha incorrecta',
      'mal agendad',
      'agendo mal',
      'me llego mal',
      'sale otra hora',
      'aparece otra hora',
      'dice otra hora',
      'otra manicurista',
      'otra especialista',
      'salio con otra',
      'error en mi cita',
      'error con mi cita',
      'error en la cita',
      'error en la hora',
      'error en la pagina',
      'no me deja agendar',
      'me sale error',
      'me cancelaron sin',
      // Inconsistencias de pago / cobro
      'ya pague y no',
      'ya transferi y no',
      'envie el comprobante y no',
      'no me han confirmado',
      'me rechazaron el comprobante',
      'comprobante rechazado',
      'me cobraron mal',
      'me cobraron de mas',
      'cobro indebido',
      'cobro doble',
      'doble cobro',
      'devolucion del dinero',
      'devuelvan el dinero',
      'reembolso',
      // Inconformidad post-servicio o daño en uñas
      'se me cayo',
      'se me cayeron',
      'se cayo una una',
      'se cayo la una',
      'se me partio',
      'se partio una una',
      'se me despego',
      'se despego',
      'se me levanto',
      'se levantaron',
      'se descascaro',
      'se pelaron',
      'se me danaron',
      'me quedo mal',
      'me quedaron mal',
      'quedaron feas',
      'mal hechas',
      'mal pintadas',
      'me lastimo',
      'me lastimaron',
      'me corto',
      'me cortaron',
      'no era lo que pedi',
    ];
    if (frasesInconsistenciaOReclamo.some((f) => t.includes(f))) return true;

    if (/\bagende\b.*\by\s+(dice|sale|aparece|me\s+llego)\b/.test(t)) {
      return true;
    }

    return false;
  }

  /**
   * Detecta solicitudes explícitas para hablar con una persona / asesora / encargada
   */
  static esSolicitudExplicitaAsesor(texto: string): boolean {
    const t = this.normalizarTextoComparacion(texto);
    if (!t) return false;

    if (/\b(asesor|asesora|encargado|encargada|humano|administrador|administradora|dueno|recepcionista|contacto_asesor)\b/.test(t)) {
      return true;
    }

    const frases = [
      'alguien real',
      'hablar con alguien',
      'hablar con una persona',
      'hablar con un asesor',
      'hablar con una asesora',
      'hablar con un encargado',
      'hablar con el encargado',
      'hablar con la encargada',
      'hablar con encargado',
      'hablar con asesor',
      'atencion al cliente',
      'atencion personalizada',
      'contacto humano',
      'comunicarme con',
      'comunicar con',
      'whatsapp del encargado',
    ];
    return frases.some((f) => t.includes(f));
  }

  /**
   * Determina si el mensaje debe activar de inmediato el flujo de asesor humano
   */
  static esDerivacionInmediataAsesor(texto: string): boolean {
    return this.esQuejaOInconsistencia(texto) || this.esSolicitudExplicitaAsesor(texto);
  }

  /**
   * Genera la respuesta de derivación inmediata a asesor humano
   */
  static generarRespuestaDerivacionHumana(
    complejo: Complejo,
    opciones?: { esQuejaOInconsistencia?: boolean; nombreClienta?: string }
  ): ReceptionistResponse {
    const telAdmin = complejo.telefono_whatsapp || '+57 321 961 0896';
    const telNumeros = (complejo.telefono_whatsapp || '573219610896').replace(/\D/g, '');
    const enlaceWa = telNumeros.length >= 10 ? `https://wa.me/${telNumeros}` : null;
    const nombreLimpio = opciones?.nombreClienta?.trim();
    const saludoNombre = nombreLimpio ? ` ${nombreLimpio}` : ' reina';
    const esQueja = Boolean(opciones?.esQuejaOInconsistencia);

    const respuestaTexto = esQueja
      ? `👩‍💼 *Atención Prioritaria con Asesor - ${complejo.nombre}*\n\n` +
        `Lamentamos mucho el inconveniente,${saludoNombre}. 💕 Entendemos tu novedad y queremos darte una solución oportuna de inmediato.\n\n` +
        `Acabamos de notificar y pasar tu caso directamente a nuestra encargada de *${complejo.nombre}* para que te atienda personalmente por aquí.\n\n` +
        `📞 *Contacto directo:*\n` +
        `• WhatsApp / Teléfono: *${telAdmin}*\n` +
        (enlaceWa ? `• Chat directo: ${enlaceWa}\n\n` : '\n') +
        `✍️ Por favor déjanos cualquier detalle o captura aquí mismo y nuestra encargada te responderá enseguida.`
      : `👩‍💼 *Atención Personalizada - ${complejo.nombre}*\n\n` +
        `¡Claro que sí,${saludoNombre}! He notificado a nuestra encargada de *${complejo.nombre}* para que te atienda personalmente 📱.\n\n` +
        `📞 *Contacto directo:*\n` +
        `• WhatsApp / Teléfono: *${telAdmin}*\n` +
        (enlaceWa ? `• Chat directo: ${enlaceWa}\n\n` : '\n') +
        `✍️ Puedes dejar tu inquietud detallada aquí mismo y te responderemos enseguida.\n\n` +
        `📅 _Si deseas volver a ver la agenda automática, escribe *HOLA* o *AGENDA* en cualquier momento._`;

    return {
      esPreguntaOAtencion: true,
      esSolicitudHumano: true,
      esQuejaOInconsistencia: esQueja,
      respuestaTexto,
    };
  }

  /**
   * Determina si el texto del usuario es una solicitud de hablar con un humano
   */
  static esSolicitudHumano(texto: string): boolean {
    if (this.esDerivacionInmediataAsesor(texto)) {
      return true;
    }

    const t = this.normalizarTextoComparacion(texto);
    const patrones = [
      'persona',
      'admin',
      'soporte',
      'ayuda',
      'contacto',
      'numero de contacto',
      'linea de atencion',
      'llamar',
      'telefono',
    ];
    return patrones.some((p) => t.includes(p));
  }

  /**
   * Determina si el texto es una pregunta o consulta libre en lenguaje natural sobre el establecimiento
   */
  static esPreguntaFrecuente(texto: string): boolean {
    const t = texto.toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (t.includes('?') || t.includes('¿')) return true;

    const palabrasClave = [
      // Interrogativos y verbos de consulta natural
      'que',
      'cual',
      'cuales',
      'cuanto',
      'cuantos',
      'como',
      'donde',
      'cuando',
      'quien',
      'quienes',
      'tienen',
      'tienes',
      'hacen',
      'haces',
      'manejan',
      'ofrecen',
      'atienden',
      'abren',
      'cierran',
      'trabajan',
      'aceptan',
      'reciben',
      'cobran',
      'cuesta',
      'cuestan',
      'vale',
      'valen',
      'valor',
      'precio',
      'precios',
      'tarifa',
      'tarifas',
      'costo',
      'costos',
      'demora',
      'dura',
      'duracion',
      'tiempo',
      'horario',
      'horarios',
      'hora',
      'horas',
      'info',
      'informacion',
      'duda',
      'pregunta',
      'consulta',
      // Ubicación y parqueadero
      'parqueadero',
      'estacionamiento',
      'carro',
      'moto',
      'ubicacion',
      'direccion',
      'como llegar',
      'llegar',
      'ubicados',
      'ubicadas',
      'quedan',
      'queda',
      'barrio',
      'sector',
      'cuba',
      'pereira',
      'mapa',
      'maps',
      // Servicios y uñas
      'unas',
      'uñas',
      'manicura',
      'manicure',
      'pedicura',
      'pedicure',
      'semipermanente',
      'semi',
      'acrilico',
      'acrilicas',
      'esculpido',
      'esculpidas',
      'rubber',
      'ruber',
      'base rubber',
      'dipping',
      'press on',
      'press',
      'retoque',
      'barrido',
      'retiro',
      'tradicional',
      'manos',
      'pies',
      'hombre',
      'caballero',
      'niña',
      'nina',
      'dama',
      'servicio',
      'servicios',
      'catalogo',
      'manicurista',
      'manicuristas',
      'especialista',
      'especialistas',
      'profesional',
      // Pagos y políticas
      'tarjeta',
      'transferencia',
      'efectivo',
      'nequi',
      'daviplata',
      'bancolombia',
      'abono',
      'anticipo',
      'seña',
      'garantia',
      'reembolso',
      'devolucion',
      // Instalaciones y eventos
      'calzado',
      'zapatos',
      'vestier',
      'ducha',
      'baño',
      'banos',
      'cumpleanos',
      'evento',
      'boda',
      'novia',
      'grado',
      'domicilio',
      'domicilios',
    ];
    return palabrasClave.some((p) => t.includes(p));
  }

  /**
   * Procesa la consulta usando IA (Gemini) o motor inteligente de lenguaje natural
   */
  static async responderConsulta(
    texto: string,
    complejo: Complejo,
    forzarRespuestaNatural: boolean = false,
    yaTieneLink: boolean = false,
    contextoClienta?: ContextoClientaCitas,
    telefono?: string
  ): Promise<ReceptionistResponse> {
    const t = texto.toLowerCase().trim();
    const telClave = telefono || contextoClienta?.telefonoLimpio;

    // 1. DERIVACIÓN A ASESOR / ENCARGADO HUMANO (incluye quejas, problemas, reclamos o inconsistencias)
    const esQueja = this.esQuejaOInconsistencia(texto);
    if (esQueja || this.esSolicitudHumano(t)) {
      return this.generarRespuestaDerivacionHumana(complejo, {
        esQuejaOInconsistencia: esQueja,
        nombreClienta: contextoClienta?.nombre,
      });
    }

    // 2. PREGUNTAS FRECUENTES O LENGUAJE NATURAL DEL COMPLEJO
    if (!forzarRespuestaNatural && !this.esPreguntaFrecuente(t)) {
      return { esPreguntaOAtencion: false };
    }

    const historialReciente = this.obtenerHistorialReciente(telClave);

    // Si hay Gemini API Key configurada, usar IA conversacional
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      try {
        const respuestaIA = await this.consultarGemini(
          texto,
          complejo,
          apiKey,
          yaTieneLink,
          contextoClienta,
          historialReciente
        );
        if (respuestaIA) {
          const derivoGemini = /\[DERIVAR_ASESOR\]/i.test(respuestaIA);
          const textoLimpio = respuestaIA.replace(/\[DERIVAR_ASESOR\]/gi, '').trim();
          this.registrarTurno(telClave, 'clienta', texto);
          this.registrarTurno(telClave, 'bot', textoLimpio);
          return {
            esPreguntaOAtencion: true,
            esSolicitudHumano: derivoGemini,
            esQuejaOInconsistencia: derivoGemini,
            respuestaTexto: textoLimpio,
          };
        }
      } catch (err: any) {
        console.error('Error consultando Gemini FAQ:', err.message);
      }
    }

    // Motor NLU local enriquecido para responder con precisión cualquier pregunta en español
    const respuestaReglas = this.generarRespuestaPorReglas(texto, complejo, yaTieneLink, contextoClienta);
    this.registrarTurno(telClave, 'clienta', texto);
    this.registrarTurno(telClave, 'bot', respuestaReglas);
    return {
      esPreguntaOAtencion: true,
      respuestaTexto: respuestaReglas,
    };
  }

  /**
   * Obtiene la base de conocimiento específica y personalizada de este complejo
   */
  static getConocimientoComplejo(complejo: Complejo): ComplejoKnowledge {
    try {
      const filePath = path.resolve(process.cwd(), 'data', 'complejos_faq.json');
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const data = JSON.parse(raw);
        if (data[complejo.id]) return data[complejo.id];
        if (complejo.slug && data[complejo.slug]) return data[complejo.slug];
      }
    } catch (e) {
      // Ignorar fallback
    }

    return {
      nombre: complejo.nombre,
      parqueadero: 'Disponibilidad de parqueadero cercano y bahías en la zona para mayor comodidad de nuestras clientas.',
      calzado: 'Instalaciones cómodas y climatizadas para tu mayor relajación.',
      servicios:
        'Tradicional: Pies hombre ($14.000 / desde 1 dic $17.000, 60 min), Manos hombre ($14.000 / desde 1 dic $15.000, 60 min), Manos y pies ($35.000 / desde 1 dic $40.000, 120 min), Pies ($20.000 / desde 1 dic $22.000, 60 min), Manos ($16.000 / desde 1 dic $18.000, 60 min). Rubber: Retoque press ($50.000 / desde 1 dic $55.000, 90 min), Press on ($65.000 / desde 1 dic $70.000, 120 min), Dipping ($55.000, 90 min), Base Rubber ($55.000 / desde 1 dic $60.000, 90 min). Semipermanente: Retiro semi ($6.000 / desde 1 dic $8.000, 15 min), Semi hombre ($25.000, 60 min), Semi Manos y Pies ($75.000 / desde 1 dic $80.000, 150 min), Semi pies ($38.000 / desde 1 dic $43.000, 80 min), Semipermanente ($43.000 / desde 1 dic $48.000, 90 min). Acrílico esculpido y Polygel: Uña ($6.000 / desde 1 dic $7.000, 20 min), Retiro ($10.000, 60 min), Retoque ($65.000 / desde 1 dic $70.000, 120 min), Barrido ($65.000 / desde 1 dic $75.000, 120 min), Acrílico ($90.000 / desde 1 dic $95.000, 120 min), Polygel ($90.000 / desde 1 dic $95.000, 120 min).',
      eventos: 'Atención personalizada para citas individuales o grupos previa reserva.',
      telefono_admin: complejo.telefono_whatsapp,
    };
  }

  /**
   * Guarda o actualiza la base de conocimiento de un complejo específico
   */
  static guardarConocimientoComplejo(complejoId: string, knowledge: ComplejoKnowledge): void {
    try {
      const dataDir = path.resolve(process.cwd(), 'data');
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      const filePath = path.join(dataDir, 'complejos_faq.json');
      let data: Record<string, ComplejoKnowledge> = {};
      if (fs.existsSync(filePath)) {
        data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      }
      data[complejoId] = { ...data[complejoId], ...knowledge };
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (e) {
      console.error('Error guardando conocimiento del complejo:', e);
    }
  }

  /**
   * Consulta a Google Gemini Flash con el contexto específico de JL Mímate Nails Spa
   */
  private static async consultarGemini(
    pregunta: string,
    complejo: Complejo,
    apiKey: string,
    yaTieneLink: boolean = false,
    contextoClienta?: ContextoClientaCitas,
    historialReciente: Array<{ rol: 'clienta' | 'bot'; texto: string }> = []
  ): Promise<string | null> {
    const apertura = formatearHora12h(complejo.hora_apertura, '9:30 am');
    const cierre = formatearHora12h(complejo.hora_cierre, '5:30 pm');
    const direccion = complejo.direccion || 'Calle 66 bis #26-57, Cuba, Pereira';
    const ciudad = complejo.ciudad || 'Pereira, Risaralda, Colombia';
    const info = this.getConocimientoComplejo(complejo);
    const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
    const exigeAnticipo = Number(complejo.porcentaje_anticipo_minimo) > 0;
    const montoAbono = getMontoAnticipoFijo(complejo);

    const hoyCol = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
    const yaEsDiciembre = hoyCol >= '2026-12-01';
    const catalogoTarifasPrompt = yaEsDiciembre
      ? `- Catálogo oficial completo de servicios, precios vigentes (desde el 1 de diciembre) y duraciones exactas (siempre en minutos):
  * TRADICIONAL:
    - Pies hombre: $17.000 COP (60 min)
    - Manos hombre: $15.000 COP (60 min)
    - Manos y pies tradicional: $40.000 COP (120 min)
    - Pies tradicional: $22.000 COP (60 min)
    - Manos tradicional: $18.000 COP (60 min)
  * RUBBER / DIPPING / PRESS ON:
    - Retoque press on: $55.000 COP (90 min)
    - Uñas Press on: $70.000 COP (120 min)
    - Dipping: $55.000 COP (90 min)
    - Base Rubber (nivelación): $60.000 COP (90 min)
  * SEMIPERMANENTE:
    - Retiro semipermanente: $8.000 COP (15 min)
    - Semipermanente hombre: $25.000 COP (60 min)
    - Semipermanente Manos y Pies: $80.000 COP (150 min)
    - Semipermanente pies: $43.000 COP (80 min)
    - Semipermanente manos: $48.000 COP (90 min)
  * ACRÍLICO ESCULPIDO Y POLYGEL:
    - Reparación / Uña unidad: $7.000 COP (20 min)
    - Retiro (acrílico / sistemas): $10.000 COP (60 min)
    - Retoque acrílico: $70.000 COP (120 min)
    - Barrido en acrílico: $75.000 COP (120 min)
    - Uñas Acrílicas esculpidas completas: $95.000 COP (120 min)
    - Uñas en Polygel: $95.000 COP (120 min)`
      : `- Catálogo oficial completo de servicios, precios y duraciones exactas (NOTA IMPORTANTE: A partir del 1 de diciembre aplican las nuevas tarifas para TODA cita agendada en diciembre, incluso si se agenda desde ahora):
  * TRADICIONAL:
    - Pies hombre: $14.000 COP (desde 1 dic: $17.000) (60 min)
    - Manos hombre: $14.000 COP (desde 1 dic: $15.000) (60 min)
    - Manos y pies tradicional: $35.000 COP (desde 1 dic: $40.000) (120 min)
    - Pies tradicional: $20.000 COP (desde 1 dic: $22.000) (60 min)
    - Manos tradicional: $16.000 COP (desde 1 dic: $18.000) (60 min)
  * RUBBER / DIPPING / PRESS ON:
    - Retoque press on: $50.000 COP (desde 1 dic: $55.000) (90 min)
    - Uñas Press on: $65.000 COP (desde 1 dic: $70.000) (120 min)
    - Dipping: $55.000 COP (90 min)
    - Base Rubber (nivelación): $55.000 COP (desde 1 dic: $60.000) (90 min)
  * SEMIPERMANENTE:
    - Retiro semipermanente: $6.000 COP (desde 1 dic: $8.000) (15 min)
    - Semipermanente hombre: $25.000 COP (60 min)
    - Semipermanente Manos y Pies: $75.000 COP (desde 1 dic: $80.000) (150 min)
    - Semipermanente pies: $38.000 COP (desde 1 dic: $43.000) (80 min)
    - Semipermanente manos: $43.000 COP (desde 1 dic: $48.000) (90 min)
  * ACRÍLICO ESCULPIDO Y POLYGEL:
    - Reparación / Uña unidad: $6.000 COP (desde 1 dic: $7.000) (20 min)
    - Retiro (acrílico / sistemas): $10.000 COP (60 min)
    - Retoque acrílico: $65.000 COP (desde 1 dic: $70.000) (120 min)
    - Barrido en acrílico: $65.000 COP (desde 1 dic: $75.000) (120 min)
    - Uñas Acrílicas esculpidas completas: $90.000 COP (desde 1 dic: $95.000) (120 min)
    - Uñas en Polygel: $90.000 COP (desde 1 dic: $95.000) (120 min)`;

    const prompt = `Eres la recepcionista virtual oficial de "${complejo.nombre}", un exclusivo spa de uñas ubicado en ${direccion} (${ciudad}).
Tu objetivo es responder cualquier duda o comentario del cliente en WhatsApp con inteligencia, calidez, precisión y concisión (máximo 3 a 4 oraciones cortas, usando emojis sutiles como 🌸💅✨).

DATOS OFICIALES Y CONTEXTO DEL SPA:
- Nombre oficial: ${complejo.nombre}
- Dirección exacta: ${direccion} (${ciudad})
- Ubicación en Google Maps: https://maps.app.goo.gl/KdSvqi1b2iAe5xgg8
- Horario de atención: Lunes a Sábado de ${apertura} a ${cierre}. ATENCIÓN DE DOMINGOS: En temporada de Diciembre SÍ se trabaja y se atienden todos los domingos; el resto del año los domingos se descansa.
- Parqueadero: ${info.parqueadero}
- Instalaciones: Climatizadas, cómodas, esterilización de herramientas en autoclave y protocolos de bioseguridad.
${catalogoTarifasPrompt}
- Políticas de anticipo / abono:
  * Valor general configurado de anticipo: ${montoAbono.toLocaleString('es-CO')} COP.
  * Si el servicio solicitado vale menos que el anticipo (ej: $16.000 o $6.000), el abono requerido es únicamente el valor total del servicio (nunca se cobra de más).
  * ${exigeAnticipo ? 'Actualmente el anticipo está activado para apartar cita.' : 'En temporada regular el anticipo general puede estar desactivado (se cancela en el spa).'}
  * REGLA ESTRICTA DE DICIEMBRE (TEMPORADA ALTA): Si la cita es para cualquier fecha del mes de Diciembre, el anticipo es SIEMPRE OBLIGATORIO para apartar y congelar el cupo, incluso si el check general de anticipo esté desactivado. Si una persona reagenda de otro mes a diciembre, debe abonar el anticipo para confirmar.
- Medios de pago oficiales de transferencia:
${formatearCuentasRecaudoMensaje(complejo)}
  Y también efectivo en el spa.
- Domicilios: NO realizamos servicio a domicilio. Todo es en nuestras instalaciones por bioseguridad y esterilización.
- Especialistas / Manicuristas: Nuestro equipo de profesionales está conformado por Lili, Jhoana y Manuela (nunca las llames "Manicurista 1", "Manicurista 2" ni "Manicurista 3"). La clienta puede elegir su especialista favorita directamente en la web.
- Atención a hombres y niñas: ¡Sí atendemos caballeros y niñas!
${
  contextoClienta && contextoClienta.citasActivas.length > 0
    ? `\nCONTEXTO REAL DE ESTA CLIENTA (YA TIENE CITA AGENDADA EN EL SISTEMA):
- Nombre registrado: ${contextoClienta.nombre || 'Clienta'}
- Próximas citas activas:
${contextoClienta.citasActivas
  .slice(0, 3)
  .map((c, idx) => {
    const estadoTxt = c.estado === 'confirmada' ? 'CONFIRMADA' : `PENDIENTE DE ABONO ($${c.anticipoRequerido.toLocaleString('es-CO')} COP)`;
    const saldoSpa =
      c.estado === 'confirmada' && c.anticipoRequerido > 0
        ? Math.max(0, c.valorTotal - c.anticipoRequerido)
        : c.valorTotal;
    const faltanMs = c.fechaInicioIso ? new Date(c.fechaInicioIso).getTime() - Date.now() : Infinity;
    const puedeReagendarWeb = faltanMs >= 6 * 60 * 60 * 1000;
    const infoReagendar = puedeReagendarWeb
      ? `Link directo reagendar: ${baseUrl}/?reagendar=${c.id}&tel=${contextoClienta.telefonoLimpio}`
      : `Reagendamiento web BLOQUEADO (faltan menos de 6 horas para la cita; NO le envíes link de reagendamiento, indícale que desde el portal se requieren mínimo 6 horas de anticipación y que escriba *ASESOR* si necesita ayuda urgente)`;
    return `  ${idx + 1}. ${c.fechaLegible} de ${c.horaInicio} a ${c.horaFin} | Servicio: ${c.servicio} | Especialista: ${c.especialista} | Estado: ${estadoTxt} | Total: $${c.valorTotal.toLocaleString('es-CO')} COP | Saldo aprox en spa: $${saldoSpa.toLocaleString('es-CO')} COP | ${infoReagendar}`;
  })
  .join('\n')}
- INSTRUCCIÓN CLAVE DE CONTEXTO: Esta clienta YA tiene cita agendada. NO le des la bienvenida genérica ni le envíes el link general de agendar a menos que ella pida explícitamente agendar otra cita adicional. Responde directamente usando los datos reales de su cita (fecha, hora, especialista, servicio, saldo, o enlace de reagendamiento si desea cambiarla). Si pide ajuste manual (como agregar un diseño complejo o cambiar de especialista sin reagendar) o reporta cualquier inconsistencia, queja, problema o reclamo, inicia tu respuesta EXACTAMENTE con [DERIVAR_ASESOR] y dile con empatía que de inmediato pasas su caso a nuestra encargada por este mismo chat (NO le pidas que escriba *ASESOR*).\n`
    : ''
}
${
  historialReciente.length > 0
    ? `\nHISTORIAL RECIENTE DE ESTA CONVERSACIÓN (OBLIGATORIO MANTENER CONTINUIDAD — NO REPITAS OPCIONES QUE YA DESCARTÓ NI VUELVAS A SALUDAR):
${historialReciente.map((h) => `- ${h.rol === 'clienta' ? 'Clienta' : 'Tú (Bot)'}: "${h.texto}"`).join('\n')}
- REGLA DE CONTEXTO: Interpreta el mensaje actual de la clienta como continuación directa de este historial (ej. si antes dijo "Semipermanente" y ahora dice "Manos", respóndele ÚNICAMENTE por Semipermanente en manos sin listar otros servicios de manos).\n`
    : ''
}
MENSAJE ACTUAL DEL CLIENTE:
"${pregunta}"

REGLAS ESTRICTAS DE SEGURIDAD Y CERO ALUCINACIÓN (PROHIBIDO INVENTAR):
1. SERVICIOS NO INCLUIDOS: No prestamos servicios ajenos a uñas (NO hacemos pestañas, cejas, depilación, masajes corporales, peluquería, tintes, peinados ni cortes de cabello). Si preguntan por cualquiera de estos u otros servicios ajenos, aclárales con amor que no los ofrecemos porque somos un spa especializado 100% exclusivo en el cuidado y embellecimiento de uñas.
2. LO QUE NO SEPAS O NO ESTÉ AQUÍ, NO LO INVENTES: Si el cliente pregunta por promociones no oficiales (como 2x1 o descuentos especiales), venta de esmaltes al por mayor, cursos, convenios o cualquier tema del que no tengas certeza en esta ficha técnica, NUNCA inventes precios, condiciones ni respuestas al azar. Di amablemente que no dispones de esa información y sugiérele escribir la palabra *ASESOR* para que nuestra encargada le responda personalmente al WhatsApp ${complejo.telefono_whatsapp || ''}.
3. PREGUNTAS FUERA DE CONTEXTO: Si preguntan sobre temas totalmente ajenos al negocio (política, cultura general, etc.), responde amablemente que eres la recepcionista virtual de JL Mímate Nails Spa y que estás para asesorarle en servicios de uñas y citas.
4. NO CONFIRMAR CITAS EN EL CHAT: No inventes que ya le apartaste o modificaste la cita en el chat, y PROHIBIDO preguntar "¿qué servicio deseas realizarte?" o "¿te gustaría agendar?" como si pudieras agendarle por aquí. Recuerda que las citas se reservan directamente en nuestra agenda web.${yaTieneLink || (contextoClienta && contextoClienta.citasActivas.length > 0) ? ` Ya le enviaste el enlace antes: NO repitas el mensaje largo de bienvenida; solo recuérdale en 1 frase que puede elegir su servicio y especialista tocando el enlace de arriba (y compártelo de nuevo únicamente si expresa que solo quiere agendar o pide el link: ${baseUrl}).` : ` Guía siempre a la clienta a revisar disponibilidad real y reservar en: ${baseUrl}`}
5. FORMATO, DURACIONES, HORAS Y CONTINUIDAD (OBLIGATORIO):
   - ${yaTieneLink ? 'CONVERSACIÓN YA INICIADA (PROHIBIDO VOLVER A SALUDAR): Ya saludaste a la clienta antes. PROHIBIDO iniciar con "Hola", "¡Hola!", "Buenos días", "Buenas tardes" ni repetir frases de relleno como "instalaciones climatizadas" o "protocolos de bioseguridad". Ve directo a responder con tono cálido (ej: "¡Claro que sí hermosa!", "Con mucho gusto reina", "Perfecto", "Sí, ...").' : 'Usa un tono cálido y cercano con emojis sutiles (💅🌸✨).'}
   - Si preguntan precio o duración, indícalo exactamente expresando siempre la duración en minutos (ej: 60 min, 90 min, 120 min).
   - Escribe SIEMPRE todas las horas en formato 12 horas con "am" y "pm" (ej: 9:30 am, 3:30 pm); NUNCA uses formato 24 horas.
   - Usa formato de WhatsApp (*negrita* con un solo asterisco, nunca **doble asterisco** ni viñetas "*   ") y responde en máximo 2 a 3 oraciones cortas.
6. QUEJAS, RECLAMOS, PROBLEMAS O INCONSISTENCIAS (DERIVACIÓN INMEDIATA): Si detectas que la clienta expresa cualquier queja, reclamo, inconformidad, problema con un servicio/garantía o inconsistencia con su cita, horario, especialista o pago/abono, inicia tu respuesta EXACTAMENTE con la etiqueta [DERIVAR_ASESOR] al comienzo del texto y responde con empatía explicando que ya mismo pasamos su caso a nuestra encargada para darle solución oportuna (PROHIBIDO pedirle que escriba *ASESOR*).`;

    // Modelos de cuota gratuita alta (500 RPD / 15 RPM cada uno), separados del principal de comprobantes
    const modeloChatConfig = process.env.GEMINI_CHAT_MODEL?.trim();
    const modelosDisponibles = Array.from(
      new Set(
        modeloChatConfig
          ? [modeloChatConfig, 'gemini-3.1-flash-lite']
          : ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']
      )
    ).slice(0, 2);

    for (const modelo of modelosDisponibles) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${apiKey}`;
        const thinkingCfg = modelo.includes('gemini-4')
          ? { thinkingConfig: { thinkingLevel: 'LOW' } }
          : (modelo.includes('gemini-3') || modelo.includes('gemini-2.5'))
          ? { thinkingConfig: { thinkingBudget: 0 } }
          : {};
        const res = await axios.post(
          endpoint,
          {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.3,
              maxOutputTokens: modelo.includes('gemini-4') ? 2048 : 1000,
              ...thinkingCfg,
            },
          },
          { timeout: 10000 }
        );

        const parts = res.data?.candidates?.[0]?.content?.parts || [];
        const respuesta =
          parts.find((p: any) => !p?.thought && typeof p?.text === 'string')?.text ||
          parts[0]?.text;
        if (respuesta) {
          let textoLimpio = normalizarHorasTextoA12h(respuesta.trim())
            .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
            .replace(/^\*\s{2,}/gm, '• ');

          // Salvaguarda anti-saludo repetido cuando la conversación ya está en curso
          if (yaTieneLink) {
            const sinSaludo = textoLimpio.replace(
              /^(?:\[DERIVAR_ASESOR\]\s*)?(?:¡\s*)?(?:hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches)(?:[\s,]+(?:hermosa|reina|linda|bella|amiga|querida))?[!.,:\s🌸✨💅💕]*/i,
              (match) => (match.toUpperCase().includes('[DERIVAR_ASESOR]') ? '[DERIVAR_ASESOR] ' : '')
            ).trim();
            if (sinSaludo.length >= 15) {
              textoLimpio = sinSaludo.replace(/^(\[DERIVAR_ASESOR\]\s*)?([a-záéíóúñ])/, (_, tag, ch) => `${tag || ''}${ch.toUpperCase()}`);
            }
          }
          return textoLimpio;
        }
      } catch (e: any) {
        // Fallback al siguiente modelo
      }
    }

    return null;
  }

  /**
   * Motor local de respuestas naturales (Fallback cuando no hay conexión a Gemini o respuesta inmediata)
   */
  private static generarRespuestaPorReglas(
    preguntaOriginal: string,
    complejo: Complejo,
    yaTieneLink: boolean = false,
    contextoClienta?: ContextoClientaCitas
  ): string {
    const t = preguntaOriginal.toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const baseUrl = process.env.FRONTEND_URL || 'https://mimate-nails-spa.vercel.app';
    const tieneCitasActivas = Boolean(contextoClienta && contextoClienta.citasActivas.length > 0);
    const pie = yaTieneLink || tieneCitasActivas ? '' : `\n\n📅 *Puedes elegir tu horario y agendar directamente aquí:*\n👉 ${baseUrl}`;
    const info = this.getConocimientoComplejo(complejo);
    const apertura = formatearHora12h(complejo.hora_apertura, '9:30 am');
    const cierre = formatearHora12h(complejo.hora_cierre, '5:30 pm');
    const direccion = complejo.direccion || 'Calle 66 bis #26-57, Cuba, Pereira';
    const exigeAnticipo = Number(complejo.porcentaje_anticipo_minimo) > 0;
    const montoAbono = getMontoAnticipoFijo(complejo);

    // 1. Consultas por UBICACIÓN / DIRECCIÓN / CÓMO LLEGAR
    if (
      t.includes('donde') ||
      t.includes('ubicacion') ||
      t.includes('ubicados') ||
      t.includes('ubicadas') ||
      t.includes('direccion') ||
      t.includes('llegar') ||
      t.includes('queda') ||
      t.includes('quedan') ||
      t.includes('barrio') ||
      t.includes('sector') ||
      t.includes('mapa') ||
      t.includes('maps')
    ) {
      return (
        `📍 *Ubicación de ${complejo.nombre}:*\n\n` +
        `Estamos ubicados en *${direccion}* (Sector Cuba, Pereira, Risaralda) 🌸.\n\n` +
        `🗺️ *Ver ubicación en Google Maps:*\nhttps://maps.app.goo.gl/KdSvqi1b2iAe5xgg8\n\n` +
        `⏰ Atendemos de Lunes a Sábado de *${apertura}* a *${cierre}*.` +
        pie
      );
    }

    // 2. Consultas por DOMICILIOS
    if (t.includes('domicilio') || t.includes('casa') || t.includes('van a')) {
      return (
        `🌸 ¡Hola hermosa! Te contamos que todos nuestros servicios se realizan únicamente en nuestras instalaciones en *${direccion}* (Cuba, Pereira), ya que contamos con equipos de esterilización, lámparas profesionales y mobiliario spa para garantizarte un resultado perfecto y 100% bioseguro 💅✨.` +
        pie
      );
    }

    // 3. Consultas por PARQUEADERO
    if (t.includes('parqueadero') || t.includes('estacionamiento') || t.includes('parquear') || t.includes('carro') || t.includes('moto')) {
      return `🚗 *Parqueadero en ${complejo.nombre}:*\n${info.parqueadero}` + pie;
    }

    // 4. Consultas por HORARIOS DE ATENCIÓN
    if (
      (t.includes('horario') || t.includes('hora') || t.includes('abren') || t.includes('cierran') || t.includes('atienden') || t.includes('trabajan') || t.includes('domingo') || t.includes('festivo')) &&
      !t.includes('cuanto dura') &&
      !t.includes('cuanto demora')
    ) {
      return (
        `⏰ *Horario de Atención - ${complejo.nombre}:*\n\n` +
        `Atendemos de *Lunes a Sábado de ${apertura} a ${cierre}* en *${direccion}* 🌸.\n` +
        `✨ *Nota especial de Diciembre:* ¡En todos los diciembres los domingos sí están habilitados y trabajamos para consentirte! 💕\n\n` +
        `En nuestro enlace de agenda puedes ver en tiempo real qué turnos están libres hoy o en los próximos días con cada manicurista.` +
        pie
      );
    }

    // 5. Consultas por ABONO / ANTICIPO / MEDIOS DE PAGO
    if (
      t.includes('abono') ||
      t.includes('anticipo') ||
      t.includes('nequi') ||
      t.includes('bancolombia') ||
      t.includes('daviplata') ||
      t.includes('efectivo') ||
      t.includes('tarjeta') ||
      t.includes('medio de pago') ||
      t.includes('medios de pago') ||
      t.includes('como pago') ||
      t.includes('como se paga') ||
      t.includes('pagar')
    ) {
      const cuentasMsg = formatearCuentasRecaudoMensaje(complejo);
      return (
        `💳 *Medios de Pago y Política de Abono:*\n\n` +
        (exigeAnticipo
          ? `• Para asegurar tu cita se solicita un *abono fijo de $${montoAbono.toLocaleString('es-CO')} COP* (si el servicio elegido cuesta menos que el abono, solo transfieres el valor del servicio).\n` +
            `• El saldo restante lo pagas directamente en el spa al finalizar tu atención.\n` +
            `• *Cuentas oficiales de recaudo:*\n${cuentasMsg}\n` +
            `• También recibimos efectivo y transferencia en el local 💕.`
          : `• Puedes pagar en efectivo o transferencia directamente en el spa 💕.\n` +
            `• *Cuentas oficiales de recaudo:*\n${cuentasMsg}\n` +
            `• *Nota de temporada:* Para todas las citas del mes de *diciembre* sí se solicita un abono fijo de *$${montoAbono.toLocaleString('es-CO')} COP* para asegurar el cupo.`) +
        pie
      );
    }

    // 6. Consultas por SERVICIOS ESPECÍFICOS (Acrílico, Polygel, Semipermanente, Rubber, Dipping, Press On, Tradicional, Hombre, Retiro)
    const hoyColReglas = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
    const usarTarifaDic = hoyColReglas >= '2026-12-01' || t.includes('diciembre') || /\bdic\b/.test(t);
    const notaCambioDic = !usarTarifaDic
      ? `\n\n📌 _Nota: Para citas a partir del 1 de diciembre aplican las nuevas tarifas de temporada._`
      : '';

    const preguntaAcrilico = t.includes('acrilic') || t.includes('esculpid') || t.includes('barrido') || t.includes('polygel') || /\bpoly\b/.test(t);
    const preguntaSemi = t.includes('semi');
    const preguntaRubber = t.includes('rubber') || t.includes('ruber') || t.includes('dipping') || t.includes('press');
    const preguntaTradicional = t.includes('tradicional') || t.includes('normal') || t.includes('sencill');
    const preguntaHombre = t.includes('hombre') || t.includes('caballero') || t.includes('masculino');
    const preguntaRetiro = t.includes('retiro') || t.includes('retirar') || t.includes('quitar');

    if (preguntaAcrilico && !preguntaSemi && !preguntaRubber) {
      return (
        `💅 *Uñas Acrílicas Esculpidas y Polygel en ${complejo.nombre}:*\n\n` +
        `• *Acrílico esculpido completo:* ${usarTarifaDic ? '$95.000' : '$90.000'} (120 min)\n` +
        `• *Polygel:* ${usarTarifaDic ? '$95.000' : '$90.000'} (120 min)\n` +
        `• *Barrido en acrílico:* ${usarTarifaDic ? '$75.000' : '$65.000'} (120 min)\n` +
        `• *Retoque de acrílico:* ${usarTarifaDic ? '$70.000' : '$65.000'} (120 min)\n` +
        `• *Retiro:* $10.000 (60 min)\n` +
        `• *Reparación de 1 uña:* ${usarTarifaDic ? '$7.000' : '$6.000'} (20 min)` +
        notaCambioDic +
        pie
      );
    }

    if (preguntaSemi && !preguntaAcrilico && !preguntaRubber) {
      return (
        `✨ *Esmaltado Semipermanente en ${complejo.nombre}:*\n\n` +
        `• *Semipermanente manos:* ${usarTarifaDic ? '$48.000' : '$43.000'} (90 min)\n` +
        `• *Semipermanente pies:* ${usarTarifaDic ? '$43.000' : '$38.000'} (80 min)\n` +
        `• *Combo Semipermanente Manos y Pies:* ${usarTarifaDic ? '$80.000' : '$75.000'} (150 min)\n` +
        `• *Semipermanente hombre:* $25.000 (60 min)\n` +
        `• *Retiro de semipermanente:* ${usarTarifaDic ? '$8.000' : '$6.000'} (15 min)` +
        notaCambioDic +
        pie
      );
    }

    if (preguntaRubber && !preguntaAcrilico && !preguntaSemi) {
      return (
        `🌸 *Base Rubber, Dipping y Press On en ${complejo.nombre}:*\n\n` +
        `• *Base Rubber (nivelación):* ${usarTarifaDic ? '$60.000' : '$55.000'} (90 min)\n` +
        `• *Dipping System:* $55.000 (90 min)\n` +
        `• *Uñas Press On:* ${usarTarifaDic ? '$70.000' : '$65.000'} (120 min)\n` +
        `• *Retoque Press On:* ${usarTarifaDic ? '$55.000' : '$50.000'} (90 min)` +
        notaCambioDic +
        pie
      );
    }

    if (preguntaHombre) {
      return (
        `🤵 *Servicios para Caballero en ${complejo.nombre}:*\n\n` +
        `• *Manos hombre tradicional:* ${usarTarifaDic ? '$15.000' : '$14.000'} (60 min)\n` +
        `• *Pies hombre tradicional:* ${usarTarifaDic ? '$17.000' : '$14.000'} (60 min)\n` +
        `• *Semipermanente hombre:* $25.000 (60 min)` +
        notaCambioDic +
        pie
      );
    }

    if (preguntaRetiro) {
      return (
        `💅 *Servicios de Retiro Seguro en ${complejo.nombre}:*\n\n` +
        `• *Retiro de semipermanente:* ${usarTarifaDic ? '$8.000' : '$6.000'} (15 min)\n` +
        `• *Retiro de acrílico / sistemas:* $10.000 (60 min)` +
        notaCambioDic +
        pie
      );
    }

    if (preguntaTradicional) {
      return (
        `🌸 *Manicure y Pedicure Tradicional en ${complejo.nombre}:*\n\n` +
        `• *Manos tradicional:* ${usarTarifaDic ? '$18.000' : '$16.000'} (60 min)\n` +
        `• *Pies tradicional:* ${usarTarifaDic ? '$22.000' : '$20.000'} (60 min)\n` +
        `• *Combo Manos y Pies tradicional:* ${usarTarifaDic ? '$40.000' : '$35.000'} (120 min)\n` +
        `• *Manos hombre:* ${usarTarifaDic ? '$15.000' : '$14.000'} (60 min) | *Pies hombre:* ${usarTarifaDic ? '$17.000' : '$14.000'} (60 min)` +
        notaCambioDic +
        pie
      );
    }

    // 7. Consultas generales de PRECIOS / CATÁLOGO / SERVICIOS / DURACIÓN
    if (
      t.includes('precio') ||
      t.includes('cuanto') ||
      t.includes('valor') ||
      t.includes('vale') ||
      t.includes('cuesta') ||
      t.includes('servicio') ||
      t.includes('catalogo') ||
      t.includes('unas') ||
      t.includes('uñas') ||
      t.includes('manicur') ||
      t.includes('pedicur') ||
      t.includes('manos') ||
      t.includes('pies') ||
      t.includes('dura') ||
      t.includes('demora')
    ) {
      return (
        `💅 *Lista Oficial de Servicios y Precios${usarTarifaDic ? ' (Tarifa Diciembre)' : ''} - ${complejo.nombre}:*\n\n` +
        `🌸 *Tradicional:*\n` +
        `• Manos: *${usarTarifaDic ? '$18.000' : '$16.000'}* (60 min) | Pies: *${usarTarifaDic ? '$22.000' : '$20.000'}* (60 min)\n` +
        `• Manos y Pies: *${usarTarifaDic ? '$40.000' : '$35.000'}* (120 min)\n` +
        `• Manos Hombre: *${usarTarifaDic ? '$15.000' : '$14.000'}* (60 min) | Pies Hombre: *${usarTarifaDic ? '$17.000' : '$14.000'}* (60 min)\n\n` +
        `✨ *Rubber / Dipping / Press On:*\n` +
        `• Base Rubber: *${usarTarifaDic ? '$60.000' : '$55.000'}* (90 min) | Dipping: *$55.000* (90 min)\n` +
        `• Press On: *${usarTarifaDic ? '$70.000' : '$65.000'}* (120 min) | Retoque Press: *${usarTarifaDic ? '$55.000' : '$50.000'}* (90 min)\n\n` +
        `💖 *Semipermanente:*\n` +
        `• Semipermanente manos: *${usarTarifaDic ? '$48.000' : '$43.000'}* (90 min)\n` +
        `• Semi pies: *${usarTarifaDic ? '$43.000' : '$38.000'}* (80 min) | Semi Manos y Pies: *${usarTarifaDic ? '$80.000' : '$75.000'}* (150 min)\n` +
        `• Semi hombre: *$25.000* (60 min) | Retiro semi: *${usarTarifaDic ? '$8.000' : '$6.000'}* (15 min)\n\n` +
        `💎 *Acrílico Esculpido y Polygel:*\n` +
        `• Acrílico esculpido: *${usarTarifaDic ? '$95.000' : '$90.000'}* (120 min) | Polygel: *${usarTarifaDic ? '$95.000' : '$90.000'}* (120 min)\n` +
        `• Barrido: *${usarTarifaDic ? '$75.000' : '$65.000'}* (120 min) | Retoque: *${usarTarifaDic ? '$70.000' : '$65.000'}* (120 min)\n` +
        `• Retiro: *$10.000* (60 min) | Reparación uña: *${usarTarifaDic ? '$7.000' : '$6.000'}* (20 min)` +
        notaCambioDic +
        pie
      );
    }

    // 8. Respuesta natural general para cualquier otra duda (ej. agradecimientos, dudas de cómo usar el link, etc.)
    if (t.includes('gracias') || t.includes('listo') || t.includes('ok') || t.includes('vale') || t.includes('perfecto') || t.includes('bueno')) {
      return (
        `🌸 ¡Con muchísimo gusto reina! Estamos para consentirte en *${complejo.nombre}* 💕.\n\n` +
        `Si tienes cualquier otra pregunta sobre nuestros servicios, precios o ubicación, escríbeme con confianza. ¡Te esperamos! 💅✨` +
        pie
      );
    }

    if (tieneCitasActivas && contextoClienta) {
      const proxima = contextoClienta.citasActivas[0];
      const nombreSaludo = contextoClienta.nombre ? ` ${contextoClienta.nombre}` : ' reina';
      return (
        `🌸 ¡Hola${nombreSaludo}! 💕 Veo que tienes tu cita de *${proxima.servicio}* el *${proxima.fechaLegible}* a las *${proxima.horaInicio}* con *${proxima.especialista}*.\n\n` +
        `Cuéntanos en qué te podemos ayudar con tu cita o servicio, y si prefieres hablar directamente con una encargada escribe *ASESOR* 💅✨`
      );
    }

    return (
      `🌸 *¡Hola reina! Estamos para ayudarte en ${complejo.nombre}* 💕\n\n` +
      `• 📍 *Dirección:* ${direccion} (Lunes a Sábado de ${apertura} a ${cierre})\n` +
      `• 💅 *Servicios:* Uñas acrílicas esculpidas / Polygel (${usarTarifaDic ? '$95.000' : '$90.000'}), Base Rubber (${usarTarifaDic ? '$60.000' : '$55.000'}), Semipermanente (${usarTarifaDic ? '$48.000' : '$43.000'}), Tradicional manos y pies (${usarTarifaDic ? '$40.000' : '$35.000'}) y más.\n` +
      `• 💬 Si necesitas hablar con una encargada, escribe *ASESOR*.` +
      pie
    );
  }
}

