/**
 * @file platform-media-probe.ts
 * @description ffprobe ingest verification for platform video jobs.
 *
 * Orba's proven video line ffprobes every delivered MP4 before the job
 * completes (container, picture/audio streams, duration); TuGPT's
 * executor previously trusted the egress-fetched bytes and the response
 * content type. This module is the probe discipline ported to the
 * worker: the downloaded bytes are written to a temp file, ffprobe
 * reads the container, and the parsed metadata is verified against what
 * the job actually asked for — a real MP4 container, a video stream
 * with dimensions, a positive duration, and an audio stream whenever
 * the job's spec left narration or music on. A failed verification is a
 * typed MEDIA_VERIFICATION_FAILED: the job fails and the bytes are
 * never stored, so a broken or wrong artifact can never be presented
 * as a completed video.
 *
 * The probe runner is a seam: production runs the real ffprobe binary;
 * tests inject fixture outputs, so the suite has no binary dependency.
 * The measured metadata (never provider claims) is what the executor
 * records on the job via record_media_result_metadata.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Mp4Metadata {
  /** ffprobe format_name, verbatim (e.g. "mov,mp4,m4a,3gp,3g2,mj2"). */
  format: string;
  durationSeconds: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
}

export class MediaProbeError extends Error {
  readonly code = 'MEDIA_VERIFICATION_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'MediaProbeError';
  }
}

/** Runs ffprobe over the artifact bytes and returns its JSON stdout. */
export type ProbeRunner = (bytes: Uint8Array) => Promise<string>;

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}
interface FfprobeOutput {
  format?: { format_name?: string; duration?: string };
  streams?: FfprobeStream[];
}

/** Parse ffprobe's JSON into the metadata projection. Throws MediaProbeError on anything unusable. */
export function parseFfprobeOutput(text: string): Mp4Metadata {
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(text) as FfprobeOutput;
  } catch {
    throw new MediaProbeError('ffprobe did not return valid JSON');
  }
  const format = parsed.format?.format_name;
  if (typeof format !== 'string' || format === '') {
    throw new MediaProbeError('ffprobe reported no container format');
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video || typeof video.codec_name !== 'string' || video.codec_name === '') {
    throw new MediaProbeError('the artifact has no video stream');
  }
  const audio = streams.find((s) => s.codec_type === 'audio');
  const durationSeconds = Number(parsed.format?.duration);
  return {
    format,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    width: typeof video.width === 'number' ? video.width : 0,
    height: typeof video.height === 'number' ? video.height : 0,
    videoCodec: video.codec_name,
    audioCodec: audio && typeof audio.codec_name === 'string' ? audio.codec_name : null,
    hasAudio: audio !== undefined,
  };
}

/**
 * Verify measured metadata against the job's expectations. Throws
 * MediaProbeError naming the first failed expectation.
 */
export function verifyMp4Metadata(meta: Mp4Metadata, opts: { expectAudio: boolean }): void {
  const formats = meta.format.split(',').map((f) => f.trim());
  if (!formats.includes('mp4') && !formats.includes('mov')) {
    throw new MediaProbeError(`the artifact container is not MP4 (format: ${meta.format})`);
  }
  if (!(meta.durationSeconds > 0)) {
    throw new MediaProbeError('the artifact has no measurable duration');
  }
  if (!(meta.width > 0) || !(meta.height > 0)) {
    throw new MediaProbeError('the artifact video stream has no dimensions');
  }
  if (opts.expectAudio && !meta.hasAudio) {
    throw new MediaProbeError('the job requested narration or music but the artifact has no audio stream');
  }
}

/** The production runner: the real ffprobe binary over a temp file, always cleaned up. */
export const runFfprobe: ProbeRunner = async (bytes) => {
  const path = join(tmpdir(), `tugpt-probe-${randomUUID()}.mp4`);
  await writeFile(path, bytes);
  try {
    return await new Promise<string>((resolve, reject) => {
      execFile(
        'ffprobe',
        ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path],
        { maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => (err ? reject(new MediaProbeError(`ffprobe failed: ${err.message}`)) : resolve(stdout)),
      );
    });
  } finally {
    await rm(path, { force: true }).catch(() => undefined);
  }
};

/**
 * Build the executor's probe dependency: run, parse, verify. Resolves
 * with the measured metadata (which the executor records on the job);
 * rejects with MediaProbeError when the artifact fails verification —
 * including when ffprobe itself is unavailable, because an unverifiable
 * artifact must not complete (fail-closed, like the audit hook).
 */
export function createFfprobeProbe(runner: ProbeRunner = runFfprobe) {
  return async (bytes: Uint8Array, opts: { expectAudio: boolean }): Promise<Mp4Metadata> => {
    const meta = parseFfprobeOutput(await runner(bytes));
    verifyMp4Metadata(meta, opts);
    return meta;
  };
}
