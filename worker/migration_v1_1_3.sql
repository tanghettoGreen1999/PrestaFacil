-- PrestaFacil v1.1.3: Modalidades de cobro configurables por Empresa
-- Compatible con datos existentes (todos los préstamos previos quedan como 'daily').

CREATE TABLE IF NOT EXISTS company_loan_settings (
  company_id TEXT PRIMARY KEY,
  allowed_frequencies TEXT NOT NULL DEFAULT '["daily"]',
  default_frequency TEXT NOT NULL DEFAULT 'daily',
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

-- Nota: En instalaciones existentes, si la columna frequency ya existe, omitir la siguiente línea.
ALTER TABLE loans ADD COLUMN frequency TEXT DEFAULT 'daily';
