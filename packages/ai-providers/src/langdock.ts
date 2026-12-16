import { metricsCollector } from '@tugpt/observability';
import type {
  AIProviderAdapter,
  ChatMessage,
  CompletionOptions,
  CompletionResponse,
  DispatchAttemptContext,
} from './adapter';
import { ProviderError, extractProviderDetail } from './errors';

/**
 * Models TuGPT is permitted to send to Langdock.
 *
 * Langdock's OpenAI-compatible endpoint exposes considerably more models than
 * these. The rest are excluded on cost grounds by owner decision (2026-08-19):
 * TuGPT replaced a provider that was cut for being too expensive, so the
 * allowlist is a hard cost control, not a suggestion. Anything outside this
 * list is refused before a request is made — see `assertAllowedLangdockModel`.
 *
 * Order is meaningful: it is the intended rotation order for the follow-up
 * model-level rotation work (cheapest first).
 */
export const LANGDOCK_ALLOWED_MODELS = ['gpt-5-mini', 'gpt-5.1', 'gpt-5.2', 'gpt-5'] as const;

export type LangdockModel = (typeof LANGDOCK_ALLOWED_MODELS)[number];

/**
 * Default model when `LANGDOCK_MODEL` is unset.
 *
 * Replaces the former `LANGDOCK_AUTO_MODEL = 'auto'`. Langdock's
 * OpenAI-compatible endpoint does NOT support an `auto` pseudo-model: sending
 * it returns HTTP 400 `invalid_request_error` with the list of real models.
 * Verified against the live API on 2026-08-19. Do not reintroduce 'auto' —
 * see ADR-006.
 */
export const LANGDOCK_DEFAULT_MODEL: LangdockModel = 'gpt-5-mini';

/** Type guard for the allowlist. */
export function isAllowedLangdockModel(model: string): model is LangdockModel {
  return (LANGDOCK_ALLOWED_MODELS as readonly string[]).includes(model);
}

/**
 * Throw a terminal configuration error unless `model` is on the allowlist.
 *
 * INVALID_CONFIGURATION is a terminal category, so a bad model never burns
 * retries: the job archives immediately with the reason recorded.
 *
 * @throws ProviderError INVALID_CONFIGURATION
 */
export function assertAllowedLangdockModel(model: string, provider = 'langdock'): asserts model is LangdockModel {
  if (!isAllowedLangdockModel(model)) {
    throw new ProviderError(
      provider,
      'INVALID_CONFIGURATION',
      undefined,
      `Model '${model}' is not on the TuGPT Langdock allowlist. Allowed: ${LANGDOCK_ALLOWED_MODELS.join(', ')}.`
    );
  }
}

export interface LangdockConfig {
  apiKey: string;
  endpointUrl?: string;
  /**
   * Model to send. Defaults to LANGDOCK_DEFAULT_MODEL ('gpt-5-mini').
   * Must be on LANGDOCK_ALLOWED_MODELS; anything else is rejected in the
   * constructor rather than at request time.
   */
  defaultModel?: string;
}

export class LangdockAdapter implements AIProviderAdapter {
  readonly providerName = 'langdock';
  private apiKey: string;
  private endpointUrl: string;
  private defaultModel: LangdockModel;

  /**
   * @throws ProviderError INVALID_CONFIGURATION if `defaultModel` is set to a
   * model outside the allowlist. Failing here means a misconfigured deployment
   * is caught at construction, before any request is billed.
   */
  constructor(config: LangdockConfig) {
    this.apiKey = config.apiKey;
    this.endpointUrl = config.endpointUrl || 'https://api.langdock.com/openai/eu/v1';

    const model = config.defaultModel || LANGDOCK_DEFAULT_MODEL;
    assertAllowedLangdockModel(model, 'langdock');
    this.defaultModel = model;
  }

