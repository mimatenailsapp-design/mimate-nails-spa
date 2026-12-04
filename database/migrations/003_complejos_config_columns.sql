-- ==============================================================================
-- Migración 003: Columnas propias de configuración de anticipo y llave en complejos
-- (Fase 2 - Limpieza de código heredado en JL Mímate Nails Spa)
--
-- 100% aditiva y reversible. NO borra whatsapp_phone_number_id ni whatsapp_token.
-- Ejecutar en el SQL Editor de Supabase ANTES de desplegar la Fase 2.
--
-- Rollback opcional:
--   ALTER TABLE complejos DROP COLUMN IF EXISTS llave_pago;
-- ==============================================================================

ALTER TABLE complejos
    ADD COLUMN IF NOT EXISTS monto_anticipo_fijo NUMERIC(10, 2) DEFAULT 20000.00,
    ADD COLUMN IF NOT EXISTS llave_pago VARCHAR(100) DEFAULT '';

-- Backfill seguro desde el JSON histórico guardado en whatsapp_phone_number_id
UPDATE complejos
SET
    monto_anticipo_fijo = COALESCE(
        NULLIF((whatsapp_phone_number_id::jsonb ->> 'monto')::numeric, 0),
        monto_anticipo_fijo,
        20000.00
    ),
    llave_pago = COALESCE(
        NULLIF(TRIM(whatsapp_phone_number_id::jsonb ->> 'llave'), ''),
        llave_pago,
        ''
    )
WHERE whatsapp_phone_number_id IS NOT NULL
  AND TRIM(whatsapp_phone_number_id) LIKE '{%';

-- ==============================================================================
-- OPCIONAL (ejecutar manualmente SOLO tras 7+ días estables con wa_auth_keys):
--   UPDATE complejos SET whatsapp_token = NULL WHERE slug = 'mimate-nails';
-- ==============================================================================
