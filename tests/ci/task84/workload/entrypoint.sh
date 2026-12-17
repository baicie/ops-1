#!/bin/sh
set -eu

# The workload and the passive agent must share one cgroup. The agent is the
# foreground process; the workload is its child so `docker stop` tears down both.
node /app/server.mjs &
workload_pid=$!

cleanup() {
  kill "$workload_pid" 2>/dev/null || true
  pkill -P "$workload_pid" 2>/dev/null || true
}
trap cleanup EXIT TERM INT

# Give the local endpoint a moment to bind before the agent starts. A failed
# workload exits and the container fails rather than serving an empty health API.
attempt=0
while [ "$attempt" -lt 40 ]; do
  if node -e "fetch('http://127.0.0.1:18084/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    break
  fi
  attempt=$((attempt + 1))
  sleep 0.25
done

if [ "$attempt" -ge 40 ]; then
  echo "TASK-84 workload did not become healthy" >&2
  exit 1
fi

exec zabbix_agentd -f -c /etc/zabbix/zabbix_agentd.conf