  async generateCompletion(
    messages: readonly ChatMessage[],
    options: CompletionOptions = {}
  ): Promise<CompletionResponse> {
    const startTime = Date.now();
    const model = options.model || this.defaultModel;
    const signal = options.signal;

    // Re-check per call: a caller-supplied override must not be able to route
    // around the cost allowlist. Throws INVALID_CONFIGURATION (terminal).
    assertAllowedLangdockModel(model, this.providerName);

    const requestBody = {
      model,
      messages,
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 1024,
    };

    // G1 dispatch lifecycle (see DispatchAttemptLifecycle in adapter.ts).
    // The allowlist check above is local and pre-dispatch, so a refusal
    // there never claims an attempt. The claim is the last step before
    // the HTTP dispatch; if it is refused or fails, nothing is sent.
    const hook = options.onDispatchAttempt;
    let dispatchContext: DispatchAttemptContext | undefined;
    let hookClosed = false;
    if (hook) {
      dispatchContext = await hook.claim({
        provider: this.providerName,
        model,
        ...(options.executionAttemptId
          ? { parentExecutionAttemptId: options.executionAttemptId }
          : {}),
        ...(options.idempotencyKey ? { parentIdempotencyKey: options.idempotencyKey } : {}),
      });
      if (dispatchContext.claimed === false) {
        throw new ProviderError(
          this.providerName,
          'INVALID_CONFIGURATION',
          undefined,
          'Dispatch claim was not granted; the provider was not called.',
          'not_dispatched'
        );
      }
    }
    const closeWithError = async (err: ProviderError): Promise<void> => {
      if (!hook || !dispatchContext || hookClosed) return;
      hookClosed = true;
      try {
        if (err.dispatchPhase === 'rejected_before_execution') {
          await hook.rejected(dispatchContext, err);
        } else {
          // ambiguous_after_dispatch (and any post-claim phase that is not
          // a proven rejection) closes as uncertain: automation must stop.
          await hook.uncertain(dispatchContext, err);
        }
      } catch {
        // A lifecycle recording failure never masks the provider error.
      }
    };

    try {
      const response = await fetch(`${this.endpointUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        ...(signal ? { signal } : {}),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        // Capture what the provider actually objected to. Only its structured
        // error fields are extracted, then sanitized and truncated — never the
        // raw body. Reading the body must not mask the HTTP error itself, so
        // any failure here degrades to no detail rather than throwing.
        let detail: string | undefined;
        try {
          detail = extractProviderDetail(await response.text());
        } catch {
          detail = undefined;
        }

        metricsCollector.recordProviderCall({
          provider: this.providerName,
          model,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs,
          success: false,
          errorCode: `HTTP_${response.status}`,
        });
        throw ProviderError.fromHttpStatus(this.providerName, response.status, detail);
      }

      const data = (await response.json()) as {
        id: string;
        choices: Array<{ message: { content: string } }>;
        usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      };

      const text = data.choices[0]?.message?.content || '';
      const promptTokens = data.usage?.prompt_tokens || 0;
      const completionTokens = data.usage?.completion_tokens || 0;
      const totalTokens = data.usage?.total_tokens || promptTokens + completionTokens;

      metricsCollector.recordProviderCall({
        provider: this.providerName,
        model,
        promptTokens,
        completionTokens,
        totalTokens,
        latencyMs,
        success: true,
      });

      const result: CompletionResponse = {
        id: data.id || `langdock-${Date.now()}`,
        provider: this.providerName,
        model,
        text,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
        },
        latencyMs,
      };

      if (hook && dispatchContext) {
        // Mark closed BEFORE the callback: a failure inside `succeeded`
        // is the caller's durable-recording failure, not a provider
        // failure, and the catch below rethrows it as-is.
        hookClosed = true;
        await hook.succeeded(dispatchContext, result);
      }

      return result;
    } catch (err) {
      const latencyMs = Date.now() - startTime;

      // If it's already a ProviderError, close the claimed attempt with
      // its proven phase and re-throw as-is.
      if (err instanceof ProviderError) {
        await closeWithError(err);
        throw err;
      }

      // A failure from the `succeeded` lifecycle callback itself:
      // propagate as-is rather than reclassifying it as a provider
      // transport failure.
      if (hookClosed) {
        throw err;
      }

      // AbortError → TIMEOUT (ambiguous: the dispatch may have landed)
      if (err instanceof Error && err.name === 'AbortError') {
        metricsCollector.recordProviderCall({
          provider: this.providerName,
          model,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs,
          success: false,
          errorCode: 'TIMEOUT',
        });
        const timeoutError = new ProviderError(this.providerName, 'TIMEOUT');
        await closeWithError(timeoutError);
        throw timeoutError;
      }

      // Network failure (TypeError: fetch failed) — ambiguous for the
      // same reason: the request may have reached the provider.
      metricsCollector.recordProviderCall({
        provider: this.providerName,
        model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs,
        success: false,
        errorCode: 'NETWORK_FAILURE',
      });
      const networkError = new ProviderError(this.providerName, 'NETWORK_FAILURE');
      await closeWithError(networkError);
      throw networkError;
    }
  }
}
