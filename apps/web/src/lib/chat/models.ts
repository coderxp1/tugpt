/**
 * The chat capability catalogue, resolved from server configuration only.
 *
 * A capability appears only when its endpoint is actually configured, so the
 * picker never offers something that will fail on send.
 *
 * CONF-1 (provider confidentiality). Two kinds of identifier exist:
 *   - capabilityId: opaque, provider-neutral, the ONLY id a customer ever sees
 *     (API JSON, RSC payloads, page data). e.g. "assistant".
 *   - key (storage/routing key): server-internal. It is what chat_threads.model_key
 *     and custom_agents.model_key hold (unchanged, so a rollback to an older build
 *     still routes existing rows). Never returned to a browser.
 * Endpoints, keys, upstream model names, provider names and infrastructure words
 * never leave the server. Map every stored value through publicCapabilityId() at
 * the response boundary; accept both ids on input (resolveCapability/findModel).
 */
import { LANGDOCK_ALLOWED_MODELS } from '@tugpt/ai-providers';

export type ChatModelProvider = 'private-gpu' | 'langdock';

/**
 * Customer experience tier (ROUTE-1 vocabulary): 'standard' | 'advanced' |
 * 'fast'. Provider-neutral words, approved for customer display; they carry
 * no provider or upstream-model information, so emitting them does not touch
 * CONF-1. A tier exists only when an operator declares it (see modelTiers);
 * the server never derives one from a provider or upstream model identity.
 */
export type ModelExperience = 'standard' | 'advanced' | 'fast';

export const MODEL_EXPERIENCES: readonly ModelExperience[] = ['standard', 'advanced', 'fast'];

export interface ChatModel {
  /** Server-internal storage/routing key. Never sent to a browser. */
  readonly key: string;
  /** Opaque customer-facing id. */
  readonly capabilityId: string;
  readonly label: string;
  readonly description: string;
  readonly provider: ChatModelProvider;
  readonly upstreamModel: string;
  /**
   * True only when an operator listed this model key in
   * TUGPT_CHAT_VERIFIED_TOOL_MODELS after it passed the staging tool-calling
   * probe (docs: model-tool-calling.md, `recommendedVerifiedModels`).
   * Default: no model is verified, so no integration tools are exposed.
   */
  readonly toolCalling: boolean;
  /**
   * True only when an operator listed this model key in
   * TUGPT_CHAT_VISION_MODELS, declaring the model vision-capable. This is
   * the same operator-declaration discipline as `toolCalling`, applied to
   * image input: a model that does not declare vision support is never
   * sent an image (see lib/chat/vision-attachments.ts). Default: no model
   * declares vision, so image attachments are never offered to any model.
   * The declaration is configuration, not a capability claim this code
   * makes about any model; live verification awaits staging.
   */
  readonly vision: boolean;
  /** Prompts stay on TuGPT-operated infrastructure. */
  readonly private: boolean;
  /** Operator-declared customer tier (ROUTE-1); absent when none was declared. */
  readonly experience?: ModelExperience;
}

export interface ModelEndpoint {
  readonly baseUrl: string;
  readonly apiKey: string | null;
}

/**
 * Browser shape. `key` carries the capabilityId (not the storage key) so existing
 * clients that read `key` keep working; `capabilityId` is the field to migrate to.
 */
export interface PublicChatModel {
  readonly key: string;
  readonly capabilityId: string;
  readonly label: string;
  readonly description: string;
  readonly private: boolean;
  readonly toolCalling: boolean;
  /** Operator-declared image-input support (TUGPT_CHAT_VISION_MODELS); a boolean only, no provider detail (CONF-1). */
  readonly vision: boolean;
  readonly available: boolean;
  /** Customer tier, present only when an operator declared one for this capability (ROUTE-1). */
  readonly experience?: ModelExperience;
}

