-- Expand only. This file is applied on a one-use connection with an independent
-- ops_observe._sqlx_migrations ledger, never by the platform migrator.
CREATE TABLE ops_observe.runtime (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  run_id uuid NOT NULL,
  paused boolean NOT NULL DEFAULT false,
  capacity_until timestamptz
);
CREATE TABLE ops_observe.collectors (
  workspace_id uuid NOT NULL REFERENCES kernel.business_workspaces,
  collector_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  node_id uuid NOT NULL REFERENCES kernel.nodes,
  approved boolean NOT NULL DEFAULT true,
  route_epoch bigint NOT NULL DEFAULT 0 CHECK (route_epoch >= 0),
  route_key text,
  verified_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,collector_id),
  CHECK ((route_key IS NULL) = (verified_until IS NULL))
);
CREATE TABLE ops_observe.profiles (
  workspace_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  collector_id uuid NOT NULL,
  destination_digest text NOT NULL CHECK(destination_digest ~ '^[0-9a-f]{64}$'),
  approved boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,profile_id),
  FOREIGN KEY(workspace_id,collector_id) REFERENCES ops_observe.collectors
);
CREATE TABLE ops_observe.clusters (
  workspace_id uuid NOT NULL REFERENCES kernel.business_workspaces,
  cluster_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,cluster_id),
  UNIQUE(workspace_id,name)
);
CREATE TABLE ops_observe.targets (
  workspace_id uuid NOT NULL,
  target_id uuid NOT NULL,
  cluster_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  enabled boolean NOT NULL,
  profile_id uuid NOT NULL,
  binding_generation bigint NOT NULL CHECK(binding_generation BETWEEN 1 AND 9007199254740991),
  effective_since timestamptz NOT NULL DEFAULT now(),
  next_due_at timestamptz,
  next_seq bigint NOT NULL DEFAULT 1 CHECK(next_seq >= 1),
  missed bigint NOT NULL DEFAULT 0 CHECK(missed >= 0),
  last_attempt_seq bigint,
  last_http_seq bigint,
  PRIMARY KEY (workspace_id,target_id),
  FOREIGN KEY(workspace_id,cluster_id) REFERENCES ops_observe.clusters,
  FOREIGN KEY(workspace_id,profile_id) REFERENCES ops_observe.profiles,
  UNIQUE(workspace_id,cluster_id,name) DEFERRABLE INITIALLY DEFERRED,
  CHECK(enabled = (next_due_at IS NOT NULL)),
  CHECK(last_http_seq IS NULL OR (last_attempt_seq IS NOT NULL AND last_http_seq <= last_attempt_seq))
);
CREATE UNIQUE INDEX unique_enabled_profile ON ops_observe.targets(workspace_id,profile_id) WHERE enabled;
CREATE INDEX due_targets ON ops_observe.targets(next_due_at,workspace_id,target_id) WHERE enabled;
CREATE TABLE ops_observe.bindings (
  workspace_id uuid NOT NULL,
  target_id uuid NOT NULL,
  generation bigint NOT NULL CHECK(generation > 0),
  profile_id uuid NOT NULL,
  enabled boolean NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz CHECK(valid_to >= valid_from),
  PRIMARY KEY (workspace_id,target_id,generation),
  FOREIGN KEY (workspace_id,target_id) REFERENCES ops_observe.targets,
  FOREIGN KEY (workspace_id,profile_id) REFERENCES ops_observe.profiles,
  UNIQUE(workspace_id,target_id,generation,profile_id,enabled)
);
CREATE UNIQUE INDEX current_binding ON ops_observe.bindings(workspace_id,target_id) WHERE valid_to IS NULL;
ALTER TABLE ops_observe.targets ADD FOREIGN KEY(workspace_id,target_id,binding_generation,profile_id,enabled)
 REFERENCES ops_observe.bindings(workspace_id,target_id,generation,profile_id,enabled) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE ops_observe.attempts (
  workspace_id uuid NOT NULL,
  target_id uuid NOT NULL,
  seq bigint NOT NULL CHECK(seq > 0),
  attempt_id uuid NOT NULL UNIQUE,
  generation bigint NOT NULL,
  route_epoch bigint NOT NULL CHECK (route_epoch>0),
  route_key text NOT NULL,
  collector_name text NOT NULL,
  scheduled_at timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  phase text NOT NULL CHECK(phase IN ('IN_FLIGHT','SETTLED','DISCARDED')),
  observed_at timestamptz,
  occurred_at timestamptz,
  reason text,
  duration_ms integer CHECK(duration_ms BETWEEN 0 AND 3000),
  http_status integer CHECK(http_status BETWEEN 200 AND 599),
  PRIMARY KEY(workspace_id,target_id,seq),
  FOREIGN KEY(workspace_id,target_id,generation) REFERENCES ops_observe.bindings,
  UNIQUE(workspace_id,target_id,scheduled_at),
  CHECK(scheduled_at <= claimed_at AND deadline_at > claimed_at),
  CHECK((phase='IN_FLIGHT')=(observed_at IS NULL)),
  CHECK((phase='IN_FLIGHT')=(reason IS NULL)),
  CHECK((occurred_at IS NULL)=(duration_ms IS NULL)),
  CHECK(http_status IS NULL OR (phase='SETTLED' AND occurred_at IS NOT NULL AND reason IN ('HTTP_OK','HTTP_STATUS')))
);
CREATE UNIQUE INDEX pending_target ON ops_observe.attempts(workspace_id,target_id) WHERE phase='IN_FLIGHT';
CREATE INDEX pending_deadline ON ops_observe.attempts(deadline_at) WHERE phase='IN_FLIGHT';
CREATE INDEX retention_order ON ops_observe.attempts(observed_at,attempt_id) WHERE phase<>'IN_FLIGHT';
ALTER TABLE ops_observe.targets
 ADD FOREIGN KEY(workspace_id,target_id,last_attempt_seq) REFERENCES ops_observe.attempts DEFERRABLE INITIALLY DEFERRED,
 ADD FOREIGN KEY(workspace_id,target_id,last_http_seq) REFERENCES ops_observe.attempts DEFERRABLE INITIALLY DEFERRED;
