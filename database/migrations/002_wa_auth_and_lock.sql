-- ==============================================================================
-- Migración 002: Tablas wa_auth_keys y wa_instance_lock
-- (Fase 1 - Estabilidad de Baileys en JL Mímate Nails Spa)
--
-- 100% aditiva y reversible. NO modifica ni elimina complejos.whatsapp_token
-- ni ninguna otra tabla o dato existente.
--
-- Rollback:
--   DROP TABLE IF EXISTS wa_auth_keys;
--   DROP TABLE IF EXISTS wa_instance_lock;
-- ==============================================================================

-- 1. Llaves de autenticación Signal / Baileys (reemplaza disco efímero + blob JSON)
CREATE TABLE IF NOT EXISTS wa_auth_keys (
    session_id VARCHAR(64) NOT NULL DEFAULT 'primary',
    key_type VARCHAR(64) NOT NULL,
    key_id VARCHAR(255) NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (session_id, key_type, key_id)
);

CREATE INDEX IF NOT EXISTS idx_wa_auth_keys_session_type
    ON wa_auth_keys (session_id, key_type);

ALTER TABLE wa_auth_keys ENABLE ROW LEVEL SECURITY;

-- 2. Candado (lease) de instancia única para evitar 2 sockets simultáneos (error 440)
CREATE TABLE IF NOT EXISTS wa_instance_lock (
    lock_key VARCHAR(64) PRIMARY KEY,
    owner_id VARCHAR(128) NOT NULL,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE wa_instance_lock ENABLE ROW LEVEL SECURITY;
