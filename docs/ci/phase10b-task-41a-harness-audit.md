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

1. **A run identity.** `OPSWEAVE_PROJECT` is the only lever and defaults collide. An
   acceptance entry point must *require* an explicit run-scoped project name and derive
   platform dir, ports and database name from it, rather than defaulting.
2. **Ownership on the database half.** `demo_up.sh`'s `dropdb --force … || true` is
   sound in CI and unsafe on a shared host. A local acceptance run needs a database
   whose creation it recorded.
3. **A recorded commit SHA.** Nothing in the harness stamps which commit a run
   exercised; `OPSWEAVE_BUILD_SHA` exists in the compose file
   (`deployments/platform/compose.yaml:124`) but no acceptance entry point sets it.
4. **A cleanup that names what it will remove before removing it.** The container half
   already refuses to guess; the acceptance entry point must extend the same discipline
   to volumes, the platform dir and the database.

None of these requires a second harness. Each is a guard around the harness that is
already running on every pull request.

## What this document does not claim

- It does not claim any of the four gaps is fixed. They are listed in §8 as work.
- It does not claim an acceptance run has been performed. It has not.
- It does not claim `platform_up.sh` and `demo_up.sh` can be unified. They model
  different installations, and unifying them is a product decision, not an audit
  finding.
