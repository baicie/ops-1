import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LEGACY_WORKSPACE_ID } from './accounts';

// The browser must read the detail pages and Studio through the kernel. Seed inert rows in
// the disposable G12 database only. The node has no endpoint, the instance is stopped, the
// job is cancelled and the pipeline source never runs. This does not verify a live agent.
function sql(adminId: string, statement: string) {
  const url = process.env.OPSWEAVE_DATABASE_URL ?? '';
  const name = process.env.OPSWEAVE_G12_DB_NAME ?? 'opsweave_g12';
  const local = /^postgres:\/\/postgres@(%2F(?:private%2F)?tmp%2Fow-[a-z0-9-]+\.[a-zA-Z0-9]{8})\/postgres\?sslmode=disable$/i.exec(url);
  const ci = /^[a-z0-9_]+$/.test(name) && !!process.env.PGPASSWORD &&
    url === 'postgres://postgres:' + process.env.PGPASSWORD + '@127.0.0.1:5432/' + name;
  if ((!local && !ci) || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(process.env.OPSWEAVE_URL ?? '')
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(adminId)) throw Error('A dedicated loopback G12 database is required');
  const db = local ? 'postgres' : name;
  const host = local ? decodeURIComponent(local[1]) : '127.0.0.1';
  const transport = local
    ? "inet_server_addr() IS NULL AND current_setting('listen_addresses')='' AND current_setting('data_directory')='" + host + "/pg'"
    : "current_database()='" + name + "'";
  execFileSync('psql', ['-X', '-qAtw', '-h', host, '-p', '5432', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'], {
    env: { PATH: process.env.PATH, PGCONNECT_TIMEOUT: '5', PGPASSWORD: process.env.PGPASSWORD },
    input: `BEGIN;
      SET LOCAL statement_timeout = '5s';
      DO $$ BEGIN
        IF NOT (${transport}) OR NOT EXISTS (SELECT FROM kernel.users WHERE id='${adminId}' AND role='admin')
          THEN RAISE EXCEPTION 'unexpected fixture database'; END IF;
      END $$;
      ${statement}
      COMMIT;`,
    timeout: 15_000, stdio: 'pipe',
  });
}

export function headerFixture(adminId: string) {
  const [node, instance, pkg, deployment, job, incident] = Array.from({ length: 6 }, () => randomUUID());
  const pipeline = 'g11-layout-' + job.slice(0, 8);
  const plugin = 'g11.layout-' + pkg.slice(0, 8);
  const load = (name: string) => JSON.parse(readFileSync(new URL('../../../contracts/examples/pipeline-' + name + '.json', import.meta.url), 'utf8'));
  const json = (value: unknown) => "convert_from(decode('" + Buffer.from(JSON.stringify(value)).toString('hex') + "', 'hex'), 'UTF8')::jsonb";
  const definition = load('definition');
  const plan = load('execution-plan');
  plan.pipelineId = definition.pipelineId = pipeline;
  definition.nodes[0].config.endpoint = 'http://127.0.0.1:1/not-used';
  const digest = plan.digest = definition.digest = 'sha256:' + '0'.repeat(64);
  sql(adminId, `
    INSERT INTO kernel.pipeline_definitions (pipeline_id, latest_revision) VALUES ('${pipeline}', 1);
    INSERT INTO kernel.pipeline_revisions (pipeline_id, revision, digest, definition, plan, status)
      VALUES ('${pipeline}', 1, '${digest}', ${json(definition)}, ${json(plan)}, 'PUBLISHED');
    INSERT INTO kernel.pipeline_jobs (job_id, pipeline_id, pipeline_revision, pipeline_digest, idempotency_key,
      request_digest, status, submitted_by, workspace_id)
      VALUES ('${job}', '${pipeline}', 1, '${digest}', '${job}', '${digest}', 'CANCELLED', '${adminId}', '${LEGACY_WORKSPACE_ID}');
    INSERT INTO kernel.pipeline_job_results (job_id, fencing_sequence, status) VALUES ('${job}', 0, 'CANCELLED');
    INSERT INTO kernel.incidents (incident_id, title, severity, status, source, started_at, owner, workspace_id, origin)
      VALUES ('${incident}', 'G11 header fixture', 'MAJOR', 'OPEN', 'MANUAL', now(), '${adminId}', '${LEGACY_WORKSPACE_ID}', 'USER');
    INSERT INTO kernel.nodes (id, name, control_token_hash, data_token, os, arch, status, last_seen_at)
      VALUES ('${node}', '${pipeline}', 'no-token', '${randomUUID()}', 'linux', 'amd64', 'READY', now());
    INSERT INTO kernel.plugin_packages (package_id,plugin_id,version,schema_version,publisher,manifest,
      artifact_digest,bundle_digest,payload_digest,status,signature_state)
      VALUES ('${pkg}', '${plugin}', '0.0.1', '1.1', 'g11-layout', '{}', '${pkg}', '${pkg}', '${pkg}', 'STAGED', 'SYNTHETIC');
    INSERT INTO kernel.plugin_deployments (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
      VALUES ('${deployment}', '${plugin}', '${pkg}', '0.0.1', 0, 1, '{}', '{"cpuMillis":100,"memoryMiB":128}', 'DISABLED');
    INSERT INTO kernel.plugin_instances (id,deployment_id,node_id,slot,deployment_generation,desired_action,state,observed_at)
      VALUES ('${instance}', '${deployment}', '${node}', 0, 1, 'STOP', 'STOPPED', now());
  `);
  return {
    pipeline, node, job, incident, instance,
    close: () => sql(adminId, `
      DELETE FROM kernel.plugin_instances WHERE id='${instance}';
      DELETE FROM kernel.plugin_deployments WHERE id='${deployment}';
      DELETE FROM kernel.plugin_packages WHERE package_id='${pkg}';
      DELETE FROM kernel.nodes WHERE id='${node}';
      DELETE FROM kernel.incidents WHERE incident_id='${incident}';
      DELETE FROM kernel.pipeline_job_results WHERE job_id='${job}';
      DELETE FROM kernel.pipeline_jobs WHERE job_id='${job}';
      DELETE FROM kernel.pipeline_revisions WHERE pipeline_id='${pipeline}';
      DELETE FROM kernel.pipeline_definitions WHERE pipeline_id='${pipeline}';
      DO $$ BEGIN IF EXISTS (SELECT FROM kernel.nodes WHERE id='${node}')
        OR EXISTS (SELECT FROM kernel.plugin_packages WHERE package_id='${pkg}')
        OR EXISTS (SELECT FROM kernel.incidents WHERE incident_id='${incident}')
        OR EXISTS (SELECT FROM kernel.pipeline_definitions WHERE pipeline_id='${pipeline}')
        THEN RAISE EXCEPTION 'header fixture retained'; END IF; END $$;
    `),
  };
}
