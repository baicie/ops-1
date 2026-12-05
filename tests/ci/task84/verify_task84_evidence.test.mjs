import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvidence } from './verify_task84_evidence.mjs';

const PHASES = {
  baseline: {
    startTime: '2026-12-06T10:00:00Z',
    endTime: '2026-12-06T10:00:04Z',
    requests: [
      { observedAt: '2026-12-06T10:00:00.500Z', phase: 'baseline', status: 200, latencyMs: 10 },
      { observedAt: '2026-12-06T10:00:01.500Z', phase: 'baseline', status: 200, latencyMs: 11 },
      { observedAt: '2026-12-06T10:00:02.500Z', phase: 'baseline', status: 200, latencyMs: 12 },
    ],
  },
  fault: {
    startTime: '2026-12-06T10:00:04Z',
    endTime: '2026-12-06T10:00:10Z',
    requests: [
      { observedAt: '2026-12-06T10:00:04.500Z', phase: 'fault', status: 200, latencyMs: 24 },
      { observedAt: '2026-12-06T10:00:05.500Z', phase: 'fault', status: 200, latencyMs: 30 },
      { observedAt: '2026-12-06T10:00:06.500Z', phase: 'fault', status: 200, latencyMs: 28 },
    ],
  },
  recovery: {
    startTime: '2026-12-06T10:00:11Z',
    endTime: '2026-12-06T10:00:15Z',
    requests: [
      { observedAt: '2026-12-06T10:00:11.500Z', phase: 'recovery', status: 200, latencyMs: 12 },
      { observedAt: '2026-12-06T10:00:12.500Z', phase: 'recovery', status: 200, latencyMs: 13 },
      { observedAt: '2026-12-06T10:00:13.500Z', phase: 'recovery', status: 200, latencyMs: 14 },
    ],
  },
};

const SERIES = {
  usage_usec: [
    { occurredAt: '2026-12-06T10:00:00Z', value: '100000' },
    { occurredAt: '2026-12-06T10:00:03Z', value: '400000' },
    { occurredAt: '2026-12-06T10:00:04Z', value: '500000' },
    { occurredAt: '2026-12-06T10:00:09Z', value: '2500000' },
    { occurredAt: '2026-12-06T10:00:11Z', value: '2600000' },
    { occurredAt: '2026-12-06T10:00:14Z', value: '2900000' },
  ],
  nr_periods: [
    { occurredAt: '2026-12-06T10:00:00Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:03Z', value: '3' },
    { occurredAt: '2026-12-06T10:00:04Z', value: '4' },
    { occurredAt: '2026-12-06T10:00:09Z', value: '14' },
    { occurredAt: '2026-12-06T10:00:11Z', value: '15' },
    { occurredAt: '2026-12-06T10:00:14Z', value: '18' },
  ],
  nr_throttled: [
    { occurredAt: '2026-12-06T10:00:00Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:03Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:04Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:09Z', value: '5' },
    { occurredAt: '2026-12-06T10:00:11Z', value: '5' },
    { occurredAt: '2026-12-06T10:00:14Z', value: '5' },
  ],
  throttled_usec: [
    { occurredAt: '2026-12-06T10:00:00Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:03Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:04Z', value: '0' },
    { occurredAt: '2026-12-06T10:00:09Z', value: '3000' },
    { occurredAt: '2026-12-06T10:00:11Z', value: '3000' },
    { occurredAt: '2026-12-06T10:00:14Z', value: '3000' },
  ],
};

