/**
 * The kind-aware stored-line contract (Wave 3, Part B1): all three stored-line
 * writers (messages route, approved-call route, agent-turn) build their line
 * with storedToolContent, and parseStoredToolResult is its inverse. These
 * tests pin (a) backward compatibility — lines written before the contract
 * (video-only suffix, no suffix) parse with exactly the values they always
 * produced, the new imageJobId field simply null — and (b) round-trips for
 * BOTH media kinds through every line shape a writer can emit.
 */
import { describe, expect, it } from 'vitest';
import { mediaJobSuffix, parseStoredToolResult, storedToolContent } from './chat-errors';

const VIDEO_ID = 'c1111111-1111-4111-8111-111111111111';
const IMAGE_ID = 'd2222222-2222-4222-8222-222222222222';

describe('backward compatibility: pre-contract lines parse as before', () => {
  it('a video-only suffix line yields videoJobId and a null imageJobId', () => {
    expect(parseStoredToolResult(`TuGPT responded (video job ${VIDEO_ID})`, 'complete'))
      .toEqual({ provider: 'TuGPT', ok: true, code: null, approved: false, videoJobId: VIDEO_ID, imageJobId: null });
  });

  it('lines with no suffix parse exactly as before', () => {
    expect(parseStoredToolResult('Google Calendar responded', 'complete'))
      .toEqual({ provider: 'Google Calendar', ok: true, code: null, approved: false, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Outlook failed: SCOPE_MISSING', 'error'))
      .toEqual({ provider: 'Outlook', ok: false, code: 'SCOPE_MISSING', approved: false, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Acme Docs responded (approved call)', 'complete'))
      .toEqual({ provider: 'Acme Docs', ok: true, code: null, approved: true, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Integration failed: ERROR', 'error'))
      .toEqual({ provider: null, ok: false, code: 'ERROR', approved: false, videoJobId: null, imageJobId: null });
  });

  it('a non-UUID job suffix is not a job reference, for either kind', () => {
    expect(parseStoredToolResult('TuGPT responded (video job soon)', 'complete').videoJobId).toBeNull();
    expect(parseStoredToolResult('TuGPT responded (image job soon)', 'complete').imageJobId).toBeNull();
  });
});

describe('kind-aware suffix', () => {
  it('formats both kinds exactly', () => {
    expect(mediaJobSuffix('video', VIDEO_ID)).toBe(` (video job ${VIDEO_ID})`);
    expect(mediaJobSuffix('image', IMAGE_ID)).toBe(` (image job ${IMAGE_ID})`);
  });

  it('an image suffix fills imageJobId and leaves videoJobId null', () => {
    expect(parseStoredToolResult(`TuGPT responded (image job ${IMAGE_ID})`, 'complete'))
      .toEqual({ provider: 'TuGPT', ok: true, code: null, approved: false, videoJobId: null, imageJobId: IMAGE_ID });
  });
});

describe('round-trip through every writer line shape, both kinds', () => {
  // The shapes the three writers emit: messages route and agent-turn write
  // plain success / failure lines; the approved-call writer adds the approved
  // marker on success. All three now pass through storedToolContent.
  const shapes = [
    { name: 'messages/agent-turn success', input: { providerName: 'TuGPT', ok: true } },
    { name: 'messages/agent-turn failure', input: { providerName: 'TuGPT', ok: false, code: 'UNAVAILABLE' } },
    { name: 'approved-call success', input: { providerName: 'TuGPT', ok: true, approved: true } },
    { name: 'approved-call failure', input: { providerName: 'TuGPT', ok: false, code: 'APPROVAL_REQUIRED', approved: true } },
  ] as const;

  for (const shape of shapes) {
    for (const [kind, id] of [['video', VIDEO_ID], ['image', IMAGE_ID]] as const) {
      it(`${shape.name} with a ${kind} job`, () => {
        const line = storedToolContent({ ...shape.input, mediaJobId: id, mediaJobKind: kind });
        expect(line.endsWith(` (${kind} job ${id})`)).toBe(true);
        const parsed = parseStoredToolResult(line, shape.input.ok ? 'complete' : 'error');
        expect(parsed.provider).toBe('TuGPT');
        expect(parsed.ok).toBe(shape.input.ok);
        expect(parsed.code).toBe(shape.input.ok ? null : shape.input.code);
        expect(parsed.approved).toBe(shape.input.ok && 'approved' in shape.input ? shape.input.approved : false);
        expect(parsed.videoJobId).toBe(kind === 'video' ? id : null);
        expect(parsed.imageJobId).toBe(kind === 'image' ? id : null);
      });
    }
  }

  it('a missing kind defaults to video, matching the pre-contract writers', () => {
    const line = storedToolContent({ providerName: 'TuGPT', ok: true, mediaJobId: VIDEO_ID });
    expect(line).toBe(`TuGPT responded (video job ${VIDEO_ID})`);
    expect(parseStoredToolResult(line, 'complete').videoJobId).toBe(VIDEO_ID);
  });

  it('lines without a media job are byte-identical to the pre-contract writers', () => {
    expect(storedToolContent({ providerName: 'Acme Docs', ok: true })).toBe('Acme Docs responded');
    expect(storedToolContent({ providerName: 'Acme Docs', ok: true, approved: true })).toBe('Acme Docs responded (approved call)');
    expect(storedToolContent({ providerName: null, ok: false, code: 'ERROR' })).toBe('Integration failed: ERROR');
    expect(storedToolContent({ ok: false })).toBe('Integration failed: ERROR');
  });
});
