# No package manager, network build step or runtime dependencies outside Node.
ARG BASE_IMAGE=node:22-bookworm-slim@sha256:d20a7b8b4184bf74fe77499b5460a3d69e582bc733d50287e40c3fe791764851
FROM ${BASE_IMAGE}
ARG PLUGIN_VERSION
ARG CAPABILITY_DIGEST
ARG BUILD_DIGEST
ARG PROBE_CA_SHA256=none
WORKDIR /app
COPY package.json package-lock.json identity.mjs probe.mjs server.mjs probe-ca.pem ./
ENV NODE_ENV=production \
    OPSWEAVE_PLUGIN_ID=opsweave.http-probe \
    OPSWEAVE_PLUGIN_VERSION=${PLUGIN_VERSION} \
    OPSWEAVE_CAPABILITY_DIGEST=${CAPABILITY_DIGEST} \
    OPSWEAVE_BUILD_DIGEST=${BUILD_DIGEST} \
    OPSWEAVE_HTTP_PROBE_CA_SHA256=${PROBE_CA_SHA256}
EXPOSE 8080
USER 65532:65532
CMD ["node", "server.mjs"]
