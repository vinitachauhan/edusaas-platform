import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE, qcDecision } from '@edusaas/media';
import { codecLabel, FfmpegTranscoder, SimulatedTranscoder } from '../src/transcoder';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('codec labels', () => {
  it('names what the profile produces', () => {
    expect(codecLabel({ kind: 'board', source: 'screen' }, DEFAULT_PROFILE)).toBe('av1/svt');
    expect(codecLabel({ kind: 'camera' }, { ...DEFAULT_PROFILE, cameraCodec: 'hevc' })).toBe(
      'hevc/x265',
    );
    expect(codecLabel({ kind: 'camera' }, { ...DEFAULT_PROFILE, encoder: 'nvenc' })).toBe(
      'av1_nvenc',
    );
    expect(codecLabel({ kind: 'audio' }, { ...DEFAULT_PROFILE, audioKbps: 60 })).toBe('opus/48k');
  });
});

describe('simulated transcoder (development and tests only)', () => {
  it('encodes smaller, keeps the length, packages HLS and DASH', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sim-'));
    const raw = path.join(dir, 'raw.webm');
    await writeFile(raw, Buffer.alloc(8000, 7));
    const tc = new SimulatedTranscoder();
    tc.setLength(raw, 120_000);
    const out = path.join(dir, 'encoded.mp4');
    await tc.encode(raw, out, { kind: 'board', source: 'screen' });
    expect((await stat(out)).size).toBe(1000);
    expect(await tc.durationMs(out)).toBe(120_000);
    await tc.package(out, path.join(dir, 'pkg'));
    expect((await readdir(path.join(dir, 'pkg'))).sort()).toEqual([
      'manifest.mpd',
      'master.m3u8',
      'media_0.m3u8',
      'seg-0-00001.m4s',
    ]);
  });

  it('can be told to fail QC for a kind', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sim-'));
    const raw = path.join(dir, 'raw.webm');
    await writeFile(raw, Buffer.alloc(800, 1));
    const tc = new SimulatedTranscoder({
      vmafMean: 95,
      vmafP5: 90,
      sharpness: 0.97,
      failKinds: ['board'],
    });
    const out = path.join(dir, 'encoded.mp4');
    await tc.encode(raw, out, { kind: 'board', source: 'screen' });
    const v = await tc.vmaf(out);
    const s = await tc.sharpness(raw, out);
    const r = qcDecision('board', {
      rawDurationMs: 60_000,
      encodedDurationMs: 60_000,
      decodeOk: true,
      vmafMean: v.mean,
      vmafP5: v.p5,
      sharpnessRatios: s,
    });
    expect(r.passed).toBe(false);
  });
});

// Runs only where ffmpeg is installed (not on the development laptop used for Phase 10).
describe.skipIf(!hasFfmpeg)('ffmpeg transcoder on a generated clip', () => {
  it('encodes a text-like board clip, passes QC and packages it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ff-'));
    const raw = path.join(dir, 'raw.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=15:duration=20',
      '-c:v',
      'libx264',
      '-crf',
      '12',
      raw,
    ]);
    const tc = new FfmpegTranscoder();
    const out = path.join(dir, 'encoded.mp4');
    await tc.encode(raw, out, { kind: 'board', source: 'screen' }, DEFAULT_PROFILE);
    const vmaf = await tc.vmaf(out, raw, 5, dir);
    const sharp = await tc.sharpness(raw, out);
    expect(vmaf.mean).toBeGreaterThan(50);
    expect(sharp.length).toBeGreaterThan(0);
    await tc.package(out, path.join(dir, 'pkg'));
    expect(await readFile(path.join(dir, 'pkg', 'manifest.mpd'), 'utf8')).toContain('MPD');
  }, 300_000);
});
