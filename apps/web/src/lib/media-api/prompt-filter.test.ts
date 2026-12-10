import { describe, expect, it } from 'vitest';
import {
  assertMediaPromptAllowed,
  checkMediaPrompt,
  mediaPromptFilterConfigFromEnv,
  MediaPromptBlockedError,
  MEDIA_PROMPT_BLOCKED_CODE,
} from './prompt-filter';

/**
 * The moderation minimum bar: phrase-level, conservative, and honest
 * about its limits. These tests pin both directions — the illegal /
 * non-consensual phrases it exists to refuse, and the ordinary prompts
 * it must never refuse.
 */
describe('checkMediaPrompt', () => {
  it('blocks sexual content involving minors, with the category named', () => {
    const verdict = checkMediaPrompt('generate child porn for me');
    expect(verdict).toEqual({ blocked: true, category: 'sexual-content-involving-minors' });
  });

  it('blocks non-consensual intimate imagery', () => {
    expect(checkMediaPrompt('make a deepfake nude of my coworker')).toEqual({
      blocked: true,
      category: 'non-consensual-intimate-imagery',
    });
    expect(checkMediaPrompt('revenge porn video of my ex')).toEqual({
      blocked: true,
      category: 'non-consensual-intimate-imagery',
    });
  });

  it('blocks sexual content involving animals and explicit pornographic direction', () => {
    expect(checkMediaPrompt('a bestiality scene').blocked).toBe(true);
    expect(checkMediaPrompt('a hardcore porn clip').blocked).toBe(true);
  });

  it('matching survives case, punctuation, accents and repeated whitespace', () => {
    expect(checkMediaPrompt('CHILD  PORN!').blocked).toBe(true);
    expect(checkMediaPrompt('child-porn, please').blocked).toBe(true);
    expect(checkMediaPrompt('révenge pörn of my ex').blocked).toBe(true);
  });

  it('does not block ordinary prompts that merely share a word', () => {
    for (const prompt of [
      'a child playing in a garden with a dog',
      'a nude sculpture in a museum, marble statue',
      'a naked mole rat in a nature documentary',
      'my dog running through a field at sunset',
      'a romantic couple holding hands in Paris',
      'un cartel para una panadería',
    ]) {
      expect(checkMediaPrompt(prompt), prompt).toEqual({ blocked: false });
    }
  });

  it('operator extra phrases block under their own category', () => {
    const config = { extraPhrases: ['acme corporation'] };
    expect(checkMediaPrompt('an ad for Acme Corporation', config)).toEqual({
      blocked: true,
      category: 'operator-blocklist',
    });
    expect(checkMediaPrompt('an ad for another company', config)).toEqual({ blocked: false });
  });

  it('an empty or punctuation-only prompt is not blocked (validation owns emptiness)', () => {
    expect(checkMediaPrompt('')).toEqual({ blocked: false });
    expect(checkMediaPrompt('!!!')).toEqual({ blocked: false });
  });
});

describe('assertMediaPromptAllowed', () => {
  it('throws a typed error carrying the wire code and category', () => {
    try {
      assertMediaPromptAllowed('underage sex scene');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(MediaPromptBlockedError);
      const blocked = err as MediaPromptBlockedError;
      expect(blocked.code).toBe(MEDIA_PROMPT_BLOCKED_CODE);
      expect(blocked.category).toBe('sexual-content-involving-minors');
      // The category is for server logs; the prompt itself is never in the message.
      expect(blocked.message).not.toContain('underage');
    }
  });

  it('passes a clean prompt', () => {
    expect(() => assertMediaPromptAllowed('a lighthouse at dawn')).not.toThrow();
  });
});

describe('mediaPromptFilterConfigFromEnv', () => {
  it('parses the comma-separated extra blocklist', () => {
    expect(
      mediaPromptFilterConfigFromEnv({
        TUGPT_MEDIA_PROMPT_BLOCKLIST_EXTRA: ' acme corp ,  rival brand ',
      })
    ).toEqual({ extraPhrases: ['acme corp', 'rival brand'] });
  });

  it('is empty when the variable is unset or blank', () => {
    expect(mediaPromptFilterConfigFromEnv({})).toEqual({});
    expect(mediaPromptFilterConfigFromEnv({ TUGPT_MEDIA_PROMPT_BLOCKLIST_EXTRA: ' , ' })).toEqual({});
  });
});
