/**
 * Encoder benchmark for Q11 (ADR 0012 §10): CPU SVT-AV1 against GPU NVENC (and x265
 * for the camera) on a real lecture track. For each candidate it reports speed (times
 * real time), size per hour and VMAF against the input, as a table and as JSON.
 *
 *   pnpm --filter @edusaas/media-worker benchmark -- --input lecture-board.webm --kind board
 *   options: --source screen|whiteboard|board_camera   --out <folder>   --ffmpeg <path>
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type EncodeProfile, encodedName, targetFps, type TrackSpec } from '@edusaas/media';
import { probeEncoders } from './toolchain';
import { codecLabel, FfmpegTranscoder } from './transcoder';

const { values } = parseArgs({
  options: {
    input: { type: 'string' },
    kind: { type: 'string', default: 'board' },
    source: { type: 'string', default: 'screen' },
    out: { type: 'string', default: 'benchmark-out' },
    ffmpeg: { type: 'string', default: 'ffmpeg' },
    ffprobe: { type: 'string', default: 'ffprobe' },
  },
});

if (!values.input) {
  console.error(
    'Usage: benchmark --input <file> [--kind board|camera|audio] [--source screen|whiteboard|board_camera]',
  );
  process.exit(2);
}
const kind = values.kind as TrackSpec['kind'];
const spec: TrackSpec = {
  kind,
  source: kind === 'board' ? (values.source as TrackSpec['source']) : null,
};
const tc = new FfmpegTranscoder(values.ffmpeg, values.ffprobe);
const support = await probeEncoders(values.ffmpeg);

const base: EncodeProfile = { encoder: 'svt', cameraCodec: 'av1', audioKbps: 40 };
const candidates: { name: string; profile: EncodeProfile; needs: keyof typeof support }[] =
  kind === 'audio'
    ? [32, 40, 48].map((k) => ({
        name: `opus ${k}k`,
        profile: { ...base, audioKbps: k },
        needs: 'libopus' as const,
      }))
    : kind === 'camera'
      ? [
          { name: 'SVT-AV1 (CPU)', profile: base, needs: 'libsvtav1' },
          { name: 'x265 HEVC (CPU)', profile: { ...base, cameraCodec: 'hevc' }, needs: 'libx265' },
          { name: 'AV1 NVENC (GPU)', profile: { ...base, encoder: 'nvenc' }, needs: 'av1_nvenc' },
          {
            name: 'HEVC NVENC (GPU)',
            profile: { ...base, encoder: 'nvenc', cameraCodec: 'hevc' },
            needs: 'hevc_nvenc',
          },
        ]
      : [
          { name: 'SVT-AV1 screen content (CPU)', profile: base, needs: 'libsvtav1' },
          { name: 'AV1 NVENC (GPU)', profile: { ...base, encoder: 'nvenc' }, needs: 'av1_nvenc' },
        ];

const input = path.resolve(values.input);
const inputMs = await tc.durationMs(input);
const hours = inputMs / 3_600_000;
await mkdir(values.out, { recursive: true });

const results = [];
for (const c of candidates) {
  if (!support[c.needs]) {
    results.push({ candidate: c.name, skipped: `ffmpeg has no ${c.needs}` });
    continue;
  }
  const dir = path.join(values.out, c.name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase());
  await mkdir(dir, { recursive: true });
  const output = path.join(dir, encodedName(spec));
  const t0 = performance.now();
  await tc.encode(input, output, spec, c.profile);
  const seconds = (performance.now() - t0) / 1000;
  const size = (await stat(output)).size;
  const vmaf =
    kind === 'audio' ? null : await tc.vmaf(output, input, targetFps(spec), dir).catch(() => null);
  const sharp = kind === 'board' ? await tc.sharpness(input, output).catch(() => null) : null;
  results.push({
    candidate: c.name,
    codec: codecLabel(spec, c.profile),
    encodeSeconds: Math.round(seconds * 10) / 10,
    timesRealTime: Math.round((inputMs / 1000 / seconds) * 100) / 100,
    bytes: size,
    mbPerHour: Math.round(size / hours / 1e6),
    kbps: Math.round((size * 8) / (inputMs / 1000) / 1000),
    vmafMean: vmaf ? Math.round(vmaf.mean * 10) / 10 : null,
    vmafP5: vmaf ? Math.round(vmaf.p5 * 10) / 10 : null,
    sharpnessMean: sharp?.length
      ? Math.round((sharp.reduce((a, b) => a + b, 0) / sharp.length) * 1000) / 1000
      : null,
  });
}

console.table(results);
const report = {
  input: path.basename(input),
  kind,
  source: spec.source,
  inputMs,
  support,
  results,
  at: new Date().toISOString(),
};
await writeFile(path.join(values.out, 'benchmark.json'), JSON.stringify(report, null, 2));
console.log(`Saved ${path.join(values.out, 'benchmark.json')}`);
