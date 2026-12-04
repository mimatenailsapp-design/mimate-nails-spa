-- ==============================================================================
-- Migración 001: Tabla wa_sesiones para persistir estado de conversación
-- y silencio temporal de atención humana (Fase 0 - JL Mímate Nails Spa)
--
-- Reversible: DROP TABLE IF EXISTS wa_sesiones;
-- No modifica ni elimina ninguna tabla o dato existente.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS wa_sesiones (
    telefono VARCHAR(32) PRIMARY KEY,
    paso VARCHAR(40) NOT NULL DEFAULT 'INICIO',
    complejo_id UUID,
    reserva_id UUID,
    link_enviado BOOLEAN NOT NULL DEFAULT false,
    link_enviado_at BIGINT,
    silenciado_hasta BIGINT,
    datos_json JSONB,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wa_sesiones_actualizado_en
    ON wa_sesiones (actualizado_en);

-- RLS activado sin políticas públicas: solo el backend (service_role) accede a sesiones
ALTER TABLE wa_sesiones ENABLE ROW LEVEL SECURITY;
