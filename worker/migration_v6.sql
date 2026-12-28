-- Migración segura e idempotente a v6 (NO borra datos existentes)
CREATE TABLE IF NOT EXISTS mutations (
  company_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, mutation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mutation ON payments(company_id, mutation_id) WHERE mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_company ON sessions(company_id);
CREATE INDEX IF NOT EXISTS idx_clients_collector ON clients(company_id, assigned_collector_id);
CREATE INDEX IF NOT EXISTS idx_loans_client ON loans(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_payments_loan ON payments(company_id, loan_id);
CREATE INDEX IF NOT EXISTS idx_payments_client ON payments(company_id, client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_media_client ON media_files(company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_audit_company_created ON audit_logs(company_id, created_at);
