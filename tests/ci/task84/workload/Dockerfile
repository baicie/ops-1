FROM node:22-bookworm-slim@sha256:d20a7b8b4184bf74fe77499b5460a3d69e582bc733d50287e40c3fe791764851

# The image contains both the bounded CPU workload and a passive Zabbix Agent.
# Zabbix Agent is installed from Debian's package repository so the agent reads
# the container's own cgroup/proc files; it is not a second telemetry collector
# protocol and the workload never writes metric values.
RUN apt-get update \
    && apt-get install -y --no-install-recommends zabbix-agent \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server.mjs /app/server.mjs
COPY entrypoint.sh /app/entrypoint.sh
COPY cgroup_metric.sh /app/cgroup_metric.sh
COPY zabbix_agentd.conf /etc/zabbix/zabbix_agentd.conf
COPY zabbix_agentd.d/userparameter_task84.conf /etc/zabbix/zabbix_agentd.d/userparameter_task84.conf

RUN mkdir -p /var/run/zabbix /var/log/zabbix \
    && chown -R zabbix:zabbix /var/run/zabbix /var/log/zabbix \
    && chmod 0755 /app/entrypoint.sh /app/cgroup_metric.sh

USER zabbix
EXPOSE 18084

ENTRYPOINT ["/app/entrypoint.sh"]
