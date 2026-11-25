# codewarden scanner sandbox image (task 6.1; ARCHITECTURE §8.2, DECISIONS D43 and D57).
#
# Semgrep, gitleaks and OSV-Scanner, codewarden's own rules, and nothing that runs the scanned
# repository's code. `createDockerRunner` (packages/core/src/scanners/docker-runner.ts) starts
# one short-lived container per scanner command, roughly:
#   docker create --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m
#     --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --init
#     --memory 1g --memory-swap 1g --pids-limit 256 --cpus 1 --log-driver none
#     --mount type=bind,source=<checkout>,target=/src,readonly
#     --mount type=bind,source=<osv database>,target=/osv-db,readonly
#     <image> <scanner> <args...>
#
# Build from the repo root:
#   docker build -f docker/scanners.Dockerfile -t codewarden-scanners:local .
#   (or: docker compose --profile build build scanners)
# docker/scanners.Dockerfile.dockerignore keeps everything but the rules out of the context.
#
# Pins (14-day rule: every tag and digest below was published on or before 2026-11-10):
#   golang:1.27.3-alpine              pushed 2026-11-06
#   semgrep/semgrep:1.184.0-nonroot   pushed 2026-11-05 (Alpine 3.23)
#   gitleaks v8.30.1 and OSV-Scanner v2.7.0, built from source, verified by the Go checksum DB.
# Digests are the multi-platform index digests (Docker-Content-Digest from registry-1.docker.io,
# read 2026-11-24). Bump versions and digests together, deliberately.

ARG GO_IMAGE=golang:1.27.3-alpine@sha256:fa3d596898d9f126af7c01d14ee7597bab3f39cccf392ef36b69fe77cd681f18
ARG SEMGREP_IMAGE=semgrep/semgrep:1.184.0-nonroot@sha256:f62960e8bc7c3d6bf2f5acebdb8e25add95e1efbc93a479c3ed3d5366619ac24
ARG GITLEAKS_VERSION=v8.30.1
ARG OSV_SCANNER_VERSION=v2.7.0

# --- Build gitleaks and OSV-Scanner from source. The module proxy and the checksum database
# verify every module; GOTOOLCHAIN=local refuses to download a different Go toolchain. gitleaks
# takes its version from the linker flag its release builds set (its Makefile and goreleaser
# config); without it, `gitleaks version` prints a placeholder and findings carry no version.
FROM ${GO_IMAGE} AS gobuild
ARG GITLEAKS_VERSION
ARG OSV_SCANNER_VERSION
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local
RUN go install -ldflags "-X=github.com/zricethezav/gitleaks/v8/version.Version=${GITLEAKS_VERSION#v}" \
      "github.com/zricethezav/gitleaks/v8@${GITLEAKS_VERSION}" \
 && go install "github.com/google/osv-scanner/v2/cmd/osv-scanner@${OSV_SCANNER_VERSION}"

# --- Runtime: the official Semgrep image (non-root variant) plus the two static Go binaries.
FROM ${SEMGREP_IMAGE}
ARG GITLEAKS_VERSION
ARG OSV_SCANNER_VERSION

USER root
COPY --from=gobuild /go/bin/gitleaks /go/bin/osv-scanner /usr/local/bin/
# codewarden's own rules (MIT, D25): the Semgrep rules, the gitleaks config and the empty
# OSV-Scanner config. The runner maps the host paths the adapters use onto this directory. No
# registry rules: they need the network, and their licence for a hosted service is undecided
# (ARCHITECTURE §12.1).
COPY packages/core/rules/ /opt/codewarden/rules/
# The base image marks /src as a safe git directory for root and its `semgrep` user. The sandbox
# user reads neither file (HOME is /tmp), and both are removed anyway, so git keeps refusing a
# checkout owned by another user instead of reading its config. /osv-db is the mount point for
# the OSV offline database, which is mounted read-only per run, never baked in (D43).
RUN rm -f /root/.gitconfig /home/semgrep/.gitconfig \
 && mkdir -p /osv-db \
 && chown -R root:root /opt/codewarden /usr/local/bin/gitleaks /usr/local/bin/osv-scanner \
 && find /opt/codewarden -type d -exec chmod 0555 {} + \
 && find /opt/codewarden -type f -exec chmod 0444 {} + \
 && chmod 0555 /usr/local/bin/gitleaks /usr/local/bin/osv-scanner

# Nothing phones home (and the sandbox has no network); scanners write only under /tmp;
# OSV-Scanner reads its offline database from /osv-db/osv-scalibr/<ecosystem>/all.zip.
ENV SEMGREP_SEND_METRICS=off \
    SEMGREP_ENABLE_VERSION_CHECK=0 \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    GIT_CONFIG_NOSYSTEM=1 \
    OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db

LABEL org.opencontainers.image.title="codewarden-scanners" \
      org.opencontainers.image.description="codewarden scanner sandbox: Semgrep, gitleaks, OSV-Scanner" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /src
USER 65534:65534

# Fail the build if a scanner is missing or reports an unexpected version.
RUN test "$(semgrep --version)" = "1.184.0" \
 && test "$(gitleaks version)" = "${GITLEAKS_VERSION#v}" \
 && osv-scanner --version | grep -qx "osv-scanner version: ${OSV_SCANNER_VERSION#v}"

# No entrypoint: the runner names the scanner executable in every command.
ENTRYPOINT []
CMD ["semgrep", "--version"]
