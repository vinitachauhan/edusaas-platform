import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  decodeCheckArgs,
  type EncodeProfile,
  encodeArgs,
  frameSampleArgs,
  laplacianVariance,
  packageArgs,
  parseVmafLog,
  probeArgs,
  sharpnessRatios,
  type TrackSpec,
  vmafArgs,
} from '@edusaas/media';

/**
 * What the pipeline needs from an encoder (ADR 0012 §5). `ffmpeg` runs the real
 * tools; `simulated` stands in for development and tests, and is refused in
 * staging and production by the worker's env check.
 */
export interface Transcoder {
  readonly name: 'ffmpeg' | 'simulated';
  /** Length in ms; `hint` is what egress reported, used when probing is not possible. */
  durationMs(file: string, hint?: number | null): Promise<number>;
  encode(input: string, output: string, spec: TrackSpec, profile: EncodeProfile): Promise<void>;
  /** Decodes the whole file; false on any decode error. */
  decodes(file: string): Promise<boolean>;
  vmaf(
    encoded: string,
    raw: string,
    fps: number,
    workDir: string,
  ): Promise<{ mean: number; p5: number }>;
  /** Encoded over raw text sharpness, one sampled frame every 10 s. */
  sharpness(raw: string, encoded: string): Promise<number[]>;
  /** CMAF segments with an HLS playlist and a DASH manifest, into `outDir`. */
  package(input: string, outDir: string): Promise<void>;
}

/** Codec label stored on the track, from the profile. */
export function codecLabel(spec: TrackSpec, p: EncodeProfile): string {
  if (spec.kind === 'audio') return `opus/${Math.min(48, Math.max(32, p.audioKbps))}k`;
  if (spec.kind === 'camera' && p.cameraCodec === 'hevc')
    return p.encoder === 'nvenc' ? 'hevc_nvenc' : 'hevc/x265';
  return p.encoder === 'nvenc' ? 'av1_nvenc' : 'av1/svt';
}

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs a tool; stdout can be streamed to `onData` instead of collected. */
function run(cmd: string, args: string[], onData?: (b: Buffer) => void): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (b: Buffer) => (onData ? onData(b) : out.push(b)));
    p.stderr.on('data', (b: Buffer) => {
      err = (err + b.toString()).slice(-8000);
    });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }));
  });
}

async function must(cmd: string, args: string[]) {
  const r = await run(cmd, args);
  if (r.code !== 0) throw new Error(`${cmd} failed (${r.code}): ${r.stderr.slice(-600)}`);
  return r;
}

const SAMPLE_W = 1280;
const SAMPLE_H = 720;
const SAMPLE_EVERY_S = 10;

export class FfmpegTranscoder implements Transcoder {
  readonly name = 'ffmpeg' as const;
  constructor(
    private readonly ffmpeg = 'ffmpeg',
    private readonly ffprobe = 'ffprobe',
  ) {}

  async durationMs(file: string, hint?: number | null) {
    const r = await run(this.ffprobe, probeArgs(file));
    const s = Number(r.stdout.toString().trim());
    if (r.code === 0 && Number.isFinite(s) && s > 0) return Math.round(s * 1000);
    if (hint) return hint;
    throw new Error(`Could not read the length of ${path.basename(file)}`);
  }

  async encode(input: string, output: string, spec: TrackSpec, profile: EncodeProfile) {
    await must(this.ffmpeg, encodeArgs(input, output, spec, profile));
  }

  async decodes(file: string) {
    const r = await run(this.ffmpeg, decodeCheckArgs(file));
    return r.code === 0 && r.stderr.trim() === '';
  }

  async vmaf(encoded: string, raw: string, fps: number, workDir: string) {
    const log = path.join(workDir, 'vmaf.json');
    await must(this.ffmpeg, vmafArgs(encoded, raw, fps, log));
    return parseVmafLog(await readFile(log, 'utf8'));
  }

