ALTER TABLE prism_results ADD COLUMN content_ciphertext bytea;
ALTER TABLE prism_operation_events ADD COLUMN payload_ciphertext bytea;
