CREATE TABLE prism_tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  disabled_at timestamptz
);

CREATE TABLE prism_principals (
  tenant_id uuid NOT NULL REFERENCES prism_tenants (id),
  id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('user', 'service_account')),
  disabled_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE prism_api_keys (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  verifier bytea NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, principal_id) REFERENCES prism_principals (tenant_id, id)
);

CREATE TABLE prism_key_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key_id uuid NOT NULL REFERENCES prism_api_keys (id),
  replaces_key_id uuid REFERENCES prism_api_keys (id),
  action text NOT NULL CHECK (action IN ('issued', 'rotated', 'revoked')),
  actor text NOT NULL DEFAULT current_user,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE prism_operations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  model text NOT NULL,
  provider text NOT NULL,
  reserved_tokens integer NOT NULL CHECK (reserved_tokens > 0),
  input_tokens integer NOT NULL CHECK (input_tokens > 0),
  accepted_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  dedup_expires_at timestamptz NOT NULL,
  terminal_at timestamptz,
  status text NOT NULL CHECK (status IN ('accepted', 'succeeded', 'failed', 'canceled')),
  CHECK ((status = 'accepted') = (terminal_at IS NULL)),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES prism_principals (tenant_id, id)
);

CREATE INDEX prism_operations_owner_recent
  ON prism_operations (tenant_id, principal_id, accepted_at DESC);
CREATE INDEX prism_operations_recent ON prism_operations (accepted_at);
CREATE INDEX prism_operations_pending ON prism_operations (accepted_at) WHERE terminal_at IS NULL;

CREATE TABLE prism_idempotency_claims (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  operation_id uuid NOT NULL UNIQUE REFERENCES prism_operations (id),
  fingerprint bytea NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, idempotency_key)
);

CREATE TABLE prism_outbox (
  operation_id uuid PRIMARY KEY REFERENCES prism_operations (id),
  request_snapshot bytea NOT NULL
);

CREATE TABLE prism_usage (
  operation_id uuid PRIMARY KEY REFERENCES prism_operations (id),
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  estimated boolean NOT NULL
);

CREATE TABLE prism_results (
  operation_id uuid PRIMARY KEY REFERENCES prism_operations (id),
  content text NOT NULL,
  finish_reason text NOT NULL CHECK (finish_reason IN ('stop', 'length', 'canceled', 'error')),
  error_code text
);

CREATE TABLE prism_read_windows (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('read', 'cancel', 'usage')),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (tenant_id, principal_id, action),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES prism_principals (tenant_id, id)
);
