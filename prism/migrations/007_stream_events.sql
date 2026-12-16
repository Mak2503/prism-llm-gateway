ALTER TABLE prism_operations ADD COLUMN event_count integer NOT NULL DEFAULT 0 CHECK (event_count >= 0);

CREATE TABLE prism_operation_events (
  operation_id uuid NOT NULL REFERENCES prism_operations (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  kind text NOT NULL CHECK (kind IN ('delta', 'terminal')),
  payload jsonb NOT NULL,
  PRIMARY KEY (operation_id, sequence)
);

ALTER TABLE prism_read_windows
  DROP CONSTRAINT prism_read_windows_action_check,
  ADD CONSTRAINT prism_read_windows_action_check CHECK (action IN ('read', 'cancel', 'usage', 'stream'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT, INSERT, DELETE ON prism_operation_events TO prism_app;
  END IF;
END;
$$;
