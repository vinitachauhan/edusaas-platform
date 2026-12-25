/**
 * ffmpeg command lines for the recording pipeline (ADR 0012 §5). Pure functions:
 * the media worker runs them, tests check them, and the benchmark compares them.
 */
export type TrackKind = 'board' | 'camera' | 'audio';
/** What the board track shows: a shared screen, the whiteboard canvas, or a camera on a physical board. */
export type BoardSource = 'screen' | 'whiteboard' | 'board_camera';

export interface EncodeProfile {
  /** CPU SVT-AV1 (default) or GPU NVENC: the choice waits on the benchmark (Q11). */
  encoder: 'svt' | 'nvenc';
  cameraCodec: 'av1' | 'hevc';
  /** 32–48 kbps. */
  audioKbps: number;
}

export const DEFAULT_PROFILE: EncodeProfile = { encoder: 'svt', cameraCodec: 'av1', audioKbps: 40 };

export interface TrackSpec {
  kind: TrackKind;
  source?: BoardSource | null;
}

/** Frame rate after encoding: text barely changes, a face needs motion. */
export function targetFps(t: TrackSpec): number {
  if (t.kind === 'camera') return 24;
  if (t.kind === 'board') return t.source === 'board_camera' ? 10 : 5;
  return 0;
}

/** Container and extension for the encoded file. */
export function encodedName(t: TrackSpec): string {
  return t.kind === 'audio' ? 'encoded.webm' : 'encoded.mp4';
}

const COMMON = ['-hide_banner', '-nostdin', '-y'];

function boardVideo(t: TrackSpec, p: EncodeProfile): string[] {
  const fps = targetFps(t);
  // Never upscale; keep up to 1080p so text stays readable.
  const scale = `scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const filters = ['-vf', `fps=${fps},${scale}`];
  const gop = String(fps * 60);
  if (p.encoder === 'nvenc')
    return [
      ...filters,
      '-c:v',
      'av1_nvenc',
      '-preset',
      'p6',
      '-tune',
      'hq',
      '-rc',
      'vbr',
      '-cq',
      '30',
      '-g',
      gop,
    ];
  const scm = t.source === 'board_camera' ? 2 : 1;
  return [
    ...filters,
    '-c:v',
    'libsvtav1',
    '-preset',
    '6',
    '-crf',
    '32',
    '-g',
    gop,
    '-svtav1-params',
    `scm=${scm}:tune=0:enable-overlays=1`,
    '-pix_fmt',
    'yuv420p',
  ];
}

function cameraVideo(p: EncodeProfile): string[] {
  const filters = ['-vf', `fps=24,scale=-2:'min(720,ih)':force_divisible_by=2`];
  if (p.cameraCodec === 'hevc') {
    if (p.encoder === 'nvenc')
      return [
        ...filters,
        '-c:v',
        'hevc_nvenc',
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-cq',
        '30',
        '-tag:v',
        'hvc1',
      ];
    return [
      ...filters,
      '-c:v',
      'libx265',
      '-preset',
      'medium',
      '-crf',
      '30',
      '-tag:v',
      'hvc1',
      '-pix_fmt',
      'yuv420p',
    ];
  }
  if (p.encoder === 'nvenc')
    return [
      ...filters,
      '-c:v',
      'av1_nvenc',
      '-preset',
      'p6',
      '-rc',
      'vbr',
      '-cq',
      '38',
      '-g',
      '240',
    ];
  return [
    ...filters,
    '-c:v',
    'libsvtav1',
    '-preset',
    '8',
    '-crf',
    '40',
    '-g',
    '240',
    '-pix_fmt',
    'yuv420p',
  ];
}

/** Encode one raw track. Video drops audio and the other way round. */
export function encodeArgs(
  input: string,
  output: string,
  t: TrackSpec,
  p = DEFAULT_PROFILE,
): string[] {
  if (t.kind === 'audio') {
    const kbps = Math.min(48, Math.max(32, Math.round(p.audioKbps)));
    return [
      ...COMMON,
      '-i',
      input,
      '-vn',
      '-c:a',
      'libopus',
      '-b:a',
      `${kbps}k`,
      '-vbr',
      'on',
      '-application',
      'voip',
      '-ac',
      '1',
      '-ar',
      '48000',
      output,
    ];
  }
  const video = t.kind === 'board' ? boardVideo(t, p) : cameraVideo(p);
  return [...COMMON, '-i', input, '-an', ...video, '-movflags', '+faststart', output];
}

/**
 * VMAF of the encoded file against the raw one at the encoded frame rate and size.
 * Writes libvmaf's JSON log to `logPath`.
 */
export function vmafArgs(encoded: string, raw: string, fps: number, logPath: string): string[] {
  const esc = logPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  return [
    ...COMMON,
    '-i',
    encoded,
    '-i',
    raw,
    '-lavfi',
    `[0:v]setpts=PTS-STARTPTS[d];[1:v]fps=${fps},setpts=PTS-STARTPTS[r0];[r0][d]scale2ref=flags=bicubic[r][d2];[d2][r]libvmaf=log_fmt=json:log_path='${esc}':n_threads=4`,
    '-f',
    'null',
    '-',
  ];
}

/**
 * One grey frame every `everySeconds`, scaled to w×h, as raw bytes on stdout, for
 * the text-sharpness check.
 */
export function frameSampleArgs(
  input: string,
  everySeconds: number,
  w: number,
  h: number,
): string[] {
  return [
    ...COMMON,
    '-i',
    input,
    '-an',
    '-vf',
    `fps=1/${everySeconds},scale=${w}:${h}:flags=bicubic,format=gray`,
    '-f',
    'rawvideo',
    'pipe:1',
  ];
}

/** Decodes the whole file and reports errors only: the audio QC and a general sanity check. */
export function decodeCheckArgs(input: string): string[] {
  return ['-hide_banner', '-nostdin', '-v', 'error', '-i', input, '-f', 'null', '-'];
}

/** Duration (seconds) of the first stream of the kind, as plain text. */
export function probeArgs(input: string): string[] {
  return ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input];
}

/** CMAF segments with both an HLS playlist and a DASH manifest, without re-encoding. */
export function packageArgs(input: string, outDir: string): string[] {
  const dir = outDir.replace(/\\/g, '/');
  return [
    ...COMMON,
    '-i',
    input,
    '-map',
    '0',
    '-c',
    'copy',
    '-f',
    'dash',
    '-seg_duration',
    '6',
    '-use_template',
    '1',
    '-use_timeline',
    '0',
    '-hls_playlist',
    '1',
    '-hls_master_name',
    'master.m3u8',
    '-init_seg_name',
    'init-$RepresentationID$.m4s',
    '-media_seg_name',
    'seg-$RepresentationID$-$Number%05d$.m4s',
    `${dir}/manifest.mpd`,
  ];
}

/** Variance of the Laplacian over a grey frame: higher means sharper edges (text). */
export function laplacianVariance(gray: Uint8Array, w: number, h: number): number {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = 4 * gray[i]! - gray[i - 1]! - gray[i + 1]! - gray[i - w]! - gray[i + w]!;
      sum += v;
      sumSq += v * v;
      n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

/** Splits raw grey frames on stdout into per-frame sharpness. */
export function frameSharpness(buf: Uint8Array, w: number, h: number): number[] {
  const size = w * h;
  const out: number[] = [];
  for (let o = 0; o + size <= buf.length; o += size)
    out.push(laplacianVariance(buf.subarray(o, o + size), w, h));
  return out;
}
