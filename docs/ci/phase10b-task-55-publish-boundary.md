# TASK-55: the publish transaction boundary

Baseline `main` = `69a24cfb`, 2026-11-30.

## What TASK-37 made visible, and what it also made possible

TASK-37 added `always()` to the publish step so that a skipped publish would stop
hiding the capacity deadlock. That was right, and the fix is kept.

What it also did was make the step **unconditional**. On a failed platform deploy the
step still ran `scripts/publish-data-plugins.sh`, and that script ends in:

```
opsctl deploy <plugin> <version> --replicas 1 --wait --activate
```

So a release whose kernel did not come up would **install and activate a plugin
against whatever kernel happened to be running** — which on that path is the previous
release. Two versions, one host, and the gateway routing on the plugin's activation
revision.

## The rule this implements

The brief separates three states and allows only some transitions between them:

| state | on a failed platform deploy |
|---|---|
| observation — capacity diagnostic, host status, deployment queries | **allowed** |
| build — web assets and the bundle archive, in the runner | **allowed** |
| mutation — install, deploy, activate, route change | **not allowed** |

The split follows that exactly.

## The two steps

`Publish the data plugin bundles` became:

**`Build the data plugin bundles`** — `if: always() && inputs.verify_only != true`

Builds the web assets, checks `remoteEntry.js` exists, `bash -n` the publish script,
and produces `/tmp/opsweave-data-plugins.tgz`. It touches no host: no `scp`, no
`ssh`. This is the evidence a failed run needs, and it still runs.

**`Install the data plugin bundles`** — `if: always() && inputs.verify_only != true && steps.deploy.outcome == 'success'`

The `scp` and the remote publish. Gated on the platform having come up **for this
sha**.

## Why `outcome` and not `outputs.result`

The deploy step carries `continue-on-error: true`, so:

- `steps.deploy.outcome` is what the step actually did, `success` or `failure`
- `steps.deploy.outputs.result` is written only on the success path

`outcome` is also the field the fallback step already gates on
(`steps.deploy.outcome == 'failure'`), so both sides of the deploy read the same
signal. Using `outputs.result` here would have worked on the happy path and silently
diverged on the fallback path.

## A skipped step, not a failed one

When the platform deploy did not succeed, the install step is **skipped**. A red step
would claim the plugin installation is broken; the truth is that it was not
attempted, because the platform under it is not this release. The distinction is the
one `docs/ci/phase10b-fallback-gating.md` drew for the transfer fallback.

## The checker, and its counterfactual

`tests/ci/check-publish-after-failure.mjs` asserts both halves:

| assertion | failure it catches |
|---|---|
| the BUILD step carries `always()` | a failed deploy hides the evidence again (the TASK-37 defect) |
| the INSTALL step requires `steps.deploy.outcome == 'success'` | a plugin installed against a kernel that is not this release |

Measured, removing the install gate:

```
ERROR Install the data plugin bundles: condition "always() && inputs.verify_only != true"
      does not require steps.deploy.outcome == 'success'; without it a plugin is
      installed and activated against whatever kernel happened to be running
publish-after-failure: 1 error(s)
```

With the gate: `0 error(s)`, selftest `5/5`.

The checker also refuses to pass when the step is **renamed**, which is how the split
itself was noticed rather than silently accepted:

```
ERROR step "Publish the data plugin bundles" not found; it is listed as one that must
      run after a failure, so either it was renamed (update this list) or deleted
```

## What this does not do

- **No independent plugin release.** The brief allows a release that is deliberately
  decoupled from the kernel, but only with its own target kernel identity, a
  compatibility statement and explicit intent. None of that exists here, so a plugin
  release stays bound to the platform release.
- **Not verified on the real host.** The previous staging failure is
  `RELEASE_IDENTITY` (registry credential, `BLOCKED_AUTH`), so the install step was
  already being skipped for that reason. What this changes is the *other* path — a
  capacity failure — and that path is asserted by the checker, not observed.
- **`verify_only` still allows no mutation at all**, unchanged.
