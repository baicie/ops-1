# TASK-41A — what acceptance harness already exists, and what it cannot do

The brief for TASK-41A is explicit: *audit the existing Docker Compose, Linux
acceptance, Golden Path, Plugin Lifecycle, Runtime Conformance, test harness,
PostgreSQL fixtures and Playwright configuration; **reuse** the existing harness;
**do not build a second complete OpsWeave test platform**.*

So this is an inventory first. Everything that follows either names a file that exists
or states plainly that nothing does. No new harness was written to produce it.

## 1. There are two stacks, and they are not the same stack

This is the finding that shapes the rest of the task. `deployments/` holds **four**
compose files serving **two** distinct installation models.

| file | services | who drives it | what it is |
|---|---|---|---|
| `deployments/local/compose.yaml` | postgres, registry | `scripts/opsweave.sh`, `scripts/demo_up.sh` | developer dependency plane; Kernel and Node are **host processes** |
| `deployments/platform/compose.yaml` | postgres, registry, kernel, node | `scripts/platform_up.sh` | the real single-host **install**: everything in containers |
| `deployments/platform/compose.bridge-gateway.yaml` | (override) | `platform_up.sh` only | binds the docker-bridge gateway for plugin containers |
| `deployments/staging/compose.yaml` | full stack | staging deploy | the staging host |

`tests/acceptance/e2e_platform.sh` — the golden-path driver — is written against the
**local** model: it assumes a Kernel already listening on `OPSWEAVE_URL`
(`e2e_platform.sh:53`, default `http://127.0.0.1:18181`) and an admin login. In CI that
Kernel is started by `scripts/demo_up.sh`, not by `platform_up.sh`
(`.github/workflows/data-foundation.yml:285-286`).

**So the acceptance work in TASK-41 must not assume `platform_up.sh` is the harness.**
The end-to-end product flow already exercised on every pull request goes through
`demo_up.sh` + `e2e_platform.sh`. `platform_up.sh` is the *installation* harness and is
exercised by `platform-only`.

## 2. What `platform_up.sh` gives us, and what it does not

Subcommands, from its own usage block (`scripts/platform_up.sh:15-25`):

| subcommand | mutates? | notes |
|---|---|---|
| `install` | **yes** — writes env files, pulls images, creates volumes | refuses to run without a bootstrap password (`:339`) and refuses well-known demo passwords (`:345`) |
| `status` | read | reports what is running and the build identity |
| `login-check` | read | proves the bootstrap admin can sign in |
| `stop` | **yes** — stops containers, keeps volumes | |
| `start` | **yes** — starts them again | |
| `upgrade <image>` | **yes** — switches image, waits for health | |
| `rollback <image>` | **yes** — same operation, named for its use | |
| `backup [file]` | read of the system, write of a file | |
| `restore <file>` | **yes** — replaces the database | refuses without `OPSWEAVE_RESTORE_FORCE=1` (`:1096`) |
| `doctor` | read | preflight + live health |

**Namespacing that already exists** — this is the reusable part:

```
OPSWEAVE_PROJECT        docker compose -p            (default opsweave-platform)
OPSWEAVE_PLATFORM_DIR   env files + kernel data       (default /srv/opsweave-platform)
OPSWEAVE_PORT           127.0.0.1:<port> -> 18080     (default 18080)
OPSWEAVE_PG_PORT        127.0.0.1:<port> -> 5432      (default 55432)
OPSWEAVE_REGISTRY_PORT  127.0.0.1:<port> -> 5000      (default 15001)
OPSWEAVE_COMPOSE_OVERRIDE  an extra -f, applied last  (used to break one service)
```

All five are read at `scripts/platform_up.sh:31-35`, and every `compose` call passes
them through (`:77-84`). Volumes have no explicit `name:`, so compose prefixes them with
the project name — **two projects on one daemon cannot collide**
(`deployments/platform/compose.yaml:211-218`). No service sets `container_name`, so the
same is true of containers.

`OPSWEAVE_COMPOSE_OVERRIDE` is documented in-file as *"Used by the acceptance run to
break one service deliberately"* (`:70-71`). That is the fault-injection hook TASK-41's
negative cases need, already present.

### The exception, and it is the dangerous one

**The database name is not namespaced at all.** `platform_up.sh:394-398` writes
`postgres.env` with literal values:

```
POSTGRES_DB=opsweave
POSTGRES_USER=opsweave
DATABASE_URL=postgres://opsweave:<pw>@__DB_HOST__:<port>/opsweave
```

