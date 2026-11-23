# codewarden scanner sandbox image (skeleton from M0; hardened and verified in M6).
#
# Contains Semgrep, gitleaks and OSV-Scanner and nothing that runs the scanned repo's code.
# The worker starts it per scan with (M6):
#   docker run --rm --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m \
#     --cpus 1 --memory 1g --pids-limit 256 --cap-drop ALL --security-opt no-new-privileges \
#     --user 65534:65534 -v <checkout>:/src:ro codewarden-scanners:local <scanner command>
#
# Versions were the newest releases at least 14 days old on 2026-11-23. Before M6 ships:
#   - pin every FROM line by digest (@sha256:...), not only by tag;
#   - vendor Semgrep rules into the image (registry configs need the network, which the
#     sandbox does not have) and check the rules' licence terms (see docs/ARCHITECTURE.md);
#   - bake an OSV offline vulnerability database for the ecosystems we support;
#   - verify the scanner flags used by packages/core against the pinned versions.

ARG GO_VERSION=1.27.3
ARG SEMGREP_VERSION=1.184.0
ARG GITLEAKS_VERSION=v8.30.1
ARG OSV_SCANNER_VERSION=v2.7.0

# --- Build gitleaks and OSV-Scanner from source; the Go module proxy and checksum DB verify them.
FROM golang:${GO_VERSION}-alpine AS gobuild
ARG GITLEAKS_VERSION
ARG OSV_SCANNER_VERSION
ENV CGO_ENABLED=0 GOFLAGS=-trimpath
RUN go install github.com/zricethezav/gitleaks/v8@${GITLEAKS_VERSION} \
 && go install github.com/google/osv-scanner/v2/cmd/osv-scanner@${OSV_SCANNER_VERSION}

# --- Runtime: the official Semgrep image (non-root variant) plus the two static Go binaries.
FROM semgrep/semgrep:${SEMGREP_VERSION}-nonroot
COPY --from=gobuild /go/bin/gitleaks /usr/local/bin/gitleaks
COPY --from=gobuild /go/bin/osv-scanner /usr/local/bin/osv-scanner

# Semgrep must never phone home from the sandbox (there is no network anyway).
ENV SEMGREP_SEND_METRICS=off \
    SEMGREP_ENABLE_VERSION_CHECK=0 \
    HOME=/tmp

WORKDIR /src
USER 65534:65534
# No ENTRYPOINT: the worker passes the exact scanner command for each run.
