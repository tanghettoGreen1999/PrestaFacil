ALTER TABLE companies ADD COLUMN city TEXT DEFAULT 'Lima';
ALTER TABLE companies ADD COLUMN city_lat REAL;
ALTER TABLE companies ADD COLUMN city_lng REAL;
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN password_updated_at INTEGER;
ALTER TABLE collector_location_history ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_loc_history_idem ON collector_location_history(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
