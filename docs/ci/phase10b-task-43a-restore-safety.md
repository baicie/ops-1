# TASK-43A: the restore safety boundary

Baseline `main` = `d0516e3f`, 2026-11-30. Reproduced on an **isolated** database; no
business database was touched.

## The defect, reproduced

The previous `scripts/restore.sh` was 20 lines:

```bash
createdb "$TARGET" 2>/dev/null || true
pg_restore --clean --if-exists --no-owner --dbname="$TARGET" "$DUMP"
```

Two failures compound. `|| true` swallows *"database already exists"*, so the restore
proceeds against an existing database. `--clean --if-exists` then drops every object
**the dump contains** and recreates it — but objects the dump does *not* contain are
left alone.

Measured on an isolated database `restore_cf_38762` holding one table `victim`,
restoring a dump taken from a different database holding one table `other`:

```
$ bash scripts/restore.sh /tmp/cf.dump "" restore_cf_38762
restored into database restore_cf_38762 — run a verification query ...

tables after:  other, victim
victim rows:   1        <- only ever in the target
other rows:    0        <- only ever in the dump
```

**The command reported success, and the result is a mix.** That is worse than a
deletion: a reader has no way to tell which rows came from the backup.

## The rule now

> A restore target must not exist. It is created by this script, recorded, and
> reported. If it already exists, the restore refuses **before touching anything**.

There is no destructive-overwrite mode. The brief requires one to have its own
backup, approval and exact-target confirmation, and does not ask for it this round.

## Stages

```
VALIDATE -> PREPARE_TARGET -> RESTORE_DATABASE -> RESTORE_ARTIFACTS -> VERIFY -> ACCEPTED
```

Each stage prints its own banner, and a failure names the stage:

```
::error::[RESTORE_DATABASE] pg_restore did not complete
restore: FAILED at RESTORE_DATABASE
```

**A failed target is renamed `_INCOMPLETE`, not deleted.** The brief requires the
failure evidence to be kept; a half-restored database is how you find out what went
wrong. It is also not usable, so the name says so.

`--clean --if-exists` is kept and is now safe: the database was created empty by this
script seconds earlier, so there is nothing to clean except objects a partial run left.
Without the create-guard it was the mechanism that mixed two databases.

## The checks

| stage | check |
|---|---|
| VALIDATE | the dump exists; `pg_restore --list` accepts it; a sidecar hash matches when one exists; the package archive is within a size limit and contains no `..` or absolute path; the target name is a plain identifier |
| PREPARE_TARGET | the database does **not** exist; `createdb` succeeds (no fallback) |
| RESTORE_DATABASE | `pg_restore` succeeds |
| RESTORE_ARTIFACTS | the destination is empty or absent; unpack succeeds |
| VERIFY | the database is queryable and has **at least one table** |

A restore that reports success but produced an empty database is not a success — the
VERIFY stage is what makes that statement checkable.

## Counterfactuals: 23 assertions

`tests/scripts/restore-safety.test.sh`, run against stub `psql`/`createdb`/`pg_restore`
so it works in CI without a server:

| case | expectation |
|---|---|
| A an existing target | refused; **no database created, no restore run** |
| B no existing target | proceeds to `ACCEPTED` |
| C `createdb` fails | stops at `PREPARE_TARGET` |
| D unreadable dump | refused at `VALIDATE`, before any database exists |
| E archive with `..` | refused; the reason names the path |
| F archive over the size limit | refused; size and limit both named |
| G data directory not empty | refused at `RESTORE_ARTIFACTS` |
| H `pg_restore` fails | stops at `RESTORE_DATABASE`; target marked `INCOMPLETE` |
| I restored database has zero tables | failure, not a pass |
| J **guard removed** | the restore **proceeds** — proving the guard is what stops it |

J is the one that matters: without it, A could be passing because of something else
that happens to run first.

### Measured against a real PostgreSQL as well

The stubs pin that the script *refuses*; the script was also run against an isolated
PostgreSQL for each case. Two results worth recording:

- **A**: an existing database is refused, its table and rows untouched.
- **H/I**: after a later-stage failure the target exists as `<name>_INCOMPLETE`, with
  the database restored but the run marked failed — evidence kept, nothing deleted.

## What this does not do

- **No full backup manifest V2.** The brief's TASK-42A asks for consistency mode,
  artifact inventory and key-material requirements; this task is the *restore* half.
  Where a sidecar `.txt` hash exists it is verified; where it does not, the output says
  `hash=ABSENT` rather than passing silently.
- **No registry, package-store or node-identity restore.** `backup.sh` archives
  PostgreSQL and `data/packages`; registry contents and node identity are not in it,
  and restoring them is TASK-42B's subject.
- **No destructive overwrite**, deliberately.
