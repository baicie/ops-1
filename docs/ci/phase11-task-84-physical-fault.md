# TASK-84 — isolated physical CPU contention scenario

Status: **real Linux execution PASS.** The run is GitHub Actions
`47556434293`, attempt 1, exact head `dc5fa6e3105b71d4dbc7bacc3675bb20ba4f4623`,
job `physical-fault`. The evidence artifact is
`task84-physical-fault-95fc9bbfb4aec6bce05e5b8cd7fd7dcde2072f57` (24,540
bytes). An earlier run at `82bb2350` also passed the live scenario; the current
record cites the run whose head includes the bounded recovery-settle fix. The
local macOS attempt remains `NOT_RUN` because its Docker daemon is absent; the
observed Linux result is the CI artifact, not a local claim.

This is deliberately separate from TASK-70. TASK-70 remains the
`CONTROLLED_TRAPPER_TELEMETRY` drill: its item values are written by a test
script and are not physical CPU observations. TASK-84 does not modify, rename or
delete TASK-70's script, workflow, provisioner or evidence.

## What is actually measured

The isolated Compose stack contains:

- a disposable workload image with a small HTTP CPU workload and a real passive
  Zabbix Agent;
- the workload's cgroup CPU quota: Compose sets `cpus: 0.50`; the harness reads
  the container's real `cpu.max` and requires a finite quota, rather than
  assuming a particular runtime spelling;
- a bounded fault: `/fault/start` spawns a fixed number of burner processes
  inside the same workload cgroup, and `/fault/stop` terminates them;
- Zabbix Agent items reading the same container's
  `/sys/fs/cgroup/cpu.stat`: `usage_usec`, `nr_periods`, `nr_throttled` and
  `throttled_usec`;
- a host-side request sampler that records latency and throughput through the
  real HTTP workload during baseline, fault and recovery.

The observed workload container was read-only, dropped all capabilities, ran as
a non-root user, and had CPU/memory/PID limits. The Zabbix Agent is passive; the
harness did not inject values through a trapper item. The workload and agent
share the container cgroup, which is what makes the cgroup counters the right
physical target.

This is **CPU contention with a cgroup quota**, not a hardware failure and not a
production incident. It is intentionally a test-only workload.

## Ground truth

`task84-ground-truth.json` and the `fault` block in `task84-evidence.json` carry:

```json
{
  "injectedFaultKind": "CPU_CONTENTION_WITH_CGROUP_QUOTA",
  "startTime": "<actual /fault/start response>",
  "endTime": "<actual /fault/stop response>",
  "targetEntity": "container:task84-workload",
  "expectedImpact": {
    "cpuUsageMustRise": true,
    "latencyMustRise": true,
    "throughputMustFall": true,
    "throttlingRequired": true,
    "cpuUtilizationAtLeast": 0.25,
    "latencyP95MultiplierAtLeast": 1.15,
    "minimumThrottledPeriods": 1,
    "recoveryLatencyMultiplierAtMost": 1.6,
    "recoveryCpuMultiplierAtMost": 1.6
  },
  "actualObservedImpact": {
    "baseline": { "latencyP95Ms": "...", "throughputPerSecond": "...", "cpuUtilization": "..." },
    "fault": { "latencyP95Ms": "...", "throughputPerSecond": "...", "cpuUtilization": "...", "throttledPeriods": "..." },
    "recovery": { "latencyP95Ms": "...", "throughputPerSecond": "...", "cpuUtilization": "..." },
    "faultToBaseline": { "latencyP95Multiplier": "...", "throughputRatio": "..." },
    "recoveryVsBaseline": { "latencyP95Multiplier": "...", "cpuUtilizationMultiplier": "..." },
    "recoveryObserved": true
  }
}
```

The observed run recorded:

| field | baseline | fault | recovery |
|---|---:|---:|---:|
| request latency p95 (ms) | 36.704510 | 149.387875 | 41.888372 |
| request throughput/s | 3.998001 | 3.641329085 | 3.99840064 |
| cgroup CPU cores | 0.193120778 | 0.49915582 | 0.190175249 |
| CPU quota utilization | 0.386241556 | 0.998311641 | 0.380350498 |
| throttled periods | 8 | 100 | 7 |
| throttled time (usec) | 431,205 | 35,158,793 | 370,379 |

