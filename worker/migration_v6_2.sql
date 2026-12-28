-- =========================================================
-- PRESTAFÁCIL SAAS v6.2 — MIGRACIÓN SEGURA (PIN + PAPELERA)
-- Ejecutar una sola vez sobre una base D1 existente (v4/v5/v6)
-- =========================================================

-- 1. Seguridad de PIN de 4 dígitos (siempre hasheado con PBKDF2, nunca en claro)
ALTER TABLE users ADD COLUMN pin_hash TEXT;
ALTER TABLE users ADD COLUMN pin_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN pin_locked_until INTEGER;
ALTER TABLE users ADD COLUMN pin_updated_at INTEGER;

-- 2. Papelera de recuperación (soft-delete con trazabilidad)
ALTER TABLE clients ADD COLUMN deleted_at INTEGER;
ALTER TABLE clients ADD COLUMN deleted_by TEXT;

ALTER TABLE loans ADD COLUMN deleted_at INTEGER;
ALTER TABLE loans ADD COLUMN deleted_by TEXT;

-- 3. Tabla de idempotencia (en caso de venir de v4/v5 sin migration_v6.sql)
CREATE TABLE IF NOT EXISTS mutations (
  company_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, mutation_id)
);

CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  collector_id TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  visit_time TEXT NOT NULL,
  note TEXT,
  mutation_id TEXT,
  created_at INTEGER NOT NULL
);

-- 4. Índices de rendimiento multi-tenant y papelera
CREATE INDEX IF NOT EXISTS idx_clients_deleted ON clients(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_deleted ON loans(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_payments_collector_date ON payments(company_id, collector_id, paid_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mutation ON payments(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_visits_company ON visits(company_id, created_at);
