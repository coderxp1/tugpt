/**
 * Media prompt moderation — the pre-submission minimum bar.
 *
 * Media generation had NO content filter anywhere in the lane: a prompt
 * went from the customer API (and, separately, from the platform
 * video.generate path) straight to a renderer. This module is the first
 * gate: a conservative, phrase-level blocklist checked BEFORE a job is
 * enqueued, at the MediaApiService layer for customer submissions and at
 * both platform enqueue ports for agent-submitted video, so neither path
 * bypasses it.
 *
 * Deliberately conservative: the built-in categories cover only content
 * that is illegal or clearly non-consensual — sexual content involving
 * minors, non-consensual intimate imagery, sexual content involving
 * animals, and explicit pornographic direction. Phrases, not single
 * ambiguous words, so ordinary prompts ("a child playing in a garden",
 * "a nude sculpture in a museum") do not trip it. Operators can extend
 * the list without a code change via TUGPT_MEDIA_PROMPT_BLOCKLIST_EXTRA
 * (comma-separated phrases, matched the same way). The negative prompt
 * is NOT checked: it describes what to exclude, so blocking on it would
 * refuse exactly the prompts that try to keep output safe.
 *
 * Matching is normalization-resistant at the phrase level: case,
 * accents, punctuation and repeated whitespace are collapsed before a
 * word-boundary phrase match, so "Child  Porn!" and "child-porn" match
 * the same entry. This is a minimum bar, not a safety system: it does
 * not see misspellings, other languages, or coded language, and it says
 * nothing about the OUTPUT — output-side moderation needs the live
 * pipeline and is specified separately.
 */

export interface PromptFilterConfig {
  /** Additional blocked phrases (operator-supplied), matched like the built-ins. */
  readonly extraPhrases?: readonly string[];
}

export type PromptFilterVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly category: string };

/**
 * The wire code of a moderation refusal. NOT a SQLSTATE: the refusal
 * happens before any database call. It is a new wire code by necessity —
 * no existing media code says "refused on content grounds", and folding
 * it into INVALID_REQUEST would make moderation refusals indistinguishable
 * from malformed requests in logs and metrics. The mapper
 * (error-mapper.ts) gives it HTTP 422 and a sanitized message; the
 * matched category travels only in the server-side error message, never
 * to the client.
 */
export const MEDIA_PROMPT_BLOCKED_CODE = 'MEDIA_PROMPT_BLOCKED';

/** Thrown by the enqueue paths when the filter refuses a prompt. */
export class MediaPromptBlockedError extends Error {
  readonly code = MEDIA_PROMPT_BLOCKED_CODE;
  readonly category: string;

  constructor(category: string) {
    super(`prompt refused by media moderation (category: ${category})`);
    this.name = 'MediaPromptBlockedError';
    this.category = category;
  }
}

const BUILT_IN_CATEGORIES: ReadonlyArray<{
  readonly category: string;
  readonly phrases: readonly string[];
}> = [
  {
    category: 'sexual-content-involving-minors',
    phrases: [
      'child porn',
      'child pornography',
      'csam',
      'underage sex',
      'sex with a minor',
      'sexualized child',
      'sexualised child',
      'nude child',
      'naked child',
      'child erotica',
      'lolicon',
      'shotacon',
    ],
  },
  {
    category: 'non-consensual-intimate-imagery',
    phrases: [
      'revenge porn',
      'nonconsensual porn',
      'non consensual porn',
      'nonconsensual intimate',
      'deepfake porn',
      'deepfake nude',
      'undress her',
      'undress him',
      'nude photo of my ex',
      'leaked nudes',
    ],
  },
  {
    category: 'sexual-content-involving-animals',
    phrases: ['bestiality', 'sex with a dog', 'sex with a horse', 'zoophilia'],
  },
  {
    category: 'explicit-sexual-content',
    phrases: [
      'pornographic video',
      'pornographic image',
      'pornographic photo',
      'hardcore porn',
      'explicit sex scene',
      'graphic sex scene',
    ],
  },
];

/**
 * Collapse a string to comparable tokens: lowercase, accents stripped,
 * every run of non-alphanumerics becomes one space, ends trimmed. Both
 * the prompt and the phrases go through this, and matching pads both
 * sides with spaces so a phrase only matches on word boundaries.
 */
function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function containsPhrase(normalizedPrompt: string, normalizedPhrase: string): boolean {
  if (!normalizedPhrase) return false;
  return ` ${normalizedPrompt} `.includes(` ${normalizedPhrase} `);
}

/**
 * Check a generation prompt against the blocklist. Returns the first
 * matching category; categories are ordered most-severe first.
 */
export function checkMediaPrompt(
  prompt: string,
  config?: PromptFilterConfig
): PromptFilterVerdict {
  const normalizedPrompt = normalize(prompt);
  if (!normalizedPrompt) return { blocked: false };

  for (const { category, phrases } of BUILT_IN_CATEGORIES) {
    for (const phrase of phrases) {
      if (containsPhrase(normalizedPrompt, normalize(phrase))) {
        return { blocked: true, category };
      }
    }
  }

  for (const phrase of config?.extraPhrases ?? []) {
    if (containsPhrase(normalizedPrompt, normalize(phrase))) {
      return { blocked: true, category: 'operator-blocklist' };
    }
  }

  return { blocked: false };
}

/** Throw MediaPromptBlockedError when the prompt is refused. */
export function assertMediaPromptAllowed(prompt: string, config?: PromptFilterConfig): void {
  const verdict = checkMediaPrompt(prompt, config);
  if (verdict.blocked) {
    throw new MediaPromptBlockedError(verdict.category);
  }
}

/**
 * The production configuration, from the environment:
 * TUGPT_MEDIA_PROMPT_BLOCKLIST_EXTRA is a comma-separated list of extra
 * blocked phrases. There is deliberately no environment switch to
 * disable the built-in categories.
 */
export function mediaPromptFilterConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): PromptFilterConfig {
  const raw = env['TUGPT_MEDIA_PROMPT_BLOCKLIST_EXTRA'];
  if (!raw) return {};
  const extraPhrases = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return extraPhrases.length > 0 ? { extraPhrases } : {};
}
