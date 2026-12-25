import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { loadDotEnv } from '@edusaas/config';
import { createDb, type RegionDatabase } from '@edusaas/db';
import { createStorage } from '@edusaas/storage';
import { readMediaEnv } from './env';
import { MediaPipeline, type RunStats } from './pipeline';
import { probeEncoders, probeTool } from './toolchain';
import { FfmpegTranscoder, SimulatedTranscoder } from './transcoder';

await loadDotEnv();
const env = readMediaEnv();

const ffmpeg = await probeTool(env.FFMPEG_PATH);
const encoders = ffmpeg.available ? await probeEncoders(env.FFMPEG_PATH) : null;
if (env.MEDIA_TRANSCODER === 'ffmpeg' && !ffmpeg.available)
  console.warn('[media-worker] ffmpeg not found: tracks wait as raw_ready until it is installed');
if (encoders && !encoders.libsvtav1) console.warn('[media-worker] ffmpeg has no libsvtav1 encoder');
if (encoders && !encoders.libvmaf)
  console.warn('[media-worker] ffmpeg has no libvmaf filter: board QC will fail');

let last: { at: string; stats: RunStats } | null = null;
let lastError: string | null = null;

if (env.DATABASE_URL && (env.MEDIA_TRANSCODER === 'simulated' || ffmpeg.available)) {
  const db = createDb<RegionDatabase>({
    connectionString: env.DATABASE_URL,
    applicationName: `edusaas-media-${env.REGION}`,
    datesAsText: true,
    maxConnections: 4,
  });
  const pipeline = new MediaPipeline({
    db,
    storage: createStorage({
      ...env,
      STORAGE_LOCAL_DIR:
        env.STORAGE_LOCAL_DIR ?? path.join(tmpdir(), `edusaas-storage-${env.REGION}`),
      STORAGE_PUBLIC_URL: env.STORAGE_PUBLIC_URL ?? 'http://localhost:4000',
    }),
    transcoder:
      env.MEDIA_TRANSCODER === 'simulated'
        ? new SimulatedTranscoder()
        : new FfmpegTranscoder(env.FFMPEG_PATH, env.FFPROBE_PATH),
    profile: {
      encoder: env.MEDIA_ENCODER,
      cameraCodec: env.MEDIA_CAMERA_CODEC,
      audioKbps: env.MEDIA_AUDIO_KBPS,
    },
    workDir: env.MEDIA_WORK_DIR ?? path.join(tmpdir(), `edusaas-media-${env.REGION}`),
    workerId: `${hostname()}:${process.pid}`,
    maxAttempts: env.MEDIA_MAX_ATTEMPTS,
    logger: {
      log: (m) => console.log(`[media-worker] ${m}`),
      warn: (m) => console.warn(`[media-worker] ${m}`),
      error: (m) => console.error(`[media-worker] ${m}`),
    },
  });
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      last = { at: new Date().toISOString(), stats: await pipeline.runOnce() };
      lastError = null;
    } catch (e) {
      lastError = (e as Error).message;
      console.error(`[media-worker] run failed: ${lastError}`);
    } finally {
      running = false;
    }
  };
  if (env.MEDIA_POLL_SECONDS > 0) setInterval(() => void tick(), env.MEDIA_POLL_SECONDS * 1000);
  void tick();
}

createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'media-worker',
        region: env.REGION,
        transcoder: env.MEDIA_TRANSCODER,
        encoder: env.MEDIA_ENCODER,
        ffmpeg: ffmpeg.available,
        encoders,
        database: !!env.DATABASE_URL,
        last,
        lastError,
      }),
    );
    return;
  }
  res.writeHead(404).end();
}).listen(env.MEDIA_WORKER_HEALTH_PORT, () => {
  console.log(
    `[media-worker] (${env.REGION}) health on http://localhost:${env.MEDIA_WORKER_HEALTH_PORT}/health`,
  );
});