There is no `OPSWEAVE_DB` hook in `platform_up.sh` and none in
`deployments/platform/compose.yaml`. Worse, `platform_up.sh restore` (`:1177-1178`) then
runs, against whatever compose project it was pointed at:

```sql
DROP DATABASE IF EXISTS opsweave WITH (FORCE);
CREATE DATABASE opsweave OWNER opsweave;
```

`OPSWEAVE_RESTORE_FORCE=1` guards it (`:1095-1097`), so it is not accidental. But it
means **two `platform_up.sh install`s with different `OPSWEAVE_PROJECT` values share one
database name** — the compose project isolates containers and volumes and *not* the
database. On one daemon with one PostgreSQL that is a real collision, and on a host
where `opsweave` already holds something, `restore` is destructive by design.

This is why the audit's §8 gap list puts the database first. Any acceptance identity has
to be enforced **at the point the database is named**, and today that point is a
heredoc, not a variable.

**What it does not have:** there is **no `acceptanceRunId`**. Resource names derive from
`OPSWEAVE_PROJECT` alone, so two concurrent runs that both accept the default collide.
The brief asks for a run identifier; today it has to be supplied by *setting*
`OPSWEAVE_PROJECT` per run. That is a naming convention, not a mechanism — nothing
refuses a second run that forgot to set it.

## 3. The one place cleanup is not owned: `demo_up.sh`'s database reset

`scripts/demo_up.sh:62` is:

```bash
dropdb --if-exists --force "$DB" 2>/dev/null || true
```

`--force` terminates every connection to `$DB` before dropping it. `$DB` defaults to
`opsweave` (`:14`) and is taken from `OPSWEAVE_DB` without further validation. `|| true`
means a failure — including "you are not allowed to drop this" — is invisible.

In **CI this is correct and narrowly scoped**: the workflow hands it a database it
provisioned for the job (`data-foundation.yml:278`, `OPSWEAVE_DATABASE_URL=…:5432/opsweave`),
and the runner is disposable. The comment at `:63-66` makes the ownership claim
explicit — *"Nothing outside `$ROOT/data` and `$DB` is touched"* — and for the
container half of the cleanup that claim is **enforced**: `demo_stop_containers` reads
`installation-id` before deleting anything and refuses to guess when identity is lost
(`scripts/demo_common.sh:135-163`, reading `installation-id` at `:41`).

For a **local acceptance run the same claim does not hold**, because nothing stops
`OPSWEAVE_DB` from pointing at a database this run did not create. The container half
has an ownership check; the database half has an environment variable and `|| true`.
That asymmetry is the gap TASK-41 has to close — and it must be closed **without
touching the CI path**, since the CI path is doing exactly what it should.

## 4. PostgreSQL fixtures

There is no fixture library. Each workflow provisions its own service container and
each driver connects through environment variables:

| consumer | how it gets a database |
|---|---|
| `legacy-regression` (`data-foundation.yml:280`) | the job's `postgres` service container, database `opsweave`, `PGUSER=postgres` |
| `linux-runtime` (`platform-linux-acceptance.yml`) | its own compose stack, project `opsweave-p001b2` |
| `tests/acceptance/*.sh` | whatever `OPSWEAVE_DATABASE_URL` / `PG*` say |

`tests/acceptance/lib/` contains exactly one file, `workspace_grant.sh` — there is no
shared database helper to reuse and none to duplicate.

The `linux-runtime` job is the one that **already uses a compose project name**
(`opsweave-p001b2`, set at `platform-linux-acceptance.yml:155`) and **already deletes
volumes** on the way out (`:533`, `docker compose -p opsweave-p001b2 down -v`). That is
safe because the project name is unique to that job — and it is the precedent an
acceptance run should follow.

## 5. Golden path, plugin lifecycle, runtime conformance

| what | where | runs when |
|---|---|---|
| golden path (deploy → activate → route → rollback → disable → enable → uninstall) | `tests/acceptance/e2e_platform.sh` | `data-foundation.yml:286` on every PR, after `demo_up.sh` |
| plugin lifecycle | `.github/workflows/plugin-lifecycle.yml` | on every PR; `paths` includes `e2e_platform.sh` itself (`:94`) |
| runtime conformance | `.github/workflows/runtime-conformance.yml` | on every PR |
| Linux acceptance, container-level | `.github/workflows/platform-linux-acceptance.yml` job `linux-runtime` | on every PR, **no paths filter** |