  /** Streams grey frames and scores each as it arrives, so an hour never sits in memory. */
  private async frameScores(file: string) {
    const size = SAMPLE_W * SAMPLE_H;
    const scores: number[] = [];
    let pending = Buffer.alloc(0);
    const r = await run(
      this.ffmpeg,
      frameSampleArgs(file, SAMPLE_EVERY_S, SAMPLE_W, SAMPLE_H),
      (b) => {
        pending = Buffer.concat([pending, b]);
        while (pending.length >= size) {
          scores.push(laplacianVariance(pending.subarray(0, size), SAMPLE_W, SAMPLE_H));
          pending = pending.subarray(size);
        }
      },
    );
    if (r.code !== 0) throw new Error(`Frame sampling failed: ${r.stderr.slice(-400)}`);
    return scores;
  }

  async sharpness(raw: string, encoded: string) {
    const [a, b] = [await this.frameScores(raw), await this.frameScores(encoded)];
    return sharpnessRatios(a, b);
  }

  async package(input: string, outDir: string) {
    await mkdir(outDir, { recursive: true });
    await must(this.ffmpeg, packageArgs(input, outDir));
  }
}

export interface SimulatedScores {
  vmafMean: number;
  vmafP5: number;
  sharpness: number;
  /** Track kinds whose encode "fails" QC, to exercise the failure path. */
  failKinds?: ReadonlyArray<'board' | 'camera' | 'audio'>;
}

/**
 * Development and tests only. "Encoding" keeps the first eighth of the bytes and the
 * scores are configured, so the pipeline's states, storage and deletion rules can be
 * tested without ffmpeg. Its outputs are not playable.
 */
export class SimulatedTranscoder implements Transcoder {
  readonly name = 'simulated' as const;
  private readonly lengths = new Map<string, number>();
  private readonly kinds = new Map<string, TrackSpec['kind']>();

  constructor(
    private readonly scores: SimulatedScores = { vmafMean: 95, vmafP5: 90, sharpness: 0.97 },
    private readonly defaultMs = 60_000,
  ) {}

  async durationMs(file: string, hint?: number | null) {
    const ms = this.lengths.get(file) ?? hint ?? this.defaultMs;
    // The "encoded" file keeps the raw file's length.
    this.lengths.set(file, ms);
    return ms;
  }

  async encode(input: string, output: string, spec: TrackSpec) {
    const data = await readFile(input);
    await writeFile(output, data.subarray(0, Math.max(1, Math.ceil(data.length / 8))));
    this.lengths.set(output, this.lengths.get(input) ?? this.defaultMs);
    this.kinds.set(output, spec.kind);
  }

  /** Lets a test give the raw file a known length. */
  setLength(file: string, ms: number) {
    this.lengths.set(file, ms);
  }

  async decodes(file: string) {
    return (await stat(file)).size > 0;
  }

  private failing(file: string) {
    const k = this.kinds.get(file);
    return !!k && !!this.scores.failKinds?.includes(k);
  }

  async vmaf(encoded: string) {
    return this.failing(encoded)
      ? { mean: 40, p5: 20 }
      : { mean: this.scores.vmafMean, p5: this.scores.vmafP5 };
  }

  async sharpness(_raw: string, encoded: string) {
    return this.failing(encoded) ? [0.4, 0.5] : [this.scores.sharpness, this.scores.sharpness];
  }

  async package(input: string, outDir: string) {
    await mkdir(outDir, { recursive: true });
    await copyFile(input, path.join(outDir, 'seg-0-00001.m4s'));
    await writeFile(
      path.join(outDir, 'master.m3u8'),
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmedia_0.m3u8\n',
    );
    await writeFile(
      path.join(outDir, 'media_0.m3u8'),
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6,\nseg-0-00001.m4s\n#EXT-X-ENDLIST\n',
    );
    await writeFile(
      path.join(outDir, 'manifest.mpd'),
      '<?xml version="1.0"?><MPD type="static"/>\n',
    );
  }
}
