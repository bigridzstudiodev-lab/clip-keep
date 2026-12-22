# ClipKeep backend — Linux image with Node, yt-dlp and FFmpeg.
# Use a persistent host (Render, Railway, Fly.io, a VPS, Fly machine…).
# Ordinary Vercel serverless functions cannot run long media downloads or
# keep yt-dlp/FFmpeg processes alive reliably.
FROM node:20-bookworm-slim

ARG TARGETARCH

# FFmpeg + FFprobe + Python (yt-dlp needs Python for some extractors).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# Pin the backend engine to a release and verify its published SHA-256 before use.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) asset=yt-dlp_linux; sha=57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a ;; \
      arm64) asset=yt-dlp_linux_aarch64; sha=13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a ;; \
      *) echo "Unsupported yt-dlp architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --retry 3 \
      "https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/$asset" \
      -o /usr/local/bin/yt-dlp; \
    echo "$sha  /usr/local/bin/yt-dlp" | sha256sum --check --status; \
    chmod 0755 /usr/local/bin/yt-dlp

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js index.html ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=8080
# server.js resolves the yt-dlp binary from PATH on Linux automatically.
USER node
EXPOSE 8080

CMD ["node", "server.js"]