function evidence(overrides = {}) {
  const base = {
    schema: 'opsweave.task84.physical-fault/v1',
    runStatus: 'PENDING',
    target: {
      entity: 'container:task84-workload',
      containerId: 'abc123',
      cgroup: { version: 'v2', quotaCores: 0.5, cpuMax: '50000 100000' },
    },
    fault: {
      injectedFaultKind: 'CPU_CONTENTION_WITH_CGROUP_QUOTA',
      startTime: PHASES.fault.startTime,
      endTime: PHASES.fault.endTime,
      targetEntity: 'container:task84-workload',
      targetHostId: '42',
      expectedImpact: {
        cpuUsageMustRise: true,
        latencyMustRise: true,
        throughputMustFall: true,
        throttlingRequired: true,
        cpuUtilizationAtLeast: 0.25,
        latencyP95MultiplierAtLeast: 1.15,
        minimumThrottledPeriods: 1,
        recoveryLatencyMultiplierAtMost: 1.6,
        recoveryCpuMultiplierAtMost: 1.6,
      },
      stopObserved: true,
      activeAfterStop: false,
      recoverySettleSeconds: 1,
    },
    phases: PHASES,
    telemetry: { source: 'ZABBIX_AGENT_PASSIVE_CGROUP', series: SERIES },
  };
  const merged = { ...base, ...overrides };
  merged.fault = { ...base.fault, ...(overrides.fault ?? {}) };
  merged.fault.expectedImpact = { ...base.fault.expectedImpact, ...(overrides.fault?.expectedImpact ?? {}) };
  merged.telemetry = { ...base.telemetry, ...(overrides.telemetry ?? {}) };
  merged.phases = {
    baseline: { ...PHASES.baseline, ...(overrides.phases?.baseline ?? {}) },
    fault: { ...PHASES.fault, ...(overrides.phases?.fault ?? {}) },
    recovery: { ...PHASES.recovery, ...(overrides.phases?.recovery ?? {}) },
  };
  return merged;
}

test('success: a real baseline/fault/recovery record passes', () => {
  const verdict = verifyEvidence(evidence());
  assert.equal(verdict.status, 'PASS');
  assert.equal(verdict.impact.fault.throttledPeriods, 5);
  assert.equal(verdict.counters.faultUsageDeltaUsec, 2_000_000);
});

test('wrong window: no request or usage sample in the declared fault window is rejected', () => {
  const bad = evidence();
  bad.phases.fault = {
    startTime: '2026-12-06T10:00:04Z',
    endTime: '2026-12-06T10:00:04.001Z',
    requests: [],
  };
  assert.throws(() => verifyEvidence(bad), /ground-truth fault window|no request samples|no cpu usage observations/);
});

test('wrong entity: a capture for another host is rejected', () => {
  const capture = { hostId: '99', series: SERIES };
  assert.throws(() => verifyEvidence(evidence(), capture), /capture hostId does not match/);
});

test('a capture that disagrees with the evidence series is rejected', () => {
  const capture = { hostId: '42', series: { ...SERIES, usage_usec: SERIES.usage_usec.slice(0, 2) } };
  assert.throws(() => verifyEvidence(evidence(), capture), /capture series usage_usec disagrees/);
});

test('wrong entity: a target that disagrees with ground truth is rejected', () => {
  const bad = evidence();
  bad.fault.targetEntity = 'container:some-other';
  assert.throws(() => verifyEvidence(bad), /target entity does not match/);
});

test('a missing series is NO_DATA and cannot be zero', () => {
  const bad = evidence();
  bad.telemetry.series = { ...SERIES };
  delete bad.telemetry.series.nr_throttled;
  assert.throws(() => verifyEvidence(bad), /nr_throttled is missing/);
});

test('a baseline without a throttling counter is accepted, but fault throttling remains required', () => {
  const baselineZero = evidence();
  baselineZero.telemetry.series = {
    ...SERIES,
    throttled_usec: SERIES.throttled_usec.filter((row) => row.occurredAt >= PHASES.fault.startTime),
  };
  assert.equal(verifyEvidence(baselineZero).status, 'PASS');

  const noFault = evidence();
  noFault.telemetry.series = {
    ...SERIES,
    throttled_usec: SERIES.throttled_usec.filter((row) => row.occurredAt < PHASES.fault.startTime),
  };
  assert.throws(() => verifyEvidence(noFault), /fault has no throttled_usec observations/);
});

