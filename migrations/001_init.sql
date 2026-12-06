-- freeagent-mcp schema, version 1.
-- Token columns hold SHA-256 hashes of raw tokens, never the tokens.
-- FreeAgent tokens are AES-256-GCM ciphertext; the key never enters the database.
-- Statements are separated by lines containing only "-- statement".

CREATE TABLE oauth_clients (
  client_id     text PRIMARY KEY,
  client_name   text,
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- statement
CREATE TABLE pending_authorizations (
  id_hash        bytea PRIMARY KEY,
  csrf_hash      bytea NOT NULL,
  state_hash     bytea UNIQUE,
  client_id      text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  client_state   text,
  resource       text NOT NULL,
  scope          text NOT NULL,
  expires_at     timestamptz NOT NULL,
  consented_at   timestamptz,
  consumed_at    timestamptz
);
-- statement
CREATE TABLE freeagent_grants (
  id                  uuid PRIMARY KEY,
  company_id          text NOT NULL,
  environment         text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  key_version         text NOT NULL,
  access_iv           bytea NOT NULL,
  access_ct           bytea NOT NULL,
  refresh_iv          bytea NOT NULL,
  refresh_ct          bytea NOT NULL,
  access_expires_at   timestamptz NOT NULL,
  refresh_lease_id    uuid,
  refresh_lease_until timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
-- statement
CREATE TABLE auth_codes (
  code_hash      bytea PRIMARY KEY,
  client_id      text NOT NULL,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  resource       text NOT NULL,
  scope          text NOT NULL,
  grant_id       uuid NOT NULL REFERENCES freeagent_grants ON DELETE CASCADE,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);
-- statement
CREATE TABLE token_families (
  id                  uuid PRIMARY KEY,
  client_id           text NOT NULL,
  grant_id            uuid NOT NULL UNIQUE REFERENCES freeagent_grants ON DELETE CASCADE,
  resource            text NOT NULL,
  scope               text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  absolute_expires_at timestamptz NOT NULL
);
-- statement
CREATE TABLE access_tokens (
  token_hash bytea PRIMARY KEY,
  family_id  uuid NOT NULL REFERENCES token_families ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- statement
CREATE INDEX access_tokens_family ON access_tokens (family_id);
-- statement
CREATE TABLE refresh_tokens (
  token_hash bytea PRIMARY KEY,
  family_id  uuid NOT NULL REFERENCES token_families ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- statement
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);
-- statement
CREATE TABLE rate_limits (
  key          text NOT NULL,
  window_start timestamptz NOT NULL,
  count        integer NOT NULL,
  PRIMARY KEY (key, window_start)
);
-- statement
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  family_id  uuid,
  event      text NOT NULL,
  tool_name  text,
  ok         boolean NOT NULL,
  error_code text
);
-- statement
CREATE INDEX audit_log_at ON audit_log (at);
