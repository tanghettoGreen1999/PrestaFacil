-- =========================================================
-- PRESTAFÁCIL SAAS — ESQUEMA MULTI-TENANT PARA CLOUDFLARE D1
-- =========================================================

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | suspended
  max_collectors INTEGER NOT NULL DEFAULT 10,
  storage_limit_mb INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  company_id TEXT,                        -- NULL únicamente para superadmin
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,            -- formato: pbkdf2$iter$saltHex$hashHex
  full_name TEXT NOT NULL,
  role TEXT NOT NULL,                     -- superadmin | admin | collector
  status TEXT NOT NULL DEFAULT 'active',  -- active | disabled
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
  method TEXT NOT NULL,                   -- Efectivo | Yape | Plin
  note TEXT,
  paid_date TEXT NOT NULL,
  paid_time TEXT NOT NULL,
  mutation_id TEXT,                       -- idempotencia para cola offline
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (loan_id) REFERENCES loans(id)
);

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  field_name TEXT NOT NULL,               -- photoProfile | photoDniFront | confirmationVideo...
  r2_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
CREATE INDEX IF NOT EXISTS idx_clients_company ON clients(company_id);
CREATE INDEX IF NOT EXISTS idx_loans_company ON loans(company_id);
CREATE INDEX IF NOT EXISTS idx_payments_company_date ON payments(company_id, paid_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mutation ON payments(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