type Env = Readonly<Record<string, string | undefined>>;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Storage key of the private route (legacy value kept in existing rows; server-only). */
export const PRIVATE_MODEL_KEY = 'tugpt-scout';
/** Customer-facing id of the private route. */
export const ASSISTANT_CAPABILITY_ID = 'assistant';
export const ASSISTANT_LABEL = 'TuGPT Assistant';
const HOSTED_PREFIX = 'langdock:';

/** FNV-1a 32-bit, hex. Stable opaque suffix; not a security boundary (the mapping is server-side). */
function opaque(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

/** http is accepted only on loopback (the private tunnel); anything else must be https. */
export function parseEndpointUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  const okProtocol = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!okProtocol) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** Comma-separated model keys (storage keys or capability ids) that passed tool-calling verification. Empty by default. */
export function verifiedToolModels(env: Env = process.env): ReadonlySet<string> {
  return new Set((env.TUGPT_CHAT_VERIFIED_TOOL_MODELS ?? '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean));
}

/**
 * Comma-separated model keys (storage keys or capability ids) an operator
 * declares vision-capable (TUGPT_CHAT_VISION_MODELS). Empty by default:
 * no model is declared, so no model is ever sent an image. Same parsing
 * and fail-closed posture as verifiedToolModels.
 */
export function visionModels(env: Env = process.env): ReadonlySet<string> {
  return new Set((env.TUGPT_CHAT_VISION_MODELS ?? '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean));
}

/**
 * Operator-declared customer tiers (ROUTE-1): TUGPT_CHAT_MODEL_TIERS is a
 * comma-separated list of `<storage key or capability id>=<tier>` entries,
 * e.g. "assistant=standard,hosted-1a2b3c4d=fast". Entries naming an unknown
 * tier or lacking '=' are ignored. Empty by default: no tier is emitted for
 * any model until an operator declares one, so the picker keeps its current
 * behaviour (a single route is offered as "TuGPT Assistant"; multiple
 * tier-less routes are not offered) until tiers are deliberately assigned.
 */
export function modelTiers(env: Env = process.env): ReadonlyMap<string, ModelExperience> {
  const tiers = new Map<string, ModelExperience>();
  for (const entry of (env.TUGPT_CHAT_MODEL_TIERS ?? '').split(',')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const id = entry.slice(0, eq).trim().toLowerCase();
    const tier = entry.slice(eq + 1).trim().toLowerCase();
    if (id && (MODEL_EXPERIENCES as readonly string[]).includes(tier)) tiers.set(id, tier as ModelExperience);
  }
  return tiers;
}

/**
 * Diagnosis of the verified-tool-models gate against the configured
 * catalogue (BACKEND-RUNTIME-REVIEW R2). The gate's failure mode used to
 * be silent absence — a typo in TUGPT_CHAT_VERIFIED_TOOL_MODELS produced
 * no error anywhere, only missing tools — so the unmatched case is a
 * first-class, loggable state:
 *  - 'unconfigured': the env var is empty (the fail-closed default).
 *  - 'unmatched': some/all entries match NO configured model key or
 *    capability id — almost certainly a typo or a stale entry; the
 *    listed models will never expose tools.
 *  - 'matched': every entry names a configured model.
 */
export type ToolGateStatus =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'unmatched'; readonly entries: readonly string[] }
  | { readonly kind: 'matched' };

export function toolGateStatus(env: Env, models: readonly ChatModel[]): ToolGateStatus {
  const verified = verifiedToolModels(env);
  if (verified.size === 0) return { kind: 'unconfigured' };
  const known = new Set(models.flatMap((m) => [m.key.toLowerCase(), m.capabilityId.toLowerCase()]));
  const unmatched = [...verified].filter((entry) => !known.has(entry));
  return unmatched.length > 0 ? { kind: 'unmatched', entries: unmatched } : { kind: 'matched' };
}

let toolGateWarned = false;

/** Test seam: re-arm the once-per-process gate warning. */
export function resetToolGateWarning(): void {
  toolGateWarned = false;
}

/**
 * The vision gate has the same silent-absence failure mode as the tool
 * gate — a typo in TUGPT_CHAT_VISION_MODELS would leave image attachments
 * silently unoffered — so it gets the same first-class diagnosis:
 * 'unconfigured' (the fail-closed default), 'unmatched' (entries naming
 * no configured model), 'matched'.
 */
export type VisionGateStatus =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'unmatched'; readonly entries: readonly string[] }
  | { readonly kind: 'matched' };

export function visionGateStatus(env: Env, models: readonly ChatModel[]): VisionGateStatus {
  const declared = visionModels(env);
  if (declared.size === 0) return { kind: 'unconfigured' };
  const known = new Set(models.flatMap((m) => [m.key.toLowerCase(), m.capabilityId.toLowerCase()]));
  const unmatched = [...declared].filter((entry) => !known.has(entry));
  return unmatched.length > 0 ? { kind: 'unmatched', entries: unmatched } : { kind: 'matched' };
}

let visionGateWarned = false;

/** Test seam: re-arm the once-per-process vision gate warning. */
export function resetVisionGateWarning(): void {
  visionGateWarned = false;
}

/** Server log only, once per process — same reasoning as warnOnUnmatchedToolGate. */
function warnOnUnmatchedVisionGate(env: Env, models: readonly ChatModel[]): void {
  if (visionGateWarned) return;
  const status = visionGateStatus(env, models);
  if (status.kind !== 'unmatched') return;
  visionGateWarned = true;
  console.warn(
    `[chat] TUGPT_CHAT_VISION_MODELS lists ${status.entries.map((e) => `'${e}'`).join(', ')} ` +
      'but no configured model has that key or capability id; those entries declare vision for nothing ' +
      'and image attachments stay unoffered. Check for typos.',
  );
}

/**
 * Emit the unmatched-gate warning once per process (server log only —
 * entries are operator-supplied configuration, never customer data, and
 * nothing here reaches a browser, so CONF-1 is unaffected). Called from
 * configuredModels(), which every chat request resolves through.
 */
function warnOnUnmatchedToolGate(env: Env, models: readonly ChatModel[]): void {
  if (toolGateWarned) return;
  const status = toolGateStatus(env, models);
  if (status.kind !== 'unmatched') return;
  toolGateWarned = true;
  console.warn(
    `[chat] TUGPT_CHAT_VERIFIED_TOOL_MODELS lists ${status.entries.map((e) => `'${e}'`).join(', ')} ` +
      'but no configured model has that key or capability id; those entries enable tool calling for nothing ' +
      'and integration tools stay hidden. Check for typos (see docs/connect/model-tool-calling.md).',
  );
}

export function configuredModels(env: Env = process.env): ChatModel[] {
  const models: ChatModel[] = [];
  const verified = verifiedToolModels(env);
  const visionDeclared = visionModels(env);
  const tiers = modelTiers(env);
  const tierFor = (key: string, capabilityId: string): ModelExperience | undefined =>
    tiers.get(key.toLowerCase()) ?? tiers.get(capabilityId.toLowerCase());
  if (parseEndpointUrl(env.TUGPT_PRIVATE_LLM_URL)) {
    const experience = tierFor(PRIVATE_MODEL_KEY, ASSISTANT_CAPABILITY_ID);
    models.push({
      key: PRIVATE_MODEL_KEY,
      capabilityId: ASSISTANT_CAPABILITY_ID,
      label: ASSISTANT_LABEL,
      description: 'Private assistant hosted by TuGPT in the EU. Your prompts stay on TuGPT-operated systems.',
      provider: 'private-gpu',
      upstreamModel: env.TUGPT_PRIVATE_LLM_MODEL || `${PRIVATE_MODEL_KEY}:latest`,
      toolCalling: verified.has(PRIVATE_MODEL_KEY) || verified.has(ASSISTANT_CAPABILITY_ID),
      vision: visionDeclared.has(PRIVATE_MODEL_KEY) || visionDeclared.has(ASSISTANT_CAPABILITY_ID),
      private: true,
      ...(experience ? { experience } : {}),
    });
  }
  if (env.LANGDOCK_API_KEY) {
    LANGDOCK_ALLOWED_MODELS.forEach((m, i) => {
      const key = `${HOSTED_PREFIX}${m}`.toLowerCase();
      const capabilityId = hostedCapabilityId(key);
      const experience = tierFor(key, capabilityId);
      models.push({
        key,
        capabilityId,
        // Neutral interim label; the customer tier, when an operator declares
        // one (TUGPT_CHAT_MODEL_TIERS), is carried separately in `experience`.
        label: `${ASSISTANT_LABEL} (hosted option ${i + 1})`,
        description: 'Hosted assistant in the EU.',
        provider: 'langdock',
        upstreamModel: m,
        toolCalling: verified.has(key) || verified.has(capabilityId),
        vision: visionDeclared.has(key) || visionDeclared.has(capabilityId),
        private: false,
        ...(experience ? { experience } : {}),
      });
    });
  }
  warnOnUnmatchedToolGate(env, models);
  warnOnUnmatchedVisionGate(env, models);
  return models;
}

function hostedCapabilityId(storageKey: string): string {
  return `hosted-${opaque(storageKey.toLowerCase())}`;
}

/**
 * The customer-facing id for any stored or requested value. Never returns the
 * input unless it already is a capability id. Unknown values (a route that was
 * removed) become an opaque `retired-*` id, which resolves to nothing.
 */
export function publicCapabilityId(stored: string | null | undefined): string | null {
  if (stored === null || stored === undefined || stored === '') return null;
  const v = String(stored);
  if (v === ASSISTANT_CAPABILITY_ID || v === PRIVATE_MODEL_KEY) return ASSISTANT_CAPABILITY_ID;
  if (/^(hosted|retired)-[0-9a-f]{8}$/.test(v)) return v;
  if (v.toLowerCase().startsWith(HOSTED_PREFIX)) return hostedCapabilityId(v);
  return `retired-${opaque(v)}`;
}

export function publicModels(models: readonly ChatModel[]): PublicChatModel[] {
  return models.map((m) => ({
    key: m.capabilityId, capabilityId: m.capabilityId, label: m.label, description: m.description,
    private: m.private, toolCalling: m.toolCalling, vision: m.vision, available: true,
    // ROUTE-1: the operator-declared tier only. Provider names, upstream
    // model names and routing keys stay server-side (CONF-1) either way.
    ...(m.experience ? { experience: m.experience } : {}),
  }));
}

export function endpointFor(model: ChatModel, env: Env = process.env): ModelEndpoint | null {
  if (model.provider === 'private-gpu') {
    const baseUrl = parseEndpointUrl(env.TUGPT_PRIVATE_LLM_URL);
    return baseUrl ? { baseUrl, apiKey: env.TUGPT_PRIVATE_LLM_KEY || null } : null;
  }
  const key = env.LANGDOCK_API_KEY;
  if (!key) return null;
  const baseUrl = parseEndpointUrl(env.LANGDOCK_OPENAI_URL || 'https://api.langdock.com/openai/eu/v1');
  return baseUrl ? { baseUrl, apiKey: key } : null;
}

/** Request fields that may carry the chosen capability (CONF-1). `modelKey` is the deprecated alias. */
export const CAPABILITY_FIELDS = ['capabilityId', 'modelKey'] as const;

/**
 * The capability a request asks for: `capabilityId`, else the `modelKey` alias.
 * Both present with different values is ambiguous and yields '' (resolves to no model -> 400).
 */
export function requestedCapability(body: Readonly<Record<string, unknown>>): unknown {
  const { capabilityId: c, modelKey: k } = body;
  if (c !== undefined && k !== undefined && c !== k) return '';
  return c !== undefined ? c : k;
}

/**
 * Resolves a capability id (current clients) or a legacy storage key (old
 * clients, stored rows; accepted during the transition) to a configured route.
 */
export function findModel(models: readonly ChatModel[], key: unknown): ChatModel | null {
  if (typeof key !== 'string' || key === '') return null;
  return models.find((m) => m.capabilityId === key) ?? models.find((m) => m.key === key) ?? null;
}
