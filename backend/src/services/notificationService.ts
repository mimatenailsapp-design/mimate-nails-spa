/**
 * Despachador desacoplado de notificaciones y mapeo de identidades WhatsApp.
 * Rompe la dependencia circular `BookingService <-> BaileysService`:
 * - `BaileysService` registra sus handlers al inicializar.
 * - `BookingService` (y otros servicios de dominio) solo importan `NotificationService`.
 */
export interface WhatsAppDispatcher {
  sendDirectMessage: (
    telefono: string,
    mensaje: string,
    botones?: Array<{ id: string; title: string }>
  ) => Promise<boolean>;
  registerLidMapping: (lid: string, phone: string) => void;
}

export class NotificationService {
  private static dispatcher: WhatsAppDispatcher | null = null;

  public static registerDispatcher(dispatcher: WhatsAppDispatcher): void {
    this.dispatcher = dispatcher;
  }

  public static async sendDirectMessage(
    telefono: string,
    mensaje: string,
    botones?: Array<{ id: string; title: string }>
  ): Promise<boolean> {
    if (!this.dispatcher) {
      console.warn('[NotificationService] No hay dispatcher de WhatsApp registrado aún.');
      return false;
    }
    return this.dispatcher.sendDirectMessage(telefono, mensaje, botones);
  }

  public static registerLidMapping(lid: string, phone: string): void {
    if (!lid || !phone) return;
    this.dispatcher?.registerLidMapping(lid, phone);
  }
}
