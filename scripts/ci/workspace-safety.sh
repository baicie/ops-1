#!/usr/bin/env bash
# TASK-46: may this directory be deleted by THIS task?
#
# THE TWO ACCIDENTS THIS EXISTS FOR
#
#   1. `rm -rf artifacts`, run to clear a temporary `artifacts/evidence-index/`
#      the step had created. `artifacts/` is not a build output in this repository:
#      it is a tracked evidence tree, 450 files including 385 UI baseline
#      screenshots that `docs/ui/visual-review.md` cites. The parent went too, and
#      `git add -A` committed the deletion. CI caught it as 105 missing-screenshot
#      violations.
#
#   2. `git stash pop` in a checkout that already held another task's stash. The
#      pop applied work belonging to `feat/g14-app-authz` and produced conflicts in
#      files this task had never opened.
#
# Both are the same defect: a command whose blast radius was never compared against
# what the task actually owned. This script states the blast radius and refuses.
#
# IT IS A GATE, NOT A FILE MANAGER
#
# The brief is explicit: do not write a complex replacement for `git rm`. This
# answers one question - "is this path safe to remove given what this task owns" -
# and it answers NO by default. Everything it cannot prove, it refuses.
#
# USAGE
#
#   workspace-safety.sh check-remove <path> [--owned <path>]...
#   workspace-safety.sh check-remove --selftest
#
# Exit 0 only when every guard passes. Exit 1 otherwise, naming the guard.
set -uo pipefail

# --- the guards --------------------------------------------------------------

# A path that git tracks is not temporary, whatever its name suggests. This is the
# guard that would have caught accident 1 and is checked FIRST, because it is the
# one whose failure is silent: `rm -rf` does not care what a file is for.
#
# `git ls-files` rather than a name list: the repository decides what is tracked,
# and a hard-coded `artifacts/` would be wrong the day a new evidence tree appears.
tracks_files_under() {
  local target="$1" root="$2"
  local rel="${target#"$root"/}"
  [ "$rel" = "$target" ] && rel="$target"
  [ -z "$rel" ] && rel="."
  local n
  n="$(git -C "$root" ls-files -- "$rel" 2>/dev/null | head -1)"
  [ -n "$n" ]
}

# The literal cases. Each is a way `rm -rf "$VAR"` becomes unbounded: an empty
# variable, a root, a repo root. Checked without touching the filesystem so the
# answer does not depend on the path existing.
is_forbidden_literal() {
  case "$1" in
    ''|'/'|'/*'|'~'|'$HOME'|'.'|'..'|'./') return 0 ;;
  esac
  return 1
}

