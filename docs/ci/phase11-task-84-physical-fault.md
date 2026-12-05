# TASK-84 — isolated physical CPU contention scenario

Status: **real Linux execution PASS.** The run is GitHub Actions
`47552385864`, attempt 1, exact head `82bb2350707b1d0ab17d86352218bcb474920c59`,
job `physical-fault`. The evidence artifact is
`task84-physical-fault-a4981ec13fa6102db3213880765421ad11544896` (artifact
`15946062850`, 24,715 bytes). The local macOS attempt remains `NOT_RUN` because
its Docker daemon is absent; the observed Linux result is the CI artifact, not
a local claim.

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
| request latency p95 (ms) | 36.901716 | 194.556065 | 43.425582 |
| request throughput/s | 3.997601439 | 3.661327231 | 3.997201959 |
| cgroup CPU cores | 0.181847427 | 0.501173274 | 0.183127391 |
| CPU quota utilization | 0.363694855 | 1.002346548 | 0.366254782 |
| throttled periods | 5 | 121 | 6 |
| throttled time (usec) | 413,828 | 41,626,647 | 209,451 |

The fault window was `2026-12-05T18:15:15.634Z` through
`2026-12-05T18:15:28.744Z`; the target was
`container:task84-workload`; the Zabbix host id was `10683`; the cgroup quota
was `50000 100000` (0.5 cores); `stopObserved` was true and `activeAfterStop`
was false. The verifier recomputed the impact from the raw counters and request
samples and returned `PASS`; it did not take the writer's summary on trust.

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
