# Changelog

## Unreleased

- Added [single-probe private networking](docs/adr/ADR-059-private-probe-link.md) for isolated cache-only nodes. Drain first and explicitly configure the bridge, probe IP, enforcing profile and single-instance limit. The [single-host exercise](docs/ui/opsweave-p3-site.md) verified a 503 alert, an inconclusive timeout, confirmed recovery and cleanup. No collection remains active.

- Split runtime and language assets in both Zeus applications. The [C5 measurements](docs/ui/opsweave-p345-c5.md) include two paired comparisons and separate 30-minute and two-hour observations. Cache-only nodes can pin a pre-approved internal bridge. Drain existing instances before changing this setting.

- Added [a local cluster history preview and offline incident replay](docs/ui/opsweave-p345.md), clarified Zeus fleet status and improved chart updates. Node can require exact cached image references. The initial candidate stopped before site deployment.

- Added optional Linux receive and transmit rates to node details, HTTP alerts that clear on confirmed recovery, and more efficient Zeus navigation and overview rendering. Upgrade Kernel before enabling `OPSWEAVE_NODE_NETWORK_SCOPE=host`. See the [single-host development review](docs/ui/opsweave-p012.md) for the measurements, limits and migration order.

- Recorded [initial Zeus development acceptance](docs/ui/zeus-initial.md) for the 65 existing entries. New local checks cover the first build, same-version recovery, resource lifetime, plugin behavior and real node and worker processes. Release approval and two-version rehearsal remain independent.

- Both web applications and the three bundled plugin frontends now build exclusively with Zeus Native and Zeus UI. Hosts reject unsupported extension entries before fetching their scripts. Rebuild and re-sign older plugins under new versions before activating them. Recovery requires a verified compatible Zeus release. See [migration requirements](docs/ui/zeus-only.md).

- Removed developer details and a preview host from tracked examples, diagnostics and reports. Added [repository privacy checks](docs/standards/12-repository-privacy.md).
- Preview jobs require a configured origin and dedicated credentials. [Configure staging](contracts/staging-preview.md) before deploying or verifying. Public preview links are optional.
- Restored authenticated access to Ops routes. Node charts use the requested observation window and split at restarts. Fleet totals follow desired instances, and late responses cannot replace a different node's data.
- Rebuilding a rollback target retains its placement rules and replica count by default. See the [deployment and downgrade notes](contracts/ops-observation-recovery-v1.md).

## 0.0.1 — Platform Foundation

- Rust Kernel with PostgreSQL desired/observed/effective state, RBAC, audit and operation receipts.
- Signed plugin bundles, immutable registry, lifecycle: stage, deploy, activate, disable, enable, upgrade, rollback, uninstall.
- Node Runtime with Docker OCI adapter, enrollment, heartbeat, health probes, resource limits and private data proxy.
- Two Node Runtime reference placement, readiness-gated Gateway routing, signed log cursors and SSE.
- React Shell with dynamic signed remote extensions, Ops Center, responsive design system and Bootstrap Diagnostics.
- Java 21 Spring Boot, Go and TypeScript Runtime v1 hello plugins with real OCI images.
- `opsctl` recovery CLI, contract validation, runtime conformance, two-node failover and Playwright visual tests.
- Review remediation: atomic enrollment-token consumption, node lease/quarantine, data-endpoint allowlist/SSRF guard, publisher-revocation fail-closed routing, login throttling, tiered body limits, forced non-root containers, SSE revocation checks, path/response bounds, basic capacity reservation, CI web-job fix and expanded checks.