# A symlink in ANY component of the path can move the delete outside the tree the
# task owns. Resolving first and comparing after is the only way to see it, and it
# must happen before the containment check or the containment check tests the
# wrong path.
resolves_outside() {
  local target="$1" root="$2"
  local real_target real_root
  # THE TARGET ITSELF MUST BE RESOLVED, not only its parent directory. The first
  # version did `cd $(dirname target) && pwd -P` and appended the basename, which
  # deliberately does NOT follow a symlink at the leaf - so `scratch/link ->
  # /outside` looked like it lived inside the repo and the guard returned "safe".
  # That is precisely the escape the guard exists to catch.
  if [ -L "$target" ]; then
    real_target="$(readlink -f "$target" 2>/dev/null || python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$target")"
  else
    real_target="$(cd "$(dirname "$target")" 2>/dev/null && pwd -P)/$(basename "$target")" || return 0
  fi
  real_root="$(cd "$root" 2>/dev/null && pwd -P)" || return 0
  case "$real_target" in
    "$real_root"/*) return 1 ;;
    *) return 0 ;;
  esac
}

# THE OWNERSHIP GUARD. A path is removable only if a `--owned` root contains it.
# This is what makes "clean up my temporary directory" a different request from
# "clean up the artifacts directory": only the first has an owner.
owned_by_task() {
  local target="$1"; shift
  local own
  for own in "$@"; do
    # NORMALISE BOTH SIDES. The first version compared a raw `--owned` value
    # against an already-absolute, trailing-slash-stripped target, so `--owned
    # scratch/mine` never matched `/repo/scratch/mine` and every legitimate
    # cleanup was refused - a gate that refuses correct work is one people route
    # around.
    local own_abs="$own"
    case "$own_abs" in
      /*) ;;
      *) own_abs="${WORKSPACE_ROOT:-$(git rev-parse --show-toplevel)}/$own_abs" ;;
    esac
    own_abs="${own_abs%/}"
    # REALPATH, with `|| true` so a path that does not exist yet still compares
    # textually rather than aborting. On macOS `/var` is a symlink to
    # `/private/var`, so the same directory has two spellings and a textual
    # comparison refuses a legitimate cleanup. Measured: `--owned /var/.../mine`
    # against target `/private/var/.../mine` was refused as "not covered by any
    # --owned root".
    own_abs="$(python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$own_abs" 2>/dev/null || printf '%s' "$own_abs")"
    [ "$target" = "$own_abs" ] && return 0
    case "$target" in
      "$own_abs"/*) return 0 ;;
    esac
  done
  return 1
}

# A tracked file inside the target, reported so the message can name what would be
# lost rather than saying "some files".
sample_tracked() {
  local target="$1" root="$2"
  local rel="${target#"$root"/}"
  [ "$rel" = "$target" ] && rel="$target"
  [ -z "$rel" ] && rel="."
  git -C "$root" ls-files -- "$rel" 2>/dev/null | head -3
}

usage() {
  cat >&2 <<'EOF'
usage: workspace-safety.sh check-remove <path> [--owned <path>]...
       workspace-safety.sh check-remove --selftest

Refuses (exit 1) when the path is empty, a root, a repository root, resolves
through a symlink outside the repository, contains tracked files, or is not
covered by an --owned root.
EOF
}

check_remove() {
  local root="${WORKSPACE_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null)}"
  # `git` already reports the real path, but a caller may pass a WORKSPACE_ROOT
  # spelled through a symlink. Normalising here keeps every later comparison on one
  # spelling without rewriting the TARGET, which must keep its symlink so
  # `resolves_outside` can see it.
  if [ -n "$root" ]; then
    root="$(python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$root" 2>/dev/null || printf '%s' "$root")"
  fi
  if [ -z "$root" ]; then
    printf 'REFUSE: not inside a git work tree\n' >&2
    return 1
  fi

  local target="" owned=() arg
  for arg in "$@"; do
    case "$arg" in
      --owned) ;; # handled below by the loop's next iteration
    esac
  done
  # Parse positionally: the first non-flag is the target, each --owned takes a value.
  local i=1
  while [ $i -le $# ]; do
    arg="${!i}"
    case "$arg" in
      --owned)
        i=$((i+1))
        owned+=("${!i}")
        ;;
      *)
        if [ -z "$target" ]; then target="$arg"; fi
        ;;
    esac
    i=$((i+1))
  done

  if [ -z "$target" ]; then
    printf 'REFUSE: no path given\n' >&2
    return 1
  fi

  if is_forbidden_literal "$target"; then
    printf 'REFUSE: "%s" is a root or empty path; an unset variable here deletes everything\n' "$target" >&2
    return 1
  fi

  # Normalise a relative path against the repo root before comparing.
  case "$target" in
    /*) ;;
    *) target="$root/$target" ;;
  esac

  # Strip a trailing slash so `artifacts/` and `artifacts` compare the same.
  target="${target%/}"

  if [ "$target" = "$root" ]; then
    printf 'REFUSE: "%s" is the repository root\n' "$target" >&2
    return 1
  fi

  if [ ! -e "$target" ] && [ ! -L "$target" ]; then
    printf 'ok: "%s" does not exist; nothing to remove\n' "$target"
    return 0
  fi

  if resolves_outside "$target" "$root"; then
    printf 'REFUSE: "%s" resolves outside %s; a symlink component would move the delete\n' \
      "$target" "$root" >&2
    return 1
  fi

  # BEFORE the ownership check: a symlink that escapes is refused for THAT reason,
  # not for "not yours". The first version ran ownership first, so the selftest's
  # symlink case was refused with the wrong message - it passed the assertion by
  # accident, which is the failure mode this whole task is about.
  if tracks_files_under "$target" "$root"; then
    printf 'REFUSE: "%s" contains files git tracks. A tracked tree is evidence, not temporary:\n' "$target" >&2
    sample_tracked "$target" "$root" | sed 's/^/    /' >&2
    printf '  If this really is a deliberate evidence removal, do it in a reviewed commit,\n' >&2
    printf '  not as cleanup.\n' >&2
    return 1
  fi

  if ! owned_by_task "$target" "${owned[@]+"${owned[@]}"}"; then
    printf 'REFUSE: "%s" is not covered by any --owned root. Pass --owned <dir> for a\n' "$target" >&2
    printf '  directory THIS task created, or explain why the path is yours.\n' >&2
    return 1
  fi

  printf 'ok: "%s" is untracked and covered by an owned root\n' "$target"
  return 0
}

# --- selftest ----------------------------------------------------------------
#
# THE DESTRUCTIVE CASES RUN IN A THROWAWAY REPOSITORY. The brief requires it, and
# it matters: a selftest that deleted from the real tree to prove a guard works
# would be the very accident this script exists to prevent.
selftest() {
  local tmp fails=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN

  local repo="$tmp/repo"
  mkdir -p "$repo/artifacts/ui" "$repo/scratch/mine/nested" "$repo/outside"
  git -C "$repo" init -q
  git -C "$repo" config user.email t@t
  git -C "$repo" config user.name t
  printf 'png\n' > "$repo/artifacts/ui/baseline.png"
  printf 'x\n' > "$repo/scratch/untracked.txt"
  git -C "$repo" add artifacts/ui/baseline.png
  git -C "$repo" commit -qm init
  # The escape target must EXIST before the case runs, or the guard answers
  # "nothing to remove" for the wrong reason. The first version created it after
  # the case, so C passed by accident and C2 failed.
  mkdir -p "$tmp/outside"
  ln -sfn "$tmp/outside" "$repo/scratch/link"

  local out
  expect() { # label want_rc command...
    local label="$1" want="$2"; shift 2
    "$@" >/dev/null 2>&1
    local rc=$?
    if [ "$want" = "$rc" ]; then
      printf 'ok   %s\n' "$label"
    else
      printf 'FAIL %s: want rc=%s got rc=%s\n' "$label" "$want" "$rc"
      fails=$((fails+1))
    fi
  }

  cd "$repo" || return 1

  expect "A: a tracked evidence tree is refused" 1 \
    bash "$SCRIPT_SELF" check-remove artifacts --owned "$repo/artifacts"
  expect "B: the repository root is refused" 1 \
    bash "$SCRIPT_SELF" check-remove "$repo" --owned "$repo"
  expect "C: a symlink out of the repo is refused" 1 \
    bash "$SCRIPT_SELF" check-remove scratch/link --owned "$repo/scratch"
  expect "D: an untracked owned directory is allowed" 0 \
    bash "$SCRIPT_SELF" check-remove scratch/mine --owned "$repo/scratch/mine"
  expect "E: an empty path is refused" 1 \
    bash "$SCRIPT_SELF" check-remove "" --owned "$repo/scratch"
  expect "F: a path with no --owned root is refused" 1 \
    bash "$SCRIPT_SELF" check-remove scratch/untracked.txt

  # Re-run C now that the link exists, and confirm the message names the reason.
  local msg
  msg="$(cd "$repo" && bash "$SCRIPT_SELF" check-remove scratch/link --owned "$repo/scratch" 2>&1)"
  if printf '%s' "$msg" | grep -q "resolves outside"; then
    printf 'ok   C2: the symlink refusal names the reason\n'
  else
    printf 'FAIL C2: the symlink refusal was not named: %s\n' "$msg"
    fails=$((fails+1))
  fi

  # A symlink that points OUTSIDE must be refused even when it is itself untracked.
  expect "C3: a symlink to an outside directory is refused" 1 \
    bash "$SCRIPT_SELF" check-remove scratch/link --owned "$repo/scratch"

  cd - >/dev/null 2>&1 || true

  printf 'workspace-safety selftest: %d failure(s)\n' "$fails"
  [ "$fails" -eq 0 ]
}

# ABSOLUTE, because the selftest changes directory into a throwaway repository and
# a relative path stops resolving there. The first version used the raw
# BASH_SOURCE and every case failed with rc=127.
SCRIPT_SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

case "${1:-}" in
  check-remove)
    shift
    if [ "${1:-}" = "--selftest" ]; then selftest; exit $?; fi
    check_remove "$@"
    ;;
  *)
    usage
    exit 2
    ;;
esac
