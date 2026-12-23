# ClipKeep Security Review

**Review date:** 2026-12-22
**Scope:** Backend URL fetching, download jobs, process execution, file handling,
resource limits, and yt-dlp provisioning.

## Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | Critical | yt-dlp was fetched from a mutable `latest` release without integrity verification. | Fixed for automatic provisioning and Docker images. |
| 2 | High | User-controlled URLs lacked DNS/IP validation and direct-download redirects could reach private destinations. | Direct requests are pinned; yt-dlp secondary requests are mitigated by the dedicated Docker egress policy and ordered systemd units when installed. |

### 1. Mutable yt-dlp download

**Root cause:** Linux/macOS provisioning and the Docker image fetched a mutable
release asset and executed it without verifying its contents.

**Remediation:** Provisioning and Docker builds now use yt-dlp release
`2026.12.12`, architecture-specific SHA-256 values, temporary files, and
verification before making the binary executable. Provisioning follows only
validated public HTTPS redirects and rechecks any cached binary. The Linux
x64 asset in the local runtime matched its pinned SHA-256.

### 2. SSRF and redirect handling

**Root cause:** URL validation did not resolve hostnames or pin addresses, and
the direct-download client followed redirects without validating the target.

**Remediation:** URLs now reject credentials, internal/single-label hostnames,
private and reserved IPv4/IPv6 ranges, and DNS answers containing any blocked
address. Direct-link requests pin the validated address and validate every
redirect hop before connecting. Streamed byte limits, cancellation, and
timeouts are enforced.

**Remaining limitation:** yt-dlp performs its own extractor and CDN requests
after the initial URL has been validated. Those follow-on requests cannot be
DNS-pinned by ClipKeep’s Node HTTP client. The repository now includes
`scripts/install-docker-egress-policy.sh`, which installs Docker-host
`DOCKER-USER` rules for a dedicated bridge subnet and blocks private, reserved,
link-local, and cloud-metadata destinations for both IP families. This
mitigation applies only when operators create the documented network, run the
script successfully, and persist/reapply its rules after Docker or host
restarts; the supplied systemd units order policy installation before the
backend and reapply after Docker restarts. An unrestricted proxy or a manual
container attached to an unfiltered network remains outside the protection.

## Additional fixes in this change

- Direct HTTP downloads are tracked and aborted on cancellation, expiration,
  timeout, or size-limit violations; partial files are removed.
- yt-dlp runs in a detached POSIX process group and receives graceful
  termination before forced termination. Windows uses `taskkill /T` followed
  by a forced fallback.
- FFmpeg availability is checked at startup. Without it, audio remains in its
  source format and video selection requires an audio-bearing format rather
  than returning silent video.
- Info lookups are deduplicated and concurrency-limited. Direct HTTP agents,
  rate-limit state, temporary storage, yt-dlp diagnostics, and download sizes
  are bounded or cleaned up.
- yt-dlp's reported post-processing filepath is preferred over guessing from
  the largest temporary file. Its final output directory is checked against the
  configured size limit after process exit, closing a polling race.
- Info-extraction yt-dlp processes now use detached POSIX process groups and
  process-tree termination on timeout. Shutdown waits for graceful/forced
  termination before exiting.
- User-facing errors avoid internal diagnostics; logged URLs and diagnostic
  URLs have query strings and fragments redacted.

## Verification

- `npm test`: 17 local tests passed, covering URL/IP/DNS checks, direct
  redirects, local streamed downloads, chunked size enforcement, timeout,
  cancellation, TTL cleanup, simultaneous transfers, job-cap enforcement,
  yt-dlp process-tree cancellation and timeout cleanup, exact post-exit size
  enforcement, FFmpeg argument/fallback behavior, and the host egress-rule
  generation for IPv4 and IPv6.
- Frontend build and JavaScript syntax checks passed.
- The server started successfully and `/api/health` returned `200`; private
  IPv6 input was rejected.
- No dependencies were added.

- The Docker image built successfully and runs as UID/GID 1000 (`node`). The
  host firewall script syntax and generated rule set were checked using local
  stub firewall commands; live host firewall enforcement was not changed.
- In the image, generated 4-second MP4 (H.264/AAC) and WebM (VP8/Opus) files
  were probed; both had audio and video streams, with start offsets of 0 ms and
  14 ms respectively. MP3 and M4A conversions decoded to non-silent audio
  (RMS 2888.3 for each synthetic sine-wave fixture).
- A one-run loopback benchmark used a generated 32 MiB response and compared
  basic `http.get().pipe()` with the secure stream path. One transfer measured
  220.4 vs 277.3 MiB/s (0.145 vs 0.115 s); four concurrent transfers measured
  472.6 vs 414.3 MiB/s aggregate (0.271 vs 0.309 s). CPU ranged 93–99%; peak
  process RSS ranged 85–144 MiB. This is a noisy local control, not a
  before/after production-network benchmark and does not establish a speed
  improvement.

Real platform downloads, yt-dlp-to-FFmpeg integration on externally sourced
media, Windows process termination, and representative network-performance
benchmarks remain unverified. FFmpeg/FFprobe are unavailable on the host, but
were available in the validated Docker image. Production must configure
host/orchestrator egress controls for yt-dlp's secondary requests and enforce
container CPU, memory, PID, and scratch-disk limits; Docker bridge networking
alone does not provide those controls.
