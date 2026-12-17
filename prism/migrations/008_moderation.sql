ALTER TABLE prism_tenants ADD COLUMN moderation_policy text NOT NULL DEFAULT 'standard'
  CHECK (moderation_policy IN ('standard', 'strict'));

ALTER TABLE prism_operations ADD COLUMN moderated_policy text
  CHECK (moderated_policy IN ('standard', 'strict'));

CREATE TABLE prism_moderation_policy_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES prism_tenants (id),
  previous_policy text NOT NULL,
  policy text NOT NULL,
  actor text NOT NULL DEFAULT current_user,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
