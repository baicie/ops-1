#!/usr/bin/env python3
"""TASK-84 physical CPU-contention acceptance.

This is the live half of the scenario. It starts a disposable Docker Compose
stack, provisions a passive Zabbix Agent, drives a bounded CPU workload, and
then stops it. Ground truth is written from the actual start/stop control
responses, never from a pre-written trapper value.

The local Docker daemon is not required to run the syntax/unit checks. If it is
unavailable, this script writes a NOT_RUN record and exits 2; the dedicated
GitHub Actions workflow is the only place the real run is expected to execute.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from provision import provision
from zabbix_client import Client, ZabbixError, fetch_series, wait_for_api


SCHEMA = "opsweave.task84.physical-fault/v1"
FAULT_KIND = "CPU_CONTENTION_WITH_CGROUP_QUOTA"
# A stop response marks the burners gone, not the workload drained. Recovery is
# sampled only after this bounded gap so an in-flight fault request cannot be
# counted as a recovery observation. The verifier enforces the same gap.
RECOVERY_SETTLE_SECONDS = 1.0
EXPECTED_IMPACT = {
    "cpuUsageMustRise": True,
    "latencyMustRise": True,
    "throughputMustFall": True,
    "throttlingRequired": True,
    "cpuUtilizationAtLeast": 0.25,
    "latencyP95MultiplierAtLeast": 1.15,
    "minimumThrottledPeriods": 1,
    "recoveryLatencyMultiplierAtMost": 1.6,
    "recoveryCpuMultiplierAtMost": 1.6,
    "description": "CPU usage rises under the cgroup quota, request latency rises and throttling is observed; both recover after the burners stop.",
}


def utc_now() -> str:
    # Every duration in this scenario is compared by the Node verifier using
    # millisecond precision. Normalise at the writer so a Python microsecond
    # timestamp cannot make the independently recomputed throughput disagree
    # in the tenth decimal place.
    now = datetime.now(timezone.utc)
    return now.replace(microsecond=(now.microsecond // 1000) * 1000).isoformat().replace("+00:00", "Z")


def parse_ts(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def epoch(value: str) -> int:
    return int(parse_ts(value).timestamp())


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


def write_text(path: Path, value: str) -> None:
    path.write_text(value)


def run(args: list[str], *, timeout: int = 900, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(args, timeout=timeout, text=True, capture_output=True, env=env)


def check_command(args: list[str], *, timeout: int = 60, env: dict | None = None) -> str:
    completed = run(args, timeout=timeout, env=env)
    if completed.returncode != 0:
        raise RuntimeError(
            f"{' '.join(args)} exited {completed.returncode}: "
            f"{(completed.stderr or completed.stdout).strip()[:500]}"
        )
    return completed.stdout.strip()


class Workload:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    def request(self, path: str, method: str = "GET", timeout: float = 5.0) -> tuple[int, float, bytes]:
        started = time.perf_counter()
        request = urllib.request.Request(f"{self.base_url}{path}", method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read()
                return response.status, (time.perf_counter() - started) * 1000.0, body
        except urllib.error.HTTPError as error:
            return error.code, (time.perf_counter() - started) * 1000.0, error.read()
        except Exception:
            return 0, (time.perf_counter() - started) * 1000.0, b""

    def json(self, path: str, method: str = "GET", timeout: float = 10.0) -> dict:
        status, latency_ms, body = self.request(path, method, timeout)
        if status != 200:
            raise RuntimeError(f"workload {path} returned HTTP {status} after {latency_ms:.1f}ms")
        return json.loads(body)

    def healthy(self, deadline_seconds: int = 120) -> bool:
        deadline = time.monotonic() + deadline_seconds
        while time.monotonic() < deadline:
            if self.request("/healthz", timeout=2)[0] == 200:
                return True
            time.sleep(1)
        return False

    def sample_phase(self, name: str, seconds: int, interval_ms: int = 250) -> dict:
        started = utc_now()
        started_monotonic = time.monotonic()
        requests: list[dict] = []
        while True:
            elapsed = time.monotonic() - started_monotonic
            if elapsed >= seconds:
                break
            observed_at = utc_now()
            status, latency_ms, _ = self.request("/cpu", timeout=15)
            requests.append(
                {
                    "observedAt": observed_at,
                    "phase": name,
                    "status": status,
                    "latencyMs": round(latency_ms, 6),
                }
            )
            remaining = interval_ms / 1000.0 - (time.monotonic() - started_monotonic - elapsed)
            if remaining > 0:
                time.sleep(remaining)
        return {
            "name": name,
            "startTime": started,
            "endTime": utc_now(),
            "requests": requests,
        }


def p95(values: list[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, math.ceil(0.95 * len(ordered)) - 1)
    return ordered[index]


def request_summary(phase: dict) -> dict:
    successful = [
        float(row["latencyMs"])
        for row in phase.get("requests", [])
        if row.get("status") == 200 and isinstance(row.get("latencyMs"), (int, float))
    ]
    start = parse_ts(phase["startTime"])
    end = parse_ts(phase["endTime"])
    duration = max((end - start).total_seconds(), 1e-9)
    return {
        "requestCount": len(phase.get("requests", [])),
        "successCount": len(successful),
        "latencyP95Ms": round(p95(successful), 9) if successful else None,
        "throughputPerSecond": round(len(successful) / duration, 9),
        "durationSeconds": round(duration, 9),
    }


def numeric_series(rows: list[dict]) -> list[tuple[float, float]]:
    parsed: list[tuple[float, float]] = []
    for row in rows:
        raw = row.get("value")
        if raw is None or raw == "":
            continue
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        parsed.append((parse_ts(row["occurredAt"]).timestamp(), value))
    parsed.sort(key=lambda item: item[0])
    return parsed


def phase_metric(series: dict, key: str, start: str, end: str) -> dict:
    rows = series.get(key)
    if not isinstance(rows, list):
        return {"observed": False, "absenceReason": "NO_DATA", "sampleCount": 0}
    start_ts = parse_ts(start).timestamp()
    end_ts = parse_ts(end).timestamp()
    samples = [pair for pair in numeric_series(rows) if start_ts <= pair[0] <= end_ts]
    if len(samples) < 2:
        return {"observed": False, "absenceReason": "NO_DATA", "sampleCount": len(samples)}
    first, last = samples[0], samples[-1]
    elapsed = last[0] - first[0]
    if elapsed <= 0:
        return {"observed": False, "absenceReason": "INVALID_TIMESTAMPS", "sampleCount": len(samples)}
    return {
        "observed": True,
        "sampleCount": len(samples),
        "firstAt": datetime.fromtimestamp(first[0], timezone.utc).isoformat().replace("+00:00", "Z"),
        "lastAt": datetime.fromtimestamp(last[0], timezone.utc).isoformat().replace("+00:00", "Z"),
        "firstValue": first[1],
        "lastValue": last[1],
        "delta": last[1] - first[1],
        "elapsedSeconds": elapsed,
    }


def phase_telemetry(series: dict, start: str, end: str, quota_cores: float) -> dict:
    usage = phase_metric(series, "usage_usec", start, end)
    periods = phase_metric(series, "nr_periods", start, end)
    throttled = phase_metric(series, "nr_throttled", start, end)
    throttled_usec = phase_metric(series, "throttled_usec", start, end)
    cpu_cores = None
    cpu_utilization = None
    if usage.get("observed") and usage["elapsedSeconds"] > 0 and quota_cores > 0:
        cpu_cores = usage["delta"] / (usage["elapsedSeconds"] * 1_000_000.0)
        cpu_utilization = cpu_cores / quota_cores
    return {
        "usage": usage,
        "periods": periods,
        "throttled": throttled,
        "throttledUsec": throttled_usec,
        "cpuCores": round(cpu_cores, 9) if cpu_cores is not None else None,
        "cpuUtilization": round(cpu_utilization, 9) if cpu_utilization is not None else None,
        "throttledPeriods": throttled.get("delta") if throttled.get("observed") else None,
        "throttledUsec": throttled_usec.get("delta") if throttled_usec.get("observed") else None,
    }


def phase_impact(phase: dict, telemetry: dict) -> dict:
    request = request_summary(phase)
    return {
        "requestCount": request["requestCount"],
        "successCount": request["successCount"],
        "latencyP95Ms": request["latencyP95Ms"],
        "throughputPerSecond": request["throughputPerSecond"],
        "cpuCores": telemetry["cpuCores"],
        "cpuUtilization": telemetry["cpuUtilization"],
        "throttledPeriods": telemetry["throttledPeriods"],
        "throttledUsec": telemetry["throttledUsec"],
        "telemetry": {
            "usage": telemetry["usage"],
            "periods": telemetry["periods"],
            "throttled": telemetry["throttled"],
            "throttledUsec": telemetry["throttledUsec"],
        },
    }


def observed_impact(baseline_phase: dict, fault_phase: dict, recovery_phase: dict, series: dict, quota_cores: float) -> dict:
    baseline_telemetry = phase_telemetry(series, baseline_phase["startTime"], baseline_phase["endTime"], quota_cores)
    fault_telemetry = phase_telemetry(series, fault_phase["startTime"], fault_phase["endTime"], quota_cores)
    recovery_telemetry = phase_telemetry(series, recovery_phase["startTime"], recovery_phase["endTime"], quota_cores)
    baseline = phase_impact(baseline_phase, baseline_telemetry)
    fault = phase_impact(fault_phase, fault_telemetry)
    recovery = phase_impact(recovery_phase, recovery_telemetry)
    latency_multiplier = None
    throughput_ratio = None
    recovery_latency_multiplier = None
    recovery_cpu_multiplier = None
    if baseline["latencyP95Ms"] and fault["latencyP95Ms"]:
        latency_multiplier = fault["latencyP95Ms"] / baseline["latencyP95Ms"]
    if baseline["throughputPerSecond"]:
        throughput_ratio = fault["throughputPerSecond"] / baseline["throughputPerSecond"]
    if baseline["latencyP95Ms"] and recovery["latencyP95Ms"]:
        recovery_latency_multiplier = recovery["latencyP95Ms"] / baseline["latencyP95Ms"]
    if baseline["cpuUtilization"] is not None and recovery["cpuUtilization"] is not None:
        recovery_cpu_multiplier = recovery["cpuUtilization"] / max(baseline["cpuUtilization"], 1e-9)
    return {
        "baseline": baseline,
        "fault": fault,
        "recovery": recovery,
        "faultToBaseline": {
            "latencyP95Multiplier": round(latency_multiplier, 9) if latency_multiplier is not None else None,
            "throughputRatio": round(throughput_ratio, 9) if throughput_ratio is not None else None,
        },
        "recoveryVsBaseline": {
            "latencyP95Multiplier": round(recovery_latency_multiplier, 9) if recovery_latency_multiplier is not None else None,
            "cpuUtilizationMultiplier": round(recovery_cpu_multiplier, 9) if recovery_cpu_multiplier is not None else None,
        },
        "recoveryObserved": (
            recovery["successCount"] > 0
            and recovery["cpuUtilization"] is not None
            and recovery["throttledPeriods"] is not None
        ),
    }


def compose_command(compose_file: str, project: str, *args: str) -> list[str]:
    return ["docker", "compose", "-p", project, "-f", compose_file, *args]


def docker_exec(container_id: str, *args: str) -> str:
    return check_command(["docker", "exec", container_id, *args], timeout=30)


def inspect_container(container_id: str) -> dict:
    raw = check_command(["docker", "inspect", container_id], timeout=30)
    return json.loads(raw)[0]


def resource_facts(container_id: str, inspect: dict) -> dict:
    image_ref = inspect.get("Config", {}).get("Image") or ""
    image_id = inspect.get("Image") or ""
    if not (image_id.startswith("sha256:") or "@sha256:" in image_ref):
        raise RuntimeError(f"workload image identity is not a sha256 digest: {image_ref!r} / {image_id!r}")
    user_id = docker_exec(container_id, "id", "-u")
    cpu_max = docker_exec(container_id, "cat", "/sys/fs/cgroup/cpu.max").strip()
    cpu_stat = docker_exec(container_id, "cat", "/sys/fs/cgroup/cpu.stat").strip()
    cgroup = docker_exec(container_id, "cat", "/proc/self/cgroup").strip()
    parts = cpu_max.split()
    if len(parts) != 2 or parts[0] == "max":
        raise RuntimeError(f"workload cgroup has no finite CPU quota: {cpu_max!r}")
    quota_usec, period_usec = int(parts[0]), int(parts[1])
    if quota_usec <= 0 or period_usec <= 0:
        raise RuntimeError(f"workload cgroup CPU quota is not positive: {cpu_max!r}")
    if not cpu_stat:
        raise RuntimeError("workload cgroup has no cpu.stat")
    if not cgroup.startswith("0::"):
        raise RuntimeError(f"TASK-84 requires cgroup v2; got {cgroup!r}")
    if int(user_id) == 0:
        raise RuntimeError("workload container is running as root")
    host = inspect.get("HostConfig") or {}
    if host.get("Privileged"):
        raise RuntimeError("workload container is privileged")
    if host.get("ReadonlyRootfs") is not True:
        raise RuntimeError("workload container root filesystem is not read-only")
    if "ALL" not in (host.get("CapDrop") or []):
        raise RuntimeError("workload container does not drop all capabilities")
    if not any("no-new-privileges" in value for value in (host.get("SecurityOpt") or [])):
        raise RuntimeError("workload container does not enable no-new-privileges")
    return {
        "containerId": container_id,
        "imageRef": image_ref,
        "imageId": image_id,
        "userId": int(user_id),
        "cgroupVersion": "v2",
        "cgroupPath": cgroup,
        "cpuMax": cpu_max,
        "quotaUsec": quota_usec,
        "periodUsec": period_usec,
        "quotaCores": quota_usec / period_usec,
        "cpuStat": cpu_stat,
        "hostConfig": {
            "nanoCpus": host.get("NanoCpus"),
            "cpuQuota": host.get("CpuQuota"),
            "cpuPeriod": host.get("CpuPeriod"),
            "memory": host.get("Memory"),
            "pidsLimit": host.get("PidsLimit"),
            "readonlyRootfs": host.get("ReadonlyRootfs"),
            "privileged": host.get("Privileged"),
            "capDrop": host.get("CapDrop"),
            "securityOpt": host.get("SecurityOpt"),
            "networkMode": host.get("NetworkMode"),
        },
    }


def wait_for_history(
    client: Client,
    token: str,
    item_ids: dict[str, str],
    start: str,
    end: str,
    deadline_seconds: int = 90,
) -> dict[str, list[dict]]:
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        try:
            series = fetch_series(client, token, item_ids, epoch(start) - 30, epoch(end) + 30)
            enough = all(len(series.get(key, [])) >= 2 for key in item_ids)
            if enough:
                return series
            last = {key: len(series.get(key, [])) for key in item_ids}
        except ZabbixError as error:
            last = str(error)
        time.sleep(3)
    raise RuntimeError(f"Zabbix history did not cover the run: {last}")


def build_evidence(workload_info: dict, provision_result: dict, phases: dict, series: dict, environment: dict) -> dict:
    baseline = phases["baseline"]
    fault = phases["fault"]
    recovery = phases["recovery"]
    fault_meta = phases["faultMeta"]
    quota = workload_info["quotaCores"]
    # Do not compute the accepted impact in the writer. The verifier is the
    # independent decision procedure and is the only place that turns the raw
    # series/request samples into an accepted verdict.
    return {
        "schema": SCHEMA,
        "runStatus": "PENDING",
        "generatedAt": utc_now(),
        "environment": environment,
        "image": {
            "ref": workload_info["imageRef"],
            "id": workload_info["imageId"],
        },
        "target": {
            "entity": "container:task84-workload",
            "containerId": workload_info["containerId"],
            "service": "workload",
            "cgroup": {
                "version": workload_info["cgroupVersion"],
                "path": workload_info["cgroupPath"],
                "cpuMax": workload_info["cpuMax"],
                "quotaCores": quota,
            },
        },
        "fault": {
            "injectedFaultKind": FAULT_KIND,
            "startTime": fault_meta["startTime"],
            "endTime": fault_meta["endTime"],
            "targetEntity": "container:task84-workload",
            "targetHostId": provision_result["hostId"],
            "targetHostName": provision_result["hostName"],
            "expectedImpact": EXPECTED_IMPACT,
            # Deliberately absent until the verifier returns it.
            "stopObserved": fault_meta["stopObserved"],
            "activeAfterStop": fault_meta["activeAfterStop"],
            "recoverySettleSeconds": fault_meta["recoverySettleSeconds"],
            "workers": fault_meta["workers"],
            "plannedEndAt": fault_meta["plannedEndAt"],
        },
        "phases": {
            "baseline": {
                "startTime": baseline["startTime"],
                "endTime": fault_meta["startTime"],
                "requests": baseline["requests"],
                "summary": request_summary(baseline),
            },
            "fault": {
                "startTime": fault_meta["startTime"],
                "endTime": fault_meta["endTime"],
                "requests": fault["requests"],
                "summary": request_summary(fault),
            },
            "recovery": {
                "startTime": recovery["startTime"],
                "endTime": recovery["endTime"],
                "requests": recovery["requests"],
                "summary": request_summary(recovery),
            },
        },
        "telemetry": {
            "source": "ZABBIX_AGENT_PASSIVE_CGROUP",
            "collection": "history.get",
            "provider": {
                "kind": "zabbix-agent-passive",
                "apiVersion": provision_result["apiVersion"],
                "hostId": provision_result["hostId"],
                "hostName": provision_result["hostName"],
                "itemIds": provision_result["itemIds"],
                "items": provision_result["items"],
            },
            "series": series,
        },
        "run": {
            "startedAt": phases["startedAt"],
            "finishedAt": phases["finishedAt"],
            "workload": workload_info,
        },
    }


def not_run(artifact_dir: Path, reason: str) -> int:
    write_json(
        artifact_dir / "task84-not-run.json",
        {
            "schema": SCHEMA,
            "runStatus": "NOT_RUN",
            "reason": reason,
            "generatedAt": utc_now(),
            "environment": {
                "platform": platform.platform(),
                "python": sys.version.split()[0],
            },
        },
    )
    print(f"TASK-84 NOT_RUN: {reason}")
    return 2


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--artifact-dir", required=True)
    parser.add_argument("--compose-file", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--workload-port", type=int, default=18084)
    parser.add_argument("--zabbix-port", type=int, default=18094)
    parser.add_argument("--baseline-seconds", type=int, default=int(os.environ.get("TASK84_BASELINE_SECONDS", "10")))
    parser.add_argument("--fault-seconds", type=int, default=int(os.environ.get("TASK84_FAULT_SECONDS", "12")))
    parser.add_argument("--recovery-seconds", type=int, default=int(os.environ.get("TASK84_RECOVERY_SECONDS", "10")))
    parser.add_argument("--burners", type=int, default=int(os.environ.get("TASK84_BURNERS", "4")))
    args = parser.parse_args()

    artifact_dir = Path(args.artifact_dir)
    artifact_dir.mkdir(parents=True, exist_ok=True)
    compose_env = os.environ.copy()
    compose_env["TASK84_ZABBIX_DB_PASSWORD"] = secrets.token_hex(24)
    compose_env["TASK84_WORKLOAD_PORT"] = str(args.workload_port)
    compose_env["TASK84_ZABBIX_PORT"] = str(args.zabbix_port)
    started = utc_now()
    started_compose = False
    try:
        if shutil.which("docker") is None:
            return not_run(artifact_dir, "docker CLI is not installed")
        daemon = run(["docker", "info"], timeout=30)
        if daemon.returncode != 0:
            return not_run(artifact_dir, "docker daemon is unavailable")
        compose_version = check_command(["docker", "compose", "version"], timeout=30)
        docker_version = check_command(["docker", "version"], timeout=30)
        write_text(artifact_dir / "task84-docker-version.txt", docker_version + "\n")
        write_text(artifact_dir / "task84-compose-version.txt", compose_version + "\n")
        write_text(artifact_dir / "task84-uname.txt", check_command(["uname", "-a"]) + "\n")

        # Pull first, with an explicit timeout: `compose up --build` can wait
        # forever on a registry hang, which would turn a measurement failure
        # into a stuck CI job.
        pulled = run(
            compose_command(
                args.compose_file,
                args.project,
                "pull",
                "--quiet",
                "zabbix-db",
                "zabbix-server",
                "zabbix-web",
            ),
            timeout=600,
            env=compose_env,
        )
        write_text(artifact_dir / "task84-compose-pull.log", (pulled.stdout or "") + (pulled.stderr or ""))
        if pulled.returncode != 0:
            raise RuntimeError(f"docker compose pull failed ({pulled.returncode})")
        up = run(
            compose_command(args.compose_file, args.project, "up", "-d", "--build"),
            timeout=900,
            env=compose_env,
        )
        write_text(artifact_dir / "task84-compose-up.log", (up.stdout or "") + (up.stderr or ""))
        if up.returncode != 0:
            raise RuntimeError(f"docker compose up failed ({up.returncode})")
        started_compose = True

        workload_id = check_command(
            compose_command(args.compose_file, args.project, "ps", "-q", "workload"),
            timeout=60,
            env=compose_env,
        ).splitlines()[0]
        if not workload_id:
            raise RuntimeError("compose did not return a workload container")
        inspect = inspect_container(workload_id)
        network = (inspect.get("NetworkSettings") or {}).get("Networks") or {}
        addresses = [value.get("IPAddress") for value in network.values() if value.get("IPAddress")]
        if not addresses:
            raise RuntimeError("workload container has no Compose network address")
        workload_info = resource_facts(workload_id, inspect)
        workload_info["networkAddress"] = addresses[0]
        workload = Workload(f"http://127.0.0.1:{args.workload_port}")
        if not workload.healthy():
            raise RuntimeError("workload health endpoint did not become ready")
        metadata = workload.json("/metadata")
        workload_info["metadataBefore"] = metadata
        if "max" in metadata.get("cgroup", {}).get("cpuMax", "").split():
            raise RuntimeError("workload metadata reports an unlimited CPU quota")

        host_name = f"task84-workload-{int(time.time())}-{os.getpid()}"
        provision_result = provision(
            f"http://127.0.0.1:{args.zabbix_port}/api_jsonrpc.php",
            host_name,
            workload_info["networkAddress"],
        )
        token = provision_result["apiToken"]
        client = Client(f"http://127.0.0.1:{args.zabbix_port}/api_jsonrpc.php")
        wait_for_api(client)
        public_provision = {key: value for key, value in provision_result.items() if key != "apiToken"}
        write_json(artifact_dir / "task84-zabbix-provision.json", public_provision)
        # The verifier reads the capture by item key. Keep the capture's key map
        # faithful to the provisioned Zabbix item keys, not the short labels.
        item_id_to_key = {value: key for key, value in provision_result["itemIds"].items()}
        baseline = workload.sample_phase("baseline", args.baseline_seconds)
        started_response = workload.json(
            f"/fault/start?workers={args.burners}&durationMs={(args.fault_seconds + 10) * 1000}",
            method="POST",
        )
        fault_started = str(started_response["startedAt"])
        # Ensure the burners actually exist before treating the window as a fault.
        time.sleep(1.0)
        status = workload.json("/fault/status")
        if not status.get("active") or len(status.get("pids") or []) < args.burners:
            raise RuntimeError(f"fault did not start all burners: {status}")
        fault = workload.sample_phase("fault", args.fault_seconds)
        stop_response = workload.json("/fault/stop", method="POST")
        fault_ended = str(stop_response["stoppedAt"])
        status_after = workload.json("/fault/status")
        if status_after.get("active") is not False:
            raise RuntimeError(f"fault remained active after stop: {status_after}")
        # The stop response is not yet a recovery observation: a request that
        # began under the fault may still be in flight and would land in the
        # first recovery samples. Wait one bounded workload request interval so
        # the recovery window measures requests that started after the stop,
        # not the tail of the fault. The verifier requires this gap.
        time.sleep(RECOVERY_SETTLE_SECONDS)
        recovery = workload.sample_phase("recovery", args.recovery_seconds)
        phase_fault = {
            "startTime": fault_started,
            "endTime": fault_ended,
            "requests": fault["requests"],
        }
        phase_recovery = {
            "startTime": recovery["startTime"],
            "endTime": recovery["endTime"],
            "requests": recovery["requests"],
        }
        phase_baseline = {
            "startTime": baseline["startTime"],
            "endTime": fault_started,
            "requests": [row for row in baseline["requests"] if row["observedAt"] <= fault_started],
        }
        phases = {
            "baseline": phase_baseline,
            "fault": phase_fault,
            "recovery": phase_recovery,
            "faultMeta": {
                "startTime": fault_started,
                "endTime": fault_ended,
                "plannedEndAt": started_response.get("plannedEndAt"),
                "stopObserved": bool(stop_response.get("stoppedAt")),
                "activeAfterStop": status_after.get("active") is True,
                "recoverySettleSeconds": RECOVERY_SETTLE_SECONDS,
                "workers": args.burners,
            },
            "startedAt": started,
            "finishedAt": utc_now(),
        }
        series = wait_for_history(
            client,
            token,
            provision_result["itemIds"],
            phases["baseline"]["startTime"],
            phases["recovery"]["endTime"],
        )
        # The credential is no longer needed after the final source read. It was
        # never written to disk; dropping the reference keeps it out of the
        # evidence-building path.
        token = None
        environment = {
            "platform": platform.platform(),
            "python": sys.version.split()[0],
            "node": check_command(["node", "--version"]).strip(),
            "docker": docker_version.splitlines()[0] if docker_version else "",
            "compose": compose_version.splitlines()[0] if compose_version else "",
            "network": "isolated Docker Compose network",
        }
        evidence = build_evidence(workload_info, provision_result, phases, series, environment)
        evidence_path = artifact_dir / "task84-evidence.json"
        write_json(evidence_path, evidence)
        write_text(
            artifact_dir / "task84-request-samples.jsonl",
            "\n".join(json.dumps(row, sort_keys=True) for phase in ("baseline", "fault", "recovery") for row in phases[phase]["requests"]) + "\n",
        )
        write_json(
            artifact_dir / "task84-ground-truth.json",
            {
                "schema": SCHEMA,
                "injectedFaultKind": FAULT_KIND,
                "startTime": fault_started,
                "endTime": fault_ended,
                "targetEntity": "container:task84-workload",
                "targetHostId": provision_result["hostId"],
                "expectedImpact": EXPECTED_IMPACT,
                "actualObservedImpact": None,
                "stopObserved": phases["faultMeta"]["stopObserved"],
                "activeAfterStop": phases["faultMeta"]["activeAfterStop"],
                "injectedFrom": "workload /fault/start response",
                "stoppedFrom": "workload /fault/stop response",
            },
        )
        write_json(
            artifact_dir / "task84-zabbix-history.json",
            {
                "source": evidence["telemetry"]["source"],
                "hostId": provision_result["hostId"],
                "itemKeys": item_id_to_key,
                "series": series,
            },
        )
        verifier = Path(__file__).with_name("verify_task84_evidence.mjs")
        verified = run(
            [
                "node",
                str(verifier),
                "--evidence",
                str(artifact_dir / "task84-evidence.json"),
                "--capture",
                str(artifact_dir / "task84-zabbix-history.json"),
            ],
            timeout=60,
        )
        write_text(artifact_dir / "task84-verifier.log", (verified.stdout or "") + (verified.stderr or ""))
        if verified.returncode != 0:
            evidence["runStatus"] = "FAIL"
            write_json(evidence_path, evidence)
            raise RuntimeError(f"evidence verifier rejected the run: {verified.stderr.strip()}")
        evidence["runStatus"] = "PASS"
        evidence["verdict"] = json.loads(verified.stdout) if verified.stdout.strip() else None
        evidence["fault"]["actualObservedImpact"] = evidence["verdict"]["impact"]
        ground_truth = json.load(open(artifact_dir / "task84-ground-truth.json"))
        ground_truth["actualObservedImpact"] = evidence["verdict"]["impact"]
        write_json(artifact_dir / "task84-ground-truth.json", ground_truth)
        write_json(evidence_path, evidence)
        write_text(
            artifact_dir / "task84-run-summary.txt",
            "\n".join(
                [
                    "TASK-84 physical CPU contention: PASS",
                    f"targetEntity={evidence['target']['entity']}",
                    f"containerId={evidence['target']['containerId']}",
                    f"injectedFaultKind={evidence['fault']['injectedFaultKind']}",
                    f"startTime={evidence['fault']['startTime']}",
                    f"endTime={evidence['fault']['endTime']}",
                    f"latencyP95Ms baseline={evidence['fault']['actualObservedImpact']['baseline']['latencyP95Ms']} fault={evidence['fault']['actualObservedImpact']['fault']['latencyP95Ms']} recovery={evidence['fault']['actualObservedImpact']['recovery']['latencyP95Ms']}",
                    f"cpuUtilization baseline={evidence['fault']['actualObservedImpact']['baseline']['cpuUtilization']} fault={evidence['fault']['actualObservedImpact']['fault']['cpuUtilization']} recovery={evidence['fault']['actualObservedImpact']['recovery']['cpuUtilization']}",
                    f"throttledPeriods fault={evidence['fault']['actualObservedImpact']['fault']['throttledPeriods']}",
                    "source=ZABBIX_AGENT_PASSIVE_CGROUP",
                    "fault=CPU_CONTENTION_WITH_CGROUP_QUOTA",
                    "trapperValuesUsed=false",
                ]
            )
            + "\n",
        )
        # The history capture is keyed by the short TASK-84 metric names; the
        # evidence's telemetry series uses the same keys. Record both the Zabbix
        # item ids and the stable keys in the private/public split.
        write_json(
            artifact_dir / "task84-item-map.json",
            {
                "hostId": provision_result["hostId"],
                "itemIds": provision_result["itemIds"],
                "captureKeys": item_id_to_key,
            },
        )
        return 0
    except Exception as error:  # noqa: BLE001
        write_json(
            artifact_dir / "task84-failure.json",
            {
                "schema": SCHEMA,
                "runStatus": "FAIL",
                "reason": str(error),
                "generatedAt": utc_now(),
            },
        )
        print(f"TASK-84 FAIL: {error}", file=sys.stderr)
        return 1
    finally:
        if started_compose:
            logs = run(compose_command(args.compose_file, args.project, "logs", "--no-color"), timeout=120, env=compose_env)
            write_text(artifact_dir / "task84-compose.log", (logs.stdout or "") + (logs.stderr or ""))
            ps = run(compose_command(args.compose_file, args.project, "ps"), timeout=60, env=compose_env)
            write_text(artifact_dir / "task84-compose-ps.txt", (ps.stdout or "") + (ps.stderr or ""))
            images = run(compose_command(args.compose_file, args.project, "images"), timeout=60, env=compose_env)
            write_text(artifact_dir / "task84-compose-images.txt", (images.stdout or "") + (images.stderr or ""))
            run(
                compose_command(args.compose_file, args.project, "down", "-v", "--remove-orphans"),
                timeout=180,
                env=compose_env,
            )


if __name__ == "__main__":
    raise SystemExit(main())
