-- =========================================================
-- PRESTAFÁCIL SAAS v1.1.0 — ESQUEMA MULTI-TENANT ESTRICTO (D1)
-- Aislamiento por company_id, FKs, CHECKs, índices completos
-- (cash_closures / Cuadre de Caja eliminado)
-- =========================================================

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  max_collectors INTEGER NOT NULL DEFAULT 10 CHECK (max_collectors >= 1),
  storage_limit_mb INTEGER NOT NULL DEFAULT 500 CHECK (storage_limit_mb >= 50),
  city TEXT DEFAULT 'Lima',
  city_lat REAL,
  city_lng REAL,
  last_mutation_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  company_id TEXT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin', 'collector')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  pin_hash TEXT,
  pin_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until INTEGER,
  pin_updated_at INTEGER,
  login_attempts INTEGER NOT NULL DEFAULT 0,
  login_locked_until INTEGER,
  password_updated_at INTEGER,
  max_auto_loan_amount REAL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  CHECK ((role = 'superadmin' AND company_id IS NULL) OR (role IN ('admin', 'collector') AND company_id IS NOT NULL)),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin', 'collector')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  assigned_collector_id TEXT,
  dni TEXT,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  lat REAL,
  lng REAL,
  notes TEXT,
  is_blacklisted INTEGER NOT NULL DEFAULT 0 CHECK (is_blacklisted IN (0, 1)),
  blacklist_reason TEXT,
  blacklisted_at INTEGER,
  deleted_at INTEGER,
  deleted_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (assigned_collector_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS loans (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  principal REAL NOT NULL CHECK (principal > 0),
  interest REAL NOT NULL CHECK (interest >= 0 AND interest <= 300),
  total REAL NOT NULL CHECK (total > 0),
  daily_quota REAL NOT NULL CHECK (daily_quota > 0),
  paid_amount REAL NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  start_date TEXT NOT NULL,
  schedule_json TEXT,
  status TEXT NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'pagado', 'refinanciado')),
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('approved', 'pending', 'rejected')),
  approved_by TEXT,
  approved_at INTEGER,
  deleted_at INTEGER,
  deleted_by TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (client_id) REFERENCES clients(id)
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  collector_id TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL CHECK (method IN ('Efectivo', 'Yape', 'Plin')),
  note TEXT,
  paid_date TEXT NOT NULL,
  paid_time TEXT NOT NULL,
  mutation_id TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (loan_id) REFERENCES loans(id),
  FOREIGN KEY (client_id) REFERENCES clients(id),
  FOREIGN KEY (collector_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  field_name TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  uploaded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (client_id) REFERENCES clients(id),
  FOREIGN KEY (uploaded_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS collector_locations (
  user_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  category TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  note TEXT,
  expense_date TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  company_id TEXT,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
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
  reason TEXT,
  promise_date TEXT,
  mutation_id TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (client_id) REFERENCES clients(id),
  FOREIGN KEY (collector_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS mutations (
  company_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, mutation_id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS collector_location_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,
  recorded_date TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  idempotency_key TEXT,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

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

-- Índices de aislamiento multi-tenant, unicidad, rendimiento global y retención GPS
CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_company ON sessions(company_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_clients_company ON clients(company_id);
CREATE INDEX IF NOT EXISTS idx_clients_company_dni ON clients(company_id, dni);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_company_dni_uniq ON clients(company_id, dni) WHERE dni IS NOT NULL AND dni != '' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_clients_company_phone ON clients(company_id, phone);
CREATE INDEX IF NOT EXISTS idx_clients_collector ON clients(company_id, assigned_collector_id);
CREATE INDEX IF NOT EXISTS idx_clients_comp_col_del ON clients(company_id, assigned_collector_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_clients_deleted ON clients(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_clients_company_updated ON clients(company_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_loans_company ON loans(company_id);
CREATE INDEX IF NOT EXISTS idx_loans_client ON loans(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_loans_comp_status_del ON loans(company_id, status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_status_app_del ON loans(status, approval_status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_comp_approval ON loans(company_id, approval_status);
CREATE INDEX IF NOT EXISTS idx_loans_company_start_del ON loans(company_id, start_date, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_company_created ON loans(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_loans_deleted ON loans(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_payments_company_date ON payments(company_id, paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_paid_date ON payments(paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_collector_date ON payments(company_id, collector_id, paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_loan ON payments(company_id, loan_id);
CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(company_id, client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_company_created ON payments(company_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mutation ON payments(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_visits_company ON visits(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_visits_loan ON visits(company_id, loan_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_mutation ON visits(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_media_client ON media_files(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_locations_company ON collector_locations(company_id);
CREATE INDEX IF NOT EXISTS idx_loc_history_company_time ON collector_location_history(company_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_loc_history_company_user_time ON collector_location_history(company_id, user_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_loc_history_date ON collector_location_history(company_id, recorded_date, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_loc_history_idem ON collector_location_history(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_expenses_company_date ON expenses(company_id, expense_date);
CREATE INDEX IF NOT EXISTS idx_expenses_company_created ON expenses(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_company_created ON audit_logs(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_company_action_created ON audit_logs(company_id, action, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
