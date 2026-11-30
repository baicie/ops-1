# TASK-43C: the highest-privilege workflow is now SHA-pinned

Baseline `main` = `d0516e3f`, 2026-11-30.

## What was measured, and what it is not

The closeout recorded **130 mutable-tag action references detected, 0 pinned**. This
task pinned one file — the one whose blast radius justifies it — and the inventory
went from 130 to **103**.

That is a detection count changing, not "130 fixed". 103 references remain mutable and
are recorded as such.

## Which workflow, and why that one

| workflow | permissions |
|---|---|
| **`staging-preview.yml`** | **`packages: write`, `pull-requests: write`** |
| `release-certification.yml` | `contents: read`, `checks: read`, `actions: read` |
| everything else | `contents: read` |

`staging-preview.yml` is the only workflow that can **push an image** and **write to a
pull request**. A retargeted tag there is not a test failure; it is arbitrary code with
registry write access and the staging secrets in scope.

`release-certification.yml` has no write permission beyond `contents: read` and is left
for the deferred list, with the reason recorded rather than the omission hidden.

## The SHAs, and how they were obtained

Every one was resolved from **the action repository's own git ref**, not from a search
result:

```
gh api repos/<owner>/<repo>/git/ref/tags/<tag> --jq '.object.sha'
# and where .object.type == "tag", one more hop:
gh api repos/<owner>/<repo>/git/tags/<sha> --jq '.object.sha'
```

The second hop matters: an annotated tag's ref points at a **tag object**, not a
commit. `pnpm/action-setup@v4` is such a tag — `f40ffcd9…` is the tag object and
`b906affc…` is the commit. Pinning the first would have produced a reference GitHub
cannot resolve to an action.

| action | pinned commit |
|---|---|
| `actions/checkout` | `11d5960a326750d5838078e36cf38b85af677262` |
| `actions/download-artifact` | `d3f86a106a0bac45b974a628896c90dbdf5c8093` |
| `actions/setup-node` | `49933ea5288caeca8642d1e84afbd3f7d6820020` |
| `actions/upload-artifact` | `ea165f8d65b6e75b540449e92b4886f43607fa02` |
| `docker/build-push-action` | `10e90e3645eae34f1e60eeb005ba3a3d33f178e8` |
| `docker/login-action` | `c94ce9fb468520275223c153574b00df6fe4bcc9` |
| `docker/setup-buildx-action` | `8d2750c68a42422c14e847fe6c8ac0403b4cbd6f` |
| `pnpm/action-setup` | `b906affcce14559ad1aafd4ab0e942779e9f58b1` |
| `dtolnay/rust-toolchain` (`stable` branch) | `39008827e6b4319a349e9a42dfc90579dd25f1ca` |

**27 references pinned** (the same actions appear in several jobs), each keeping its
original tag in a trailing comment so an upgrade is a reviewable diff:

```yaml
uses: docker/build-push-action@10e90e3645eae34f1e60eeb005ba3a3d33f178e8 # v6
```

`dtolnay/rust-toolchain` uses a **branch**, not a tag. A branch is the most mutable
reference of all — it moves on every upstream commit — so pinning it removes the most
risk of any entry in the table.

## What the existing checkers did when the pin landed

Two failed, both correctly.

**`check-l0-discovery`** refused, 27 times:

```
ERROR staging-preview.yml actions/checkout@v4 is pinned now but still in
      tests/ci/l0-unpinned-baseline.json; remove the entry so the baseline does not
      claim a dependency is mutable when it is not
```

That is TASK-49's baseline doing exactly what it was designed for — it cannot rot into
a lie. The baseline was regenerated: **130 → 103**.

**`check-publish-after-failure`** failed because it addressed steps as
`Run actions/setup-node@v4`, and pinning changes that label to
`Run actions/setup-node@<sha>`. The checker was wrong, not the pin: it now matches the
**action repository**, which is stable across pinning. Its counterfactual was re-run —
removing `always()` from the pinned pnpm step still produces exactly one error.

## What is deliberately not done

- **103 references remain mutable.** They are in workflows with `contents: read` only.
  Replacing them wholesale to reach zero is what the brief forbids: it multiplies the
  review surface without a corresponding risk reduction, and a mass mechanical edit is
  exactly where a wrong SHA survives unnoticed.
- **No permission was added or removed.** The pinning is the only change to the
  workflow.
- **`workflow-snapshot` was not disabled.** It observed the change and still runs.

## Deferred, with the reason

| item | why deferred | risk |
|---|---|---|
| 103 remaining mutable refs | all in `contents: read` workflows | low — no registry write, no secrets |
| `release-certification.yml` pinning | read-only permissions | low |
| a scheduled pin-update mechanism | needs an owner and a cadence | drift if never revisited |

None of these is high-privilege, which is the line this task drew.
