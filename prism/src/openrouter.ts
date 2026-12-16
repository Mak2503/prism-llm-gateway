import { readFileSync } from 'node:fs';
import type { PreparedGeneration } from './generation.js';

type Completion = {
  id?: unknown;
  error?: unknown;
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown; error?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
};

type Usage = { input_tokens: number; output_tokens: number; estimated: false };
type CompletionResult = (
  | { content: string; finish_reason: 'stop' | 'length'; usage?: Usage }
  | { error_code: string; usage?: Usage; possiblyBillable: boolean; retryAfterMs?: number }
) & { providerRequestId?: string };

export type GenerationAdapter = (input: PreparedGeneration, timeoutMs: number) => Promise<CompletionResult>;
export type EmbeddingAdapter = (text: string) => Promise<number[] | undefined>;
export type UsageLookup = (id: string) => Promise<
  { status: 'confirmed'; inputTokens: number; outputTokens: number }
  | { status: 'retry'; retryAfterMs?: number }
  | { status: 'unavailable' }
>;
export const embeddingModel = 'openai/text-embedding-3-small';
export const embeddingDimensions = 256;

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
}

function retryAfterMs(value: string | null) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}

export function openRouterAdapter(apiKey: string, request = fetch): GenerationAdapter {
  return async (input, timeoutMs) => {
    try {
      const response = await request('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: input.model,
          messages: input.messages,
          max_tokens: input.max_output_tokens,
          temperature: input.temperature,
          provider: { allow_fallbacks: false, require_parameters: true },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) {
          return {
            error_code: 'provider_rate_limited',
            possiblyBillable: false,
            retryAfterMs: retryAfterMs(response.headers.get('Retry-After')),
          };
        }
        const ambiguous = response.status >= 500 || response.status === 408;
        return {
          error_code: ambiguous ? 'provider_outcome_unknown' : 'provider_rejected',
          possiblyBillable: ambiguous,
        };
      }

      const completion: Completion | null = await response.json();
      const id = completion?.id;
      const providerRequestId = typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : undefined;
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = completion?.usage ?? {};
      const usage: Usage | undefined = tokenCount(inputTokens) && tokenCount(outputTokens)
        ? { input_tokens: inputTokens, output_tokens: outputTokens, estimated: false }
        : undefined;
      const choice = completion?.choices?.[0];
      const content = choice?.message?.content;
      const reason = choice?.finish_reason;
      if (reason === 'content_filter') return { error_code: 'policy_blocked', usage, possiblyBillable: true, providerRequestId };
      if (completion?.error || choice?.error || typeof content !== 'string' || (reason !== 'stop' && reason !== 'length')) {
        return { error_code: 'provider_error', usage, possiblyBillable: true, providerRequestId };
      }
      return { content, finish_reason: reason, usage, providerRequestId };
    } catch {
      return { error_code: 'provider_outcome_unknown', possiblyBillable: true };
    }
  };
}

export function openRouterEmbedder(apiKey: string, request = fetch): EmbeddingAdapter {
  return async (text) => {
    try {
      const response = await request('https://openrouter.ai/api/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: embeddingModel, dimensions: embeddingDimensions, input: text }),
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const payload = await response.json();
      const vector: unknown = payload?.data?.[0]?.embedding;
      if (Array.isArray(vector) && vector.length === embeddingDimensions && vector.every(Number.isFinite) && vector.some(Boolean)) {
        return vector;
      }
    } catch {
      return;
    }
  };
}

export function openRouterUsageLookup(apiKey: string, request = fetch): UsageLookup {
  return async (id) => {
    const url = new URL('https://openrouter.ai/api/v1/generation');
    url.searchParams.set('id', id);
    try {
      const response = await request(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if ([404, 408, 429].includes(response.status) || response.status >= 500) {
          return { status: 'retry', retryAfterMs: retryAfterMs(response.headers.get('Retry-After')) };
        }
        return { status: 'unavailable' };
      }
      const payload = await response.json();
      const { id: generationId, native_tokens_prompt: inputTokens, native_tokens_completion: outputTokens } = payload?.data ?? {};
      if (generationId !== id) return { status: 'unavailable' };
      if (!tokenCount(inputTokens) || !tokenCount(outputTokens)) return { status: 'retry' };
      return { status: 'confirmed', inputTokens, outputTokens };
    } catch {
      return { status: 'retry' };
    }
  };
}

export function configuredOpenRouter() {
  const path = process.env.OPENROUTER_API_KEY_FILE;
  if (!path) return;
  const key = readFileSync(path, 'utf8').trim();
  if (!key || /\s/.test(key)) throw new Error('OPENROUTER_API_KEY_FILE must contain one API key.');
  return { generate: openRouterAdapter(key), embed: openRouterEmbedder(key), lookupUsage: openRouterUsageLookup(key) };
}
