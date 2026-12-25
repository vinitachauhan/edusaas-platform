import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface ToolStatus {
  name: string;
  available: boolean;
  version?: string;
}

/** Reports whether a CLI tool is on PATH, for the health endpoint. */
export async function probeTool(name: string, args: string[] = ['-version']): Promise<ToolStatus> {
  try {
    const { stdout } = await run(name, args, { timeout: 5000 });
    return { name, available: true, version: stdout.split('\n')[0]?.trim() };
  } catch {
    return { name, available: false };
  }
}

export interface EncoderSupport {
  libsvtav1: boolean;
  libx265: boolean;
  libopus: boolean;
  av1_nvenc: boolean;
  hevc_nvenc: boolean;
  libvmaf: boolean;
}

/** Which encoders and filters this ffmpeg build has (ADR 0012 §5). */
export async function probeEncoders(ffmpeg = 'ffmpeg'): Promise<EncoderSupport> {
  const list = async (flag: string) => {
    try {
      return (
        await run(ffmpeg, ['-hide_banner', flag], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
      ).stdout;
    } catch {
      return '';
    }
  };
  const enc = await list('-encoders');
  const filters = await list('-filters');
  const has = (s: string, name: string) => new RegExp(`\\s${name}\\s`).test(s);
  return {
    libsvtav1: has(enc, 'libsvtav1'),
    libx265: has(enc, 'libx265'),
    libopus: has(enc, 'libopus'),
    av1_nvenc: has(enc, 'av1_nvenc'),
    hevc_nvenc: has(enc, 'hevc_nvenc'),
    libvmaf: has(filters, 'libvmaf'),
  };
}
