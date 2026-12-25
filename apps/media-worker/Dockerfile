# Media worker (ADR 0012 §5): Node 22 with an ffmpeg build that has libsvtav1, libx265,
# libopus, libvmaf and NVENC. Debian's ffmpeg lacks libvmaf, so a static GPL build from
# BtbN/FFmpeg-Builds is used; pin FFMPEG_BUILD to a dated release for reproducible images.
# Build from the repository root:  docker build -f apps/media-worker/Dockerfile -t edusaas-media-worker .
FROM node:22-bookworm-slim AS base
RUN corepack enable

FROM base AS build
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter=@edusaas/media-worker... \
 && pnpm deploy --filter=@edusaas/media-worker --prod /out

FROM base AS ffmpeg
ARG FFMPEG_BUILD=latest
ARG FFMPEG_ASSET=ffmpeg-master-latest-linux64-gpl.tar.xz
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && curl -fsSL "https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_BUILD}/${FFMPEG_ASSET}" -o /tmp/ff.tar.xz \
 && mkdir -p /opt/ffmpeg && tar -xJf /tmp/ff.tar.xz -C /opt/ffmpeg --strip-components=1 \
 && /opt/ffmpeg/bin/ffmpeg -hide_banner -encoders | grep -q libsvtav1 \
 && /opt/ffmpeg/bin/ffmpeg -hide_banner -filters | grep -q libvmaf

FROM base
ENV NODE_ENV=production FFMPEG_PATH=/opt/ffmpeg/bin/ffmpeg FFPROBE_PATH=/opt/ffmpeg/bin/ffprobe
COPY --from=ffmpeg /opt/ffmpeg/bin /opt/ffmpeg/bin
WORKDIR /app
COPY --from=build /out .
USER node
EXPOSE 4300
HEALTHCHECK CMD node -e "fetch('http://localhost:4300/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
