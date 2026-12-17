# Workspace safety

Two accidents on 2026-11-29, one cause: **a command whose blast radius was never
compared against what the task owned.** This document is the rule that replaces
judgement-by-habit, and the two tools that make it checkable.

## The two accidents

### 1. `rm -rf artifacts` deleted 450 tracked files

Cleaning up a temporary `artifacts/evidence-index/` directory created by a workflow
step, the command written was:

```bash
rm -rf artifacts
```

`artifacts/` is **not** a build output in this repository. It is a tracked evidence
tree: 450 files, 385 of them UI baseline screenshots that `docs/ui/visual-review.md`
cites by path. The parent directory went with the child, and `git add -A` committed
the deletion.

The tree was clean afterwards. The commit was tidy. The only signal was CI failing
105 lines later with `check-tracked-png-budget`, naming screenshots that no longer
existed. It was restored with `git checkout origin/main -- artifacts/`.

**What would have caught it:** `workspace-safety.sh check-remove artifacts` refuses,
and says why:

```
REFUSE: ".../artifacts" contains files git tracks. A tracked tree is evidence, not temporary:
    artifacts/ui-admin-shell-v2/admin-shell-1024-en-dark.png
    ...
```

### 2. `git stash pop` applied another task's work

A checkout held `stash@{0}: On feat/g14-app-authz: g144`. A `git stash pop` run to
restore this task's own working tree popped that stash instead and produced conflicts
in `apps/kernel/src/routes.rs` - a file this task had never opened.

The stash was not lost; the branch was reset and the stash left intact. But the
sequence depended on noticing the label `On feat/g14-app-authz` in the output, which
is luck, not process.

**What replaces the luck:** the workspace record below makes "which stash is mine"
an answerable question, and the rule is that a stash whose branch is not this task's
is never popped, applied, dropped or inspected with `git stash show`.

## The workspace record

Keep the original record locally before the first write. In the PR use a repository
slug, checkout-relative paths and temporary directory placeholders. Retain the
actual owned paths locally for the deletion guard. See [P-12](../standards/12-repository-privacy.md).

| field | why |
|---|---|
| `taskId` | which brief item this work is |
| `repository` | a task can span checkouts; name the one it writes |
| `baseSha` | what the diff is measured against, so "accidental" is computable |
| `branch` | where the commits go |
| `worktreePath` | an isolated worktree by default; never a shared index |
| `initialGitStatus` | what was already dirty, so it is not mistaken for this task's |
| `ownedTemporaryDirectories` | the only paths this task may delete |
| `intendedChangeScope` | the paths the diff is allowed to touch |

The record is written into the PR body, not into a file - a file would need its own
lifecycle and the brief is explicit that no new task-management platform is wanted.

## The rules

### Worktrees

Use a dedicated worktree per task by default. Two tasks sharing one index is how a
`git add -A` picks up somebody else's work.

If a checkout contains changes this task did not make: **stop writing to it**, leave
the changes exactly as they are, and continue in a separate worktree. Never
`git stash`, `git reset` or `git checkout --` unknown modifications. The reset
performed in accident 2 was safe only because the change had just been applied by the
same command that was being undone.

### Temporary directories

Use `mktemp -d`. Never write scratch data under a tracked tree - specifically not
under `artifacts/`, whose name reads like build output and is not.

Cleaning is only ever allowed on a directory this task created and recorded. Before
any removal, `workspace-safety.sh check-remove <path> --owned <dir>` must pass. It
refuses when the path:

- is empty, or a root (`/`, `~`, `.`, `..`) - the unset-variable cases
- is the repository root
- resolves through a symlink to somewhere outside the repository
- contains tracked files
- is not covered by a `--owned` root

The fourth guard is the one that matters here and it runs before the fifth: a
deliberate evidence removal is a reviewed commit, not cleanup, and `--owned` cannot
launder it.

### Commits

Stage files explicitly. `git add -A` is what turned accident 1 from "a directory
went missing" into "a commit deleted 450 files".

Before committing, `check-change-scope.mjs --staged` must be read - not just
satisfied. It reports:

| finding | meaning |
|---|---|
| more than 25 deletions | more than a task usually means to remove |
| any change under `artifacts/` | a legitimate baseline update looks like this; confirm it is one |
| a binary added | needs a human to say it belongs |
| a path outside `--scope` | the diff is wider than the task declared |

It does not decide the change is wrong. A UI baseline update legitimately touches
`artifacts/`. **The point is that a person reads a list**, which is the difference
between this and the command that caused the accident.

A clean working tree is not evidence that a commit is correct. After accident 1 the
tree was clean.

## What was deliberately not built

- **No replacement for git.** The brief forbids it, and every guard above reads
  `git` output rather than maintaining its own model of the tree.
- **No task-management scaffolding.** The workspace record is prose in a PR body.
- **No global constants for 450 and 385.** The checker counts what it finds and
  prints the count; a deliberate baseline update changes the number and the finding
  says "confirm", not "forbidden".

## Tests

`scripts/ci/workspace-safety.sh check-remove --selftest` - 8 cases, run in a
throwaway repository, never against this one:

| case | expectation |
|---|---|
| A tracked evidence tree | refused |
| B the repository root | refused |
| C a symlink out of the repo | refused, and the refusal names resolvability |
| C3 the same, on an existing link | refused |
| D an untracked owned directory | allowed |
| E an empty path | refused |
| F a path with no `--owned` root | refused |
| C2 the symlink refusal names the reason | not merely "not yours" |

`check-change-scope.mjs --selftest` - 7 cases, plus two runs against real history:

```
--base 5ee7d2a2^ --head 5ee7d2a2   exit 1   450 deleted, 450 from the evidence tree
--base b9d143d2^ --head b9d143d2   exit 0   the ordinary PR that followed
```

The first is the accident. The checker was written after it and finds it.

## What is still open

- The stash rule is a written convention with no enforcement. A `git stash list`
  whose entries name another branch is visible, but nothing stops a pop. A hook was
  considered and not written: `pre-commit`/`post-checkout` hooks are not shared
  through the repository without an install step, and an uninstalled hook is worse
  than a written rule because it looks enforced.
- `check-change-scope.mjs` is not yet a CI step. It is most useful before a push,
  which is where it is documented; making it a gate would need a per-PR scope
  declaration to compare against, and no such declaration exists yet.
