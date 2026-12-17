#!/usr/bin/env node
/**
 * TASK-84 evidence verifier.
 *
 * It is pure: no Docker, Zabbix or network access. It recomputes the claims from
 * the recorded cgroup counters and request records, so a writer cannot merely
 * fill in a flattering actualObservedImpact.
 *
 * Rejections include:
 *   - an injection window with no real CPU sample (wrong window);
 *   - a capture whose host id differs from ground truth (wrong entity);
 *   - a missing/null series presented as zero (NO_DATA vs measured 0);
 *   - a run whose latency/CPU did not recover after the burners stopped;
 *   - claimed metrics that disagree with the raw record.
 */

import { readFileSync } from 'node:fs';
import { isEntryPoint } from '../lib/is-entry-point.mjs';

const REQUIRED_SERIES = ['usage_usec', 'nr_periods', 'nr_throttled', 'throttled_usec'];

function fail(message) {
  throw new Error(message);
}

function parseTime(value, label) {
  if (typeof value !== 'string') fail(`${label} is not an ISO timestamp`);
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) fail(`${label} is not a valid ISO timestamp`);
  return millis;
}

function round9(value) {
  return Math.round(value * 1e9) / 1e9;
}

function roundMillis(epochMillis) {
  return Math.round(epochMillis);
}

