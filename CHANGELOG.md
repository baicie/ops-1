# Changelog

## Unreleased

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
