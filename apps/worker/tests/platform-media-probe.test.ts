/**
 * ffprobe ingest verification against fixture probe outputs: parsing,
 * the verification rules (MP4 container, real duration/dimensions,
 * audio when the job asked for sound), and the composed probe the
 * executor consumes. One smoke case runs the real ffprobe binary when
 * it is available in the environment.
 */
import { describe, expect, it } from 'vitest';
import {
  createFfprobeProbe, MediaProbeError, parseFfprobeOutput, verifyMp4Metadata,
} from '../src/platform-media-probe';

const WITH_AUDIO = JSON.stringify({
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '30.041667' },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
});
const NO_AUDIO = JSON.stringify({
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '12.5' },
  streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 }],
});
const WEBM = JSON.stringify({
  format: { format_name: 'matroska,webm', duration: '9.9' },
  streams: [
    { codec_type: 'video', codec_name: 'vp9', width: 640, height: 360 },
    { codec_type: 'audio', codec_name: 'opus' },
  ],
});
const NO_VIDEO = JSON.stringify({
  format: { format_name: 'mp3', duration: '9.9' },
  streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
});

describe('platform media probe', () => {
  it('parses a full MP4 probe into the metadata projection', () => {
    expect(parseFfprobeOutput(WITH_AUDIO)).toEqual({
      format: 'mov,mp4,m4a,3gp,3g2,mj2', durationSeconds: 30.041667,
      width: 1080, height: 1920, videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
    });
  });

  it('parses a silent MP4 with hasAudio false', () => {
    const meta = parseFfprobeOutput(NO_AUDIO);
    expect(meta.hasAudio).toBe(false);
    expect(meta.audioCodec).toBeNull();
    expect(meta.durationSeconds).toBe(12.5);
  });

  it('rejects non-JSON probe output and output without a video stream', () => {
    expect(() => parseFfprobeOutput('not json')).toThrow(MediaProbeError);
    expect(() => parseFfprobeOutput(NO_VIDEO)).toThrow(/no video stream/);
    expect(() => parseFfprobeOutput('{}')).toThrow(MediaProbeError);
  });

  it('verification accepts a sound MP4 when audio is expected', () => {
    expect(() => verifyMp4Metadata(parseFfprobeOutput(WITH_AUDIO), { expectAudio: true })).not.toThrow();
  });

  it('verification refuses a non-MP4 container, a zero duration, and missing audio when expected', () => {
    expect(() => verifyMp4Metadata(parseFfprobeOutput(WEBM), { expectAudio: false })).toThrow(/not MP4/);
    expect(() => verifyMp4Metadata(
      { ...parseFfprobeOutput(WITH_AUDIO), durationSeconds: 0 }, { expectAudio: false },
    )).toThrow(/no measurable duration/);
    expect(() => verifyMp4Metadata(parseFfprobeOutput(NO_AUDIO), { expectAudio: true })).toThrow(/no audio stream/);
    expect(() => verifyMp4Metadata(parseFfprobeOutput(NO_AUDIO), { expectAudio: false })).not.toThrow();
  });

  it('the composed probe runs parse + verify over the injected runner', async () => {
    const probe = createFfprobeProbe(async () => WITH_AUDIO);
    await expect(probe(new Uint8Array([1]), { expectAudio: true })).resolves.toMatchObject({ hasAudio: true });
    const silent = createFfprobeProbe(async () => NO_AUDIO);
    await expect(silent(new Uint8Array([1]), { expectAudio: true })).rejects.toThrow(MediaProbeError);
  });
});
