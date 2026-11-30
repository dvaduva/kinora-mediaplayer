# syntax=docker/dockerfile:1
# Kinora server with the web and TV UIs, ffmpeg included. Multi-arch (linux/amd64, linux/arm64):
#   docker buildx build --platform linux/amd64,linux/arm64 -t kinora .
# Run it with docker-compose.yml, or see docs/docker.md.

ARG NODE_IMAGE=node:24-trixie-slim

# The UIs are plain static files, so they are built once on the build machine's own platform (no emulation).
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS ui
RUN npm install -g pnpm@10.15.0
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter @kinora/web... --filter @kinora/tv... \
 && pnpm --filter @kinora/web --filter @kinora/tv build

# Server dependencies for the target platform (better-sqlite3 is a native module).
FROM ${NODE_IMAGE} AS server
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.15.0
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter @kinora/server...

FROM ${NODE_IMAGE}
ARG TARGETARCH
# VAAPI drivers for KINORA_VIDEO_ENCODER=h264_vaapi on amd64: i965 for older Intel (Braswell, Apollo Lake… up to
# Coffee Lake), iHD for Broadwell and newer, Mesa for AMD graphics. vainfo checks what the GPU can do.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && if [ "$TARGETARCH" = "amd64" ]; then \
      apt-get install -y --no-install-recommends i965-va-driver intel-media-va-driver mesa-va-drivers vainfo; \
    fi \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server /app /app
COPY --from=ui /app/apps/web/dist /app/apps/web/dist
COPY --from=ui /app/apps/tv/dist /app/apps/tv/dist

# Listening beyond the container needs KINORA_ACCESS_KEY; the server refuses to start without it.
ENV NODE_ENV=production \
    PORT=3001 \
    KINORA_HOST=0.0.0.0 \
    KINORA_DATA_DIR=/data
VOLUME /data
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

WORKDIR /app/apps/server
# tini reaps the ffmpeg children and forwards SIGTERM, so `docker stop` shuts the server down cleanly.
ENTRYPOINT ["tini", "--"]
CMD ["node", "--import", "tsx", "src/index.ts"]