test('a null sample is not a measured zero', () => {
  const bad = evidence();
  bad.telemetry.series = { ...SERIES, nr_throttled: [...SERIES.nr_throttled] };
  bad.telemetry.series.nr_throttled[3] = { occurredAt: '2026-12-06T10:00:09Z', value: null };
  assert.throws(() => verifyEvidence(bad), /null sample/);
});

test('a measured zero is preserved and is not treated as missing', () => {
  const verdict = verifyEvidence(evidence());
  assert.equal(verdict.counters.zeroValuePresent, true);
});

test('a writer-computed actualObservedImpact is still checked against the raw record', () => {
  const bad = evidence();
  bad.fault.actualObservedImpact = {
    ...verifyEvidence(bad).impact,
    baseline: { ...verifyEvidence(bad).impact.baseline, latencyP95Ms: 1 },
  };
  assert.throws(() => verifyEvidence(bad), /actualObservedImpact\.baseline\.latencyP95Ms/);
});

test('missing throttling with a required fault is rejected', () => {
  const bad = evidence();
  bad.telemetry.series = {
    ...SERIES,
    nr_throttled: SERIES.nr_throttled.map((row) => ({ ...row, value: '0' })),
    throttled_usec: SERIES.throttled_usec.map((row) => ({ ...row, value: '0' })),
  };
  assert.throws(() => verifyEvidence(bad), /throttled periods|below expected/);
});

test('a run that did not recover is rejected', () => {
  const bad = evidence();
  bad.phases = {
    ...PHASES,
    recovery: {
      ...PHASES.recovery,
      requests: PHASES.recovery.requests.map((row) => ({ ...row, latencyMs: 40 })),
    },
  };
  assert.throws(() => verifyEvidence(bad), /recovery latency multiplier/);
});

test('recovery sampled at the stop instant is rejected as not settled', () => {
  const bad = evidence();
  bad.phases = {
    ...PHASES,
    recovery: {
      ...PHASES.recovery,
      startTime: PHASES.fault.endTime,
      requests: PHASES.recovery.requests.map((row) => ({
        ...row,
        observedAt: row.observedAt.replace('10:00:11.500', '10:00:10.500'),
      })),
    },
  };
  assert.throws(() => verifyEvidence(bad), /bounded settle window/);
});

test('a missing or unbounded settle window is rejected', () => {
  const missing = evidence();
  delete missing.fault.recoverySettleSeconds;
  assert.throws(() => verifyEvidence(missing), /recoverySettleSeconds/);

  const unbounded = evidence({ fault: { recoverySettleSeconds: 60 } });
  assert.throws(() => verifyEvidence(unbounded), /recoverySettleSeconds/);
});

test('a microsecond request timestamp is compared at millisecond precision', () => {
  const accurate = evidence();
  accurate.phases = {
    ...PHASES,
    baseline: {
      ...PHASES.baseline,
      startTime: '2026-12-06T10:00:00.123456Z',
      requests: PHASES.baseline.requests.map((row, index) => ({
        ...row,
        observedAt: `2026-12-06T10:00:0${index}.${String(123456 + index).padStart(6, '0')}Z`,
      })),
    },
  };
  const verdict = verifyEvidence(accurate);
  assert.equal(verdict.status, 'PASS');
});

test('a stopped fault that remains active is rejected', () => {
  const bad = evidence({ fault: { activeAfterStop: true } });
  assert.throws(() => verifyEvidence(bad), /still active after stop/);
});

test('a missing stop observation is rejected', () => {
  const bad = evidence({ fault: { stopObserved: false } });
  assert.throws(() => verifyEvidence(bad), /stop was not observed/);
});

test('a trapper-style source is rejected even when the numbers look plausible', () => {
  const bad = evidence({ telemetry: { source: 'ZABBIX_TRAPPER' } });
  assert.throws(() => verifyEvidence(bad), /telemetry source is not/);
});

test('a non-fault kind cannot use physical CPU evidence', () => {
  const bad = evidence({ fault: { injectedFaultKind: 'CONTROLLED_TRAPPER_TELEMETRY' } });
  assert.throws(() => verifyEvidence(bad), /injectedFaultKind is not/);
});
