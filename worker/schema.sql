-- =========================================================
-- PRESTAFÁCIL SAAS v6.2 — ESQUEMA MULTI-TENANT ESTRICTO (D1)
-- Aislamiento por company_id en todas las tablas operativas
-- =========================================================

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | suspended
  max_collectors INTEGER NOT NULL DEFAULT 10,
  storage_limit_mb INTEGER NOT NULL DEFAULT 500,
  city TEXT DEFAULT 'Lima',
  city_lat REAL,
  city_lng REAL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  company_id TEXT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL, -- superadmin | admin | collector
  status TEXT NOT NULL DEFAULT 'active', -- active | disabled
  pin_hash TEXT,
  pin_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until INTEGER,
  pin_updated_at INTEGER,
  password_updated_at INTEGER,
  max_auto_loan_amount REAL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT,
  role TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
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
  is_blacklisted INTEGER NOT NULL DEFAULT 0,
  blacklist_reason TEXT,
  blacklisted_at INTEGER,
  deleted_at INTEGER,
  deleted_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS loans (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  principal REAL NOT NULL,
  interest REAL NOT NULL,
  total REAL NOT NULL,
  daily_quota REAL NOT NULL,
  paid_amount REAL NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  schedule_json TEXT,
  status TEXT NOT NULL DEFAULT 'activo', -- activo | pagado | refinanciado
  approval_status TEXT NOT NULL DEFAULT 'approved', -- approved | pending | rejected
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
  amount REAL NOT NULL,
  method TEXT NOT NULL, -- Efectivo | Yape | Plin
  note TEXT,
  paid_date TEXT NOT NULL,
  paid_time TEXT NOT NULL,
  mutation_id TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (loan_id) REFERENCES loans(id)
);

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  field_name TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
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

CREATE TABLE IF NOT EXISTS cash_closures (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  collector_id TEXT NOT NULL,
  close_date TEXT NOT NULL,
  expected_amount REAL NOT NULL,
  delivered_amount REAL NOT NULL,
  difference REAL NOT NULL,
  note TEXT,
  closed_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  category TEXT NOT NULL,
  amount REAL NOT NULL,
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
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS mutations (
  company_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, mutation_id)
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

-- Índices de aislamiento multi-tenant, anti-duplicado, papelera, rendimiento e idempotencia
CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_company ON sessions(company_id);
CREATE INDEX IF NOT EXISTS idx_clients_company ON clients(company_id);
CREATE INDEX IF NOT EXISTS idx_clients_company_dni ON clients(company_id, dni);
CREATE INDEX IF NOT EXISTS idx_clients_company_phone ON clients(company_id, phone);
CREATE INDEX IF NOT EXISTS idx_clients_collector ON clients(company_id, assigned_collector_id);
CREATE INDEX IF NOT EXISTS idx_clients_comp_col_del ON clients(company_id, assigned_collector_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_clients_deleted ON clients(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_company ON loans(company_id);
CREATE INDEX IF NOT EXISTS idx_loans_client ON loans(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_loans_comp_status_del ON loans(company_id, status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_loans_comp_approval ON loans(company_id, approval_status);
CREATE INDEX IF NOT EXISTS idx_loans_deleted ON loans(company_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_payments_company_date ON payments(company_id, paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_collector_date ON payments(company_id, collector_id, paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_loan ON payments(company_id, loan_id);
CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(company_id, client_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mutation ON payments(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_visits_company ON visits(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_media_client ON media_files(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_locations_company ON collector_locations(company_id);
CREATE INDEX IF NOT EXISTS idx_loc_history_company_user_time ON collector_location_history(company_id, user_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_loc_history_date ON collector_location_history(company_id, recorded_date, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_loc_history_idem ON collector_location_history(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_closures_company_date ON cash_closures(company_id, close_date);
CREATE INDEX IF NOT EXISTS idx_expenses_company_date ON expenses(company_id, expense_date);
CREATE INDEX IF NOT EXISTS idx_audit_company_created ON audit_logs(company_id, created_at);