function p95(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

function numericRows(key, rows) {
  if (!Array.isArray(rows)) fail(`telemetry series ${key} is missing (NO_DATA, not zero)`);
  const out = [];
  for (const row of rows) {
    if (row.value === null || row.value === undefined || row.value === '') {
      fail(`telemetry series ${key} contains a null sample; missing data is not zero`);
    }
    const value = Number(row.value);
    if (!Number.isFinite(value)) fail(`telemetry series ${key} contains a non-numeric sample`);
    out.push({ ms: parseTime(row.occurredAt, `${key}.occurredAt`), value });
  }
  out.sort((a, b) => a.ms - b.ms);
  return out;
}

function phaseTimes(evidence, name) {
  const phase = evidence.phases?.[name];
  if (!phase) fail(`phase ${name} is missing`);
  const start = parseTime(phase.startTime, `phases.${name}.startTime`);
  const end = parseTime(phase.endTime, `phases.${name}.endTime`);
  if (!(end > start)) fail(`phase ${name} has an empty or reversed window`);
  const roundedStart = roundMillis(start);
  const roundedEnd = roundMillis(end);
  return { start: roundedStart, end: roundedEnd, rawStart: start, rawEnd: end, phase };
}

function requestSummary(phase, name, start, end) {
  if (!Array.isArray(phase.requests)) fail(`phase ${name}.requests is missing`);
  if (phase.requests.length === 0) fail(`phase ${name} has no request samples`);
  const successful = [];
  for (const row of phase.requests) {
    const observed = parseTime(row.observedAt, `${name}.requests.observedAt`);
    if (observed < start || observed > end) fail(`phase ${name} contains a request outside its declared window`);
    if (row.phase !== name) fail(`phase ${name} contains a request labelled ${row.phase}`);
    if (row.status === 200 && Number.isFinite(Number(row.latencyMs))) successful.push(Number(row.latencyMs));
  }
  if (successful.length === 0) fail(`phase ${name} has no successful request samples`);
  return {
    requestCount: phase.requests.length,
    successCount: successful.length,
    latencyP95Ms: round9(p95(successful)),
    throughputPerSecond: round9(successful.length / Math.max((end - start) / 1000, 1e-9)),
  };
}

function metricWindow(series, key, start, end) {
  const rows = numericRows(key, series[key]).filter((row) => row.ms >= start && row.ms <= end);
  if (rows.length < 2) return { observed: false, absenceReason: 'NO_DATA', sampleCount: rows.length };
  const first = rows[0];
  const last = rows[rows.length - 1];
  const elapsed = (last.ms - first.ms) / 1000;
  if (!(elapsed > 0)) return { observed: false, absenceReason: 'INVALID_TIMESTAMPS', sampleCount: rows.length };
  return {
    observed: true,
    sampleCount: rows.length,
    firstValue: first.value,
    lastValue: last.value,
    delta: last.value - first.value,
    elapsedSeconds: elapsed,
  };
}

function telemetryWindow(series, start, end, quotaCores) {
  const usage = metricWindow(series, 'usage_usec', start, end);
  const periods = metricWindow(series, 'nr_periods', start, end);
  const throttled = metricWindow(series, 'nr_throttled', start, end);
  const throttledUsec = metricWindow(series, 'throttled_usec', start, end);
  let cpuCores = null;
  let cpuUtilization = null;
  if (usage.observed && quotaCores > 0) {
    cpuCores = usage.delta / (usage.elapsedSeconds * 1_000_000);
    cpuUtilization = cpuCores / quotaCores;
  }
  return {
    usage,
    periods,
    throttled,
    cpuCores: cpuCores === null ? null : round9(cpuCores),
    cpuUtilization: cpuUtilization === null ? null : round9(cpuUtilization),
    throttledPeriods: throttled.observed ? round9(throttled.delta) : null,
    throttledUsec: throttledUsec.observed ? round9(throttledUsec.delta) : null,
  };
}

function impact(phaseName, phase, telemetry) {
  const request = requestSummary(phase, phaseName, parseTime(phase.startTime, 'start'), parseTime(phase.endTime, 'end'));
  return {
    requestCount: request.requestCount,
    successCount: request.successCount,
    latencyP95Ms: request.latencyP95Ms,
    throughputPerSecond: request.throughputPerSecond,
    cpuCores: telemetry.cpuCores,
    cpuUtilization: telemetry.cpuUtilization,
    throttledPeriods: telemetry.throttledPeriods,
    throttledUsec: telemetry.throttledUsec,
  };
}

export function summarizeEvidence(evidence) {
  if (!evidence || evidence.schema !== 'opsweave.task84.physical-fault/v1') {
    fail('schema is not opsweave.task84.physical-fault/v1');
  }
  if (!['PENDING', 'PASS'].includes(evidence.runStatus)) fail(`runStatus is not PENDING/PASS: ${JSON.stringify(evidence.runStatus)}`);
  if (evidence.fault?.injectedFaultKind !== 'CPU_CONTENTION_WITH_CGROUP_QUOTA') {
    fail(`injectedFaultKind is not CPU_CONTENTION_WITH_CGROUP_QUOTA: ${JSON.stringify(evidence.fault?.injectedFaultKind)}`);
  }
  if (evidence.telemetry?.source !== 'ZABBIX_AGENT_PASSIVE_CGROUP') {
    fail(`telemetry source is not ZABBIX_AGENT_PASSIVE_CGROUP: ${JSON.stringify(evidence.telemetry?.source)}`);
  }
  if (evidence.target?.cgroup?.version !== 'v2') fail('target cgroup is not v2');
  const quotaCores = Number(evidence.target?.cgroup?.quotaCores);
  if (!(quotaCores > 0)) fail('target cgroup quota is not finite and positive');
  const baseline = phaseTimes(evidence, 'baseline');
  const fault = phaseTimes(evidence, 'fault');
  const recovery = phaseTimes(evidence, 'recovery');
  if (!(baseline.end <= fault.start)) fail('baseline ends after the fault starts');
  const settleSeconds = Number(evidence.fault?.recoverySettleSeconds);
  if (!Number.isFinite(settleSeconds) || settleSeconds <= 0 || settleSeconds > 5) {
    fail('fault.recoverySettleSeconds is missing or outside the bounded settle window');
  }
  if (!(recovery.start - fault.end >= Math.floor(settleSeconds * 1000))) {
    // A stopped burner is not a drained workload. Sampling recovery at the stop
    // instant would count a fault-time request that was already in flight as a
    // recovery observation, so the tail would decide the verdict.
    fail('recovery starts before the bounded settle window after the fault ends');
  }
  if (evidence.fault?.startTime !== evidence.phases?.fault?.startTime
      || evidence.fault?.endTime !== evidence.phases?.fault?.endTime) {
    fail('ground-truth fault window does not equal the fault phase window');
  }
  const expected = evidence.fault?.expectedImpact ?? {};
  if (expected.cpuUsageMustRise !== true) fail('expectedImpact.cpuUsageMustRise must be true');
  if (expected.latencyMustRise !== true) fail('expectedImpact.latencyMustRise must be true');
  if (expected.throughputMustFall !== true) fail('expectedImpact.throughputMustFall must be true');

  const series = evidence.telemetry?.series ?? {};
  for (const key of REQUIRED_SERIES) {
    if (!Object.prototype.hasOwnProperty.call(series, key)) fail(`telemetry series ${key} is missing (NO_DATA, not zero)`);
  }
  const baselineTelemetry = telemetryWindow(series, baseline.start, baseline.end, quotaCores);
  const faultTelemetry = telemetryWindow(series, fault.start, fault.end, quotaCores);
  const recoveryTelemetry = telemetryWindow(series, recovery.start, recovery.end, quotaCores);
  if (!baselineTelemetry.usage.observed) fail('baseline has no cpu usage observations (NO_DATA)');
  // A Zabbix history series begins at its first reported value. A host that
  // has never been throttled therefore has no baseline `throttled_usec` rows;
  // that absence is not a zero and is not a fault-phase failure. Throttling is
  // required only where the scenario expects it: the fault phase, and the
  // recovery phase must be observable once the counter exists.
  for (const [name, value] of [['fault', faultTelemetry], ['recovery', recoveryTelemetry]]) {
    if (!value.usage.observed) fail(`${name} has no cpu usage observations (NO_DATA)`);
    if (!value.throttled.observed) fail(`${name} has no throttle counter observations (NO_DATA)`);
    if (value.throttledUsec === null) fail(`${name} has no throttled_usec observations (NO_DATA)`);
  }

  const baselineImpact = impact('baseline', baseline.phase, baselineTelemetry);
  const faultImpact = impact('fault', fault.phase, faultTelemetry);
  const recoveryImpact = impact('recovery', recovery.phase, recoveryTelemetry);
  const latencyMultiplier = baselineImpact.latencyP95Ms > 0
    ? faultImpact.latencyP95Ms / baselineImpact.latencyP95Ms : null;
  const throughputRatio = baselineImpact.throughputPerSecond > 0
    ? faultImpact.throughputPerSecond / baselineImpact.throughputPerSecond : null;
  const recoveryLatencyMultiplier = baselineImpact.latencyP95Ms > 0
    ? recoveryImpact.latencyP95Ms / baselineImpact.latencyP95Ms : null;
  const recoveryCpuMultiplier = baselineImpact.cpuUtilization !== null
    && baselineImpact.cpuUtilization > 0 && recoveryImpact.cpuUtilization !== null
    ? recoveryImpact.cpuUtilization / baselineImpact.cpuUtilization : null;
  const actual = {
    baseline: baselineImpact,
    fault: faultImpact,
    recovery: recoveryImpact,
    faultToBaseline: {
      latencyP95Multiplier: latencyMultiplier === null ? null : round9(latencyMultiplier),
      throughputRatio: throughputRatio === null ? null : round9(throughputRatio),
    },
    recoveryVsBaseline: {
      latencyP95Multiplier: recoveryLatencyMultiplier === null ? null : round9(recoveryLatencyMultiplier),
      cpuUtilizationMultiplier: recoveryCpuMultiplier === null ? null : round9(recoveryCpuMultiplier),
    },
    recoveryObserved: recoveryImpact.successCount > 0
      && recoveryImpact.cpuUtilization !== null
      && recoveryImpact.throttledPeriods !== null,
  };

  if (!(faultImpact.cpuUtilization >= expected.cpuUtilizationAtLeast)) {
    fail(`fault CPU utilization ${faultImpact.cpuUtilization} is below expected ${expected.cpuUtilizationAtLeast}`);
  }
  if (latencyMultiplier === null || !(latencyMultiplier >= expected.latencyP95MultiplierAtLeast)) {
    fail(`fault latency multiplier ${latencyMultiplier} is below expected ${expected.latencyP95MultiplierAtLeast}`);
  }
  if (!(faultImpact.throttledPeriods >= expected.minimumThrottledPeriods)) {
    fail(`fault throttled periods ${faultImpact.throttledPeriods} below expected ${expected.minimumThrottledPeriods}`);
  }
  if (recoveryLatencyMultiplier === null || !(recoveryLatencyMultiplier <= expected.recoveryLatencyMultiplierAtMost)) {
    fail(`recovery latency multiplier ${recoveryLatencyMultiplier} exceeds ${expected.recoveryLatencyMultiplierAtMost}`);
  }
  if (recoveryCpuMultiplier === null || !(recoveryCpuMultiplier <= expected.recoveryCpuMultiplierAtMost)) {
    fail(`recovery CPU multiplier ${recoveryCpuMultiplier} exceeds ${expected.recoveryCpuMultiplierAtMost}`);
  }
  if (evidence.fault?.activeAfterStop !== false) fail('the fault was still active after stop');
  if (evidence.fault?.stopObserved !== true) fail('the fault stop was not observed');

  const claimed = evidence.fault?.actualObservedImpact;
  if (claimed === undefined || claimed === null) {
    // On a live run the writer leaves this absent while it asks the verifier to
    // derive it. A supplied value must still equal the independently
    // recomputed one; absence is not treated as a zero or a pass claim.
  } else {
  for (const key of ['baseline', 'fault', 'recovery']) {
    for (const field of ['requestCount', 'successCount', 'latencyP95Ms', 'throughputPerSecond', 'cpuCores', 'cpuUtilization', 'throttledPeriods', 'throttledUsec']) {
      if (JSON.stringify(claimed[key]?.[field]) !== JSON.stringify(actual[key][field])) {
        fail(`actualObservedImpact.${key}.${field} disagrees with the raw record`);
      }
    }
  }
  for (const section of ['faultToBaseline', 'recoveryVsBaseline']) {
    for (const [field, value] of Object.entries(actual[section])) {
      if (JSON.stringify(claimed[section]?.[field]) !== JSON.stringify(value)) {
        fail(`actualObservedImpact.${section}.${field} disagrees with the raw record`);
      }
    }
  }
  }
  return {
    schema: 'opsweave.task84.physical-fault-verdict/v1',
    status: 'PASS',
    targetEntity: evidence.fault.targetEntity,
    faultWindow: { start: evidence.fault.startTime, end: evidence.fault.endTime },
    counters: {
      faultUsageDeltaUsec: faultTelemetry.usage.delta,
      faultThrottledPeriods: faultTelemetry.throttledPeriods,
      faultThrottledUsec: faultTelemetry.throttledUsec,
      zeroValuePresent: REQUIRED_SERIES.some((key) => numericRows(key, series[key]).some((row) => row.value === 0)),
    },
    impact: actual,
  };
}

export function verifyEvidence(evidence, capture = null) {
  if (capture) {
    if (capture.hostId !== undefined && evidence.fault?.targetHostId !== undefined
        && String(capture.hostId) !== String(evidence.fault.targetHostId)) {
      fail('capture hostId does not match ground-truth targetHostId');
    }
    const evidenceSeries = evidence.telemetry?.series ?? {};
    for (const key of REQUIRED_SERIES) {
      if (!Object.prototype.hasOwnProperty.call(capture.series ?? {}, key)) {
        fail(`capture series ${key} is missing`);
      }
      if (JSON.stringify(capture.series[key]) !== JSON.stringify(evidenceSeries[key])) {
        fail(`capture series ${key} disagrees with the evidence series`);
      }
    }
  }
  if (!evidence.target?.entity || evidence.target.entity !== evidence.fault?.targetEntity) {
    fail('target entity does not match ground-truth targetEntity');
  }
  if (!evidence.target?.containerId || typeof evidence.target.containerId !== 'string') {
    fail('target containerId is missing');
  }
  return summarizeEvidence(evidence);
}

export function readEvidence(path, capturePath = null) {
  const evidence = JSON.parse(readFileSync(path, 'utf8'));
  const capture = capturePath ? JSON.parse(readFileSync(capturePath, 'utf8')) : null;
  return verifyEvidence(evidence, capture);
}

function main(argv) {
  const evidenceIndex = argv.indexOf('--evidence');
  const captureIndex = argv.indexOf('--capture');
  const evidencePath = evidenceIndex >= 0 ? argv[evidenceIndex + 1] : null;
  const capturePath = captureIndex >= 0 ? argv[captureIndex + 1] : null;
  if (!evidencePath || evidencePath.startsWith('--')) {
    process.stderr.write('usage: verify_task84_evidence.mjs --evidence <evidence.json> [--capture <history.json>]\n');
    return 2;
  }
  try {
    process.stdout.write(`${JSON.stringify(readEvidence(evidencePath, capturePath), null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`TASK-84 evidence rejected: ${error.message}\n`);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exit(main(process.argv.slice(2)));