The fault window was `2026-12-05T18:55:09.036Z` through
`2026-12-05T18:55:22.218Z`; recovery sampling began after a bounded 1 s settle
window at `2026-12-05T18:55:23.220Z`, so a request started under the fault
cannot be counted as a recovery observation. The target was
`container:task84-workload`; the cgroup quota was `50000 100000` (0.5 cores);
`stopObserved` was true, `activeAfterStop` was false, and
`recoverySettleSeconds` was `1`. The verifier recomputed the impact from the
raw counters and request samples and returned `PASS`; it did not take the
writer's summary on trust. The exact ratios were `4.070014148` fault/baseline
latency, `0.910787437` fault/baseline throughput, `1.14123229` recovery/baseline
latency and `0.984747736` recovery/baseline CPU.

## Evidence paths

The runner writes into `TASK84_ARTIFACT_DIR` (default: `mktemp -d` under
`$RUNNER_TEMP`). Nothing is written into the tracked `artifacts/` tree. The
observed artifact contains 15 files and no API token or password; Compose logs
redact the database password.

Files:

| file | content |
|---|---|
| `task84-evidence.json` | final PASS/FAIL record, phases, target, source, raw series, ground truth and observed impact |
| `task84-ground-truth.json` | injection kind, real start/end, target entity, expected and observed impact |
| `task84-zabbix-history.json` | raw `history.get` observations, item ids and host id |
| `task84-request-samples.jsonl` | per-request latency/status samples used for throughput |
| `task84-zabbix-provision.json` | host/item ids and passive-agent state (no API token) |
| `task84-verifier.log` | verifier receipt or exact rejection |
| `task84-compose.log`, `task84-compose-ps.txt`, `task84-compose-images.txt` | teardown evidence |
| `task84-not-run.json` | written instead of evidence when Docker is unavailable |

The workflow uploads the directory as
`task84-physical-fault-${{ github.sha }}` for 30 days. A reviewed real bundle,
if one is later promoted into the repository, belongs under
`artifacts/phase11/task84-physical-fault-<short-sha>/`; that path is reserved and
is not claimed by this local run.

## Commands

Unit/counterexample checks (no Docker):

```bash
node --test tests/ci/task84/verify_task84_evidence.test.mjs
python3 -m py_compile \
  tests/ci/task84/physical_fault.py \
  tests/ci/task84/provision.py \
  tests/ci/task84/zabbix_client.py
bash -n tests/ci/task84_physical_fault.sh
```

Real Linux Docker run:

```bash
bash tests/ci/task84_physical_fault.sh
```

Local result for this task: **`NOT_RUN`** because the local Docker daemon is
absent. The script exits 2 and writes `task84-not-run.json`; it does not fall
back to the TASK-70 trapper, host CPU, or a mocked value. The real result is the
Linux artifact above.

## Acceptance rules

The verifier requires all of:

- a finite cgroup-v2 quota and a real container target;
- baseline, fault and recovery windows with request and counter samples;
- fault CPU utilization at least `0.25` of the quota;
- a fault latency p95 multiplier of at least `1.15`;
- at least one throttled period during the fault;
- latency and CPU recovery within the declared multipliers after stop;
- `activeAfterStop: false` and a real stop timestamp;
- no null or missing series converted to zero;
- capture host id matching the ground-truth target host;
- `ZABBIX_AGENT_PASSIVE_CGROUP` provenance, never a trapper source.

Counterexamples are executable in
`tests/ci/task84/verify_task84_evidence.test.mjs`: wrong window, wrong entity,
missing series, null sample, measured zero, absent throttling, non-recovery,
claimed-impact mismatch, still-active fault, trapper source and a non-fault
kind.

## Risks and limits

- The local daemon is unavailable; the real result is the Linux CI artifact, not
  a local execution.
- The scenario is user-space CPU contention under a cgroup quota, not a
  hardware CPU failure.
- It uses the real Zabbix Agent and Zabbix JSON-RPC `history.get`; it does not
  add a new Kernel, Gateway, plugin or database path.
- It requires cgroup v2 and a finite `cpu.max`. The runner fails closed if
  either is absent; it does not substitute host-wide `/proc/stat`.
- The test stack uses digest-pinned Zabbix 7.0 / PostgreSQL images and Debian's
  packaged Zabbix Agent in the workload image. These are test-only dependencies
  and are not release artifacts.
- No production workload is contacted, and no fault injection is available
  through a product endpoint.
- This is real physical CPU contention under a cgroup quota, but it is an
  isolated test service; it is not a hardware-failure or production incident.
