-- Prestafácil SaaS v1.0.0.2 Migration
-- Historial adaptativo de recorridos GPS por cobrador (retención 15 días, aislamiento multi-tenant)
-- Seguro de ejecutar múltiples veces (idempotente).

CREATE TABLE IF NOT EXISTS collector_location_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,
  recorded_date TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_loc_history_company_user_time
  ON collector_location_history(company_id, user_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_loc_history_date
  ON collector_location_history(company_id, recorded_date, user_id);