`e2e_platform.sh` is not a mock: every step is a real `opsctl` command against a real
Kernel and real containers. Its own header documents the classification it enforces —
`must()` / `expect_*()` / `cleanup_*()` (`e2e_platform.sh:19-33`) — which is the
correct three-way split and should not be reinvented.

`expect_*()` checking **status and stable error code** rather than "non-zero"
(`:22-27`) is the property a new negative test must keep.

## 6. Playwright

`tests/ui/playwright.config.ts` exists. It drives the UI suite under `tests/ui`. It is
not part of TASK-41A's inventory beyond confirming it exists and is separate from the
acceptance shell drivers — a browser is required for the product golden path, and this
is where browser setup lives.

## 7. What is already a gate on every pull request

`e2e_platform.sh` (via `data-foundation` → `legacy-regression`), `linux-runtime`,
`plugin-lifecycle` and `runtime-conformance` all run on pull requests. **The product
golden path is therefore already gated** — this is the most important negative finding
in this audit, because it means TASK-41A must not claim to introduce golden-path
coverage that has existed for many phases.

## 8. What TASK-41 actually has to add — the gaps, stated as gaps

Before listing them: **`tests/ci/p001c_up.sh` + `p001c_teardown.sh` are already a
complete isolation mechanism**, and any new work must extend them rather than duplicate
them. They derive a run id (`:43-53`), validate it against the three places it is
interpolated into (`:58-67`), derive ports from it (`:72-75`), refuse a run id whose
database name would exceed PostgreSQL's 63-byte identifier limit (`:80-84`), create the
database (`:208`), and **record `database` + `runId` in `run.json` before anything uses
them** (`:407-417`). Teardown refuses to act without that record and a matching `runId`
(`p001c_teardown.sh:46-55`), uses the installation id as the ownership predicate
(`:107-161`), and snapshots every container before and after to prove no foreign one
disappeared (`:237-273`).

That is the shape the brief asks for. The gaps are where it does **not** reach:

1. **`platform_up.sh` cannot be scoped to a run at all.** `p001c_up.sh` starts the
   Kernel and Node as host processes against a host PostgreSQL; it does not drive the
   containerised install. `platform_up.sh` has `OPSWEAVE_PROJECT` and nothing else, and
   its database name is a literal (§2). An acceptance run of the *installed platform*
   therefore cannot be isolated today without editing a heredoc.
2. **The database half has no ownership proof in two places.** `scripts/demo_up.sh:62`
   (`dropdb --force … || true`) and `tests/ci/g12_acceptance_ci.sh:57-59`
   (`DROP DATABASE IF EXISTS "opsweave_g12"`, no guard at all) both destroy a
   fixed-name database. In CI both are correct — the database belongs to a disposable
   job. On a shared host neither is, and `demo_up.sh`'s `|| true` hides even a refusal.
3. **A commit SHA is never stamped by an install.** `OPSWEAVE_BUILD_SHA` exists in
   `deployments/platform/compose.yaml:124` but `platform_up.sh` never sets it; it only
   passes an unset variable through.

None of these requires a second harness. (1) is a variable where a heredoc is; (2) is
the ownership discipline `p001c_teardown.sh` already implements, extended to the two
sites that skip it; (3) is one assignment.

## 9. What this audit did not do, and what it cannot conclude

- It did not run `platform_up.sh install`, `upgrade`, `rollback`, `backup` or `restore`.
  Those are exercised on every PR by `platform-linux-acceptance.yml` (job
  `linux-runtime`, compose project `opsweave-p001b2`), which is where the evidence for
  them lives — not in this document.
- It did not run any browser suite. `tests/ui/playwright.config.ts` has **no
  `webServer` directive**, so every browser suite needs a Kernel started by the caller;
  `g12_acceptance_ci.sh` and `g13a1_gateway_e2e.sh` do that themselves.
- The claim "the golden path is already gated" is about **trigger wiring**, not about a
  green run. `data-foundation.yml`'s `legacy-regression` job is path-filtered
  (`:49-68`), so a docs-only PR does not exercise it — that is why a docs-only PR can
  merge without it, and the required-context list handles that case separately.

## What this document does not claim

- It does not claim any of the four gaps is fixed. They are listed in §8 as work.
- It does not claim an acceptance run has been performed. It has not.
- It does not claim `platform_up.sh` and `demo_up.sh` can be unified. They model
  different installations, and unifying them is a product decision, not an audit
  finding.
