import { metricsCollector } from '@tugpt/observability';
import { ProviderError, extractProviderDetail } from './errors';
import { assertAllowedLangdockModel, type LangdockConfig } from './langdock';
import {
  assertVisionModelDeclared,
  type VisionProvider,
  type VisionRequest,
  type VisionResult,
} from './vision';

/**
 * @file langdock-vision.ts
 * @description Langdock image understanding, implementing `VisionProvider`
 * (see `vision.ts` for why that is a separate contract from
 * `AIProviderAdapter`, and why the vision declaration defaults to empty).
 *
 * The call itself is the same OpenAI-compatible chat-completions endpoint
 * `LangdockAdapter` uses, with the user message carrying content parts —
 * one text part (the question) and one `image_url` part per image, the URL
 * being a data URI built from the bytes TuGPT already holds. No new
 * endpoint, no new credential, no second provider relationship.
 *
 * WHICH MODELS: the constructor takes the deployment's vision declaration
 * (`visionModels`) and validates every entry against
 * `LANGDOCK_ALLOWED_MODELS`, so a declaration naming a model outside the
 * cost allowlist fails at construction, before any request is billed —
 * the same fail-fast philosophy as `LangdockAdapter`'s own model check.
 * The declaration asserts nothing by itself about what a model can do; it
 * records what the OPERATOR has configured, and live verification of any
 * declared model awaits staging (see VISION-IMPLEMENTATION.md). With no
 * declaration, this adapter refuses every image, by design.
 */

export interface LangdockVisionConfig extends LangdockConfig {
  /**
   * Models the deployment declares vision-capable, in preference order.
   * Each must be on LANGDOCK_ALLOWED_MODELS. Defaults to none.
   */
  visionModels?: readonly string[];
}

export class LangdockVisionAdapter implements VisionProvider {
  readonly providerName = 'langdock';
  private readonly apiKey: string;
  private readonly endpointUrl: string;
  private readonly visionModels: readonly string[];

  /**
   * @throws ProviderError INVALID_CONFIGURATION if any declared vision model
   * is outside the Langdock cost allowlist.
   */
  constructor(config: LangdockVisionConfig) {
    this.apiKey = config.apiKey;
    this.endpointUrl = config.endpointUrl || 'https://api.langdock.com/openai/eu/v1';
    const declared = config.visionModels ?? [];
    for (const model of declared) {
      assertAllowedLangdockModel(model, this.providerName);
    }
    this.visionModels = [...declared];
  }

  declaredVisionModels(): readonly string[] {
    return this.visionModels;
  }

  supportsVision(model: string): boolean {
    return this.visionModels.includes(model);
  }

  async understandImage(request: VisionRequest): Promise<VisionResult> {
    const startTime = Date.now();
    const model = request.model ?? this.visionModels[0] ?? '';
    const signal = request.signal;

    // Both gates run before any request exists: the cost allowlist, then
    // the vision declaration. A model failing either is a configuration
    // error, and configuration errors are terminal — nothing is sent, so
    // nothing can be billed discovering them.
    assertAllowedLangdockModel(model, this.providerName);
    assertVisionModelDeclared(this, model);

    const content: Array<Record<string, unknown>> = [{ type: 'text', text: request.prompt }];
    for (const image of request.images) {
      content.push({
        type: 'image_url',
        image_url: {
          url: `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`,
        },
      });
    }

    const requestBody = {
      model,
      messages: [{ role: 'user', content }],
      max_tokens: request.maxTokens ?? 1024,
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
        // Same discipline as LangdockAdapter: only the provider's structured
        // error fields, sanitized — never the raw body.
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

      return {
        id: data.id || `langdock-${Date.now()}`,
        provider: this.providerName,
        model,
        text,
        usage: { promptTokens, completionTokens, totalTokens },
        latencyMs,
      };
    } catch (err) {
      const latencyMs = Date.now() - startTime;

      if (err instanceof ProviderError) {
        throw err;
      }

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
        throw new ProviderError(this.providerName, 'TIMEOUT');
      }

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
      throw new ProviderError(this.providerName, 'NETWORK_FAILURE');
    }
  }
}
