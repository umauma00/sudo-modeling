ALTER TABLE reservations ADD COLUMN cancelled_by TEXT;
ALTER TABLE reservations ADD COLUMN cancelled_at TIMESTAMPTZ;
