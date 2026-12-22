# ClipKeep Security Review

**Review date:** 2026-12-22
**Scope:** Backend URL fetching, download jobs, process execution, file handling,
resource limits, and yt-dlp provisioning.

## Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | Critical | yt-dlp was fetched from a mutable `latest` release without integrity verification. | Fixed for automatic provisioning and Docker images. |
| 2 | High | User-controlled URLs lacked DNS/IP validation and direct-download redirects could reach private destinations. | Fixed for direct downloads; extractor-managed yt-dlp requests remain a deployment egress-control limitation. |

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
DNS-pinned by ClipKeep’s Node HTTP client. Production deployments should apply
outbound firewall or network-policy controls to the backend and yt-dlp
subprocesses.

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
- User-facing errors avoid internal diagnostics; logged URLs and diagnostic
  URLs have query strings and fragments redacted.

## Verification

- `npm test`: 15 local tests passed, covering URL/IP/DNS checks, direct
  redirects, local streamed downloads, chunked size enforcement, timeout,
  cancellation, TTL cleanup, simultaneous transfers, job-cap enforcement,
  yt-dlp process-tree cancellation, and FFmpeg argument/fallback behavior.
- Frontend build and JavaScript syntax checks passed.
- The server started successfully and `/api/health` returned `200`; private
  IPv6 input was rejected.
- No dependencies were added.

Real FFmpeg muxing, audio/video playback and synchronization, Windows process
termination, and performance benchmarking were not verified in this
environment. FFmpeg is not installed here; conversion behavior was checked
with controlled fake executables, not a real media transcode.
