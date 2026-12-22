# ClipKeep backend — Linux image with Node, yt-dlp and FFmpeg.
# Use a persistent host (Render, Railway, Fly.io, a VPS, Fly machine…).
# Ordinary Vercel serverless functions cannot run long media downloads or
# keep yt-dlp/FFmpeg processes alive reliably.
FROM node:20-bookworm-slim

# FFmpeg + FFprobe + Python (yt-dlp needs Python for some extractors).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# Latest Linux yt-dlp binary (avoids the Windows yt-dlp.exe shipped in the repo).
RUN curl -L --fail -o /usr/local/bin/yt-dlp \
      https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
 && chmod +x /usr/local/bin/yt-dlp

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js index.html ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=8080
# server.js resolves the yt-dlp binary from PATH on Linux automatically.
EXPOSE 8080

CMD ["node", "server.js"]
