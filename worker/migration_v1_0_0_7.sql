-- =========================================================
-- PRESTAFÁCIL MIGRACIÓN v1.1.0 (desde v1.0.0.6+)
-- 1. Crea tablas GPS faltantes en migraciones previas con FK
-- 2. Añade columnas de protección contra fuerza bruta en login y sync monotonic
-- 3. Elimina tabla obsoleta cash_closures (Cuadre de Caja)
-- 4. Crea índices críticos de rendimiento y unicidad
-- =========================================================

-- Tablas GPS faltantes en migraciones previas
CREATE TABLE IF NOT EXISTS live_tracking_requests (
  company_id TEXT PRIMARY KEY,
  requested_until INTEGER NOT NULL,
  requested_by TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS company_gps_settings (
  company_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'workhours',
  work_start TEXT NOT NULL DEFAULT '07:00',
  work_end TEXT NOT NULL DEFAULT '20:00',
  retention_days INTEGER NOT NULL DEFAULT 2,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

-- Columnas de seguridad login y sync incremental confiable
-- (Si ya existen, omitir la sentencia correspondiente en D1)
ALTER TABLE users ADD COLUMN login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN login_locked_until INTEGER;
ALTER TABLE companies ADD COLUMN last_mutation_at INTEGER DEFAULT 0;

-- Eliminación definitiva de Cuadre de Caja (cash_closures)
DROP INDEX IF EXISTS idx_closures_company_date;
DROP TABLE IF EXISTS cash_closures;

-- Índices de rendimiento y unicidad faltantes
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_company_dni_uniq ON clients(company_id, dni) WHERE dni IS NOT NULL AND dni != '' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_clients_company_updated ON clients(company_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_loans_status_app_del ON loans(status, approval_status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_company_start_del ON loans(company_id, start_date, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_company_created ON loans(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_paid_date ON payments(paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_company_created ON payments(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_visits_loan ON visits(company_id, loan_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_mutation ON visits(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_loc_history_company_time ON collector_location_history(company_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_expenses_company_created ON expenses(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_company_action_created ON audit_logs(company_id, action, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
