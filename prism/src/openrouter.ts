import { readFileSync } from 'node:fs';
import { maxDeltaEvents, maxOutputBytes, validOutput } from './events.js';
import type { PreparedGeneration } from './generation.js';
import { modelModerator } from './moderation.js';

type Completion = {
  id?: unknown;
  error?: unknown;
  choices?: Array<{ message?: { content?: unknown }; delta?: { content?: unknown }; finish_reason?: unknown; error?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
};

type Usage = { input_tokens: number; output_tokens: number; estimated: false };
type CompletionResult = (
  | { content: string; finish_reason: 'stop' | 'length'; usage?: Usage }
  | { error_code: string; usage?: Usage; possiblyBillable: boolean; retryAfterMs?: number }
) & { providerRequestId?: string };

export type GenerationAdapter = (input: PreparedGeneration, timeoutMs: number) => Promise<CompletionResult>;
export type StreamAdapter = (
  input: PreparedGeneration, timeoutMs: number, signal: AbortSignal,
  emit: (text: string, providerRequestId?: string) => Promise<boolean>,
) => Promise<CompletionResult>;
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

function completionOptions(apiKey: string, input: PreparedGeneration, signal: AbortSignal, stream = false): RequestInit {
  return {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: input.model, messages: input.messages, max_tokens: input.max_output_tokens, temperature: input.temperature,
      provider: { allow_fallbacks: false, require_parameters: true },
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    }),
    redirect: 'error',
    signal,
  };
}

async function rejectedCompletion(response: Response): Promise<CompletionResult> {
  await response.body?.cancel().catch(() => {});
  if (response.status === 429) {
    return {
      error_code: 'provider_rate_limited', possiblyBillable: false,
      retryAfterMs: retryAfterMs(response.headers.get('Retry-After')),
    };
  }
  const ambiguous = response.status >= 500 || response.status === 408;
  return { error_code: ambiguous ? 'provider_outcome_unknown' : 'provider_rejected', possiblyBillable: ambiguous };
}

function requestId(id: unknown) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : undefined;
}

function completionUsage(usage: Completion['usage']): Usage | undefined {
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = usage ?? {};
  if (tokenCount(inputTokens) && tokenCount(outputTokens)) {
    return { input_tokens: inputTokens, output_tokens: outputTokens, estimated: false };
  }
}

export function openRouterAdapter(apiKey: string, request = fetch): GenerationAdapter {
  return async (input, timeoutMs) => {
    try {
      const response = await request('https://openrouter.ai/api/v1/chat/completions',
        completionOptions(apiKey, input, AbortSignal.timeout(timeoutMs)));
      if (!response.ok) return rejectedCompletion(response);

      const completion: Completion | null = await response.json();
      const providerRequestId = requestId(completion?.id);
      const usage = completionUsage(completion?.usage);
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

async function* providerFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) data += `${line.slice(5).replace(/^ /, '')}\n`;
        if (data.length > maxOutputBytes * 2) throw new Error('Upstream event is too large.');
        if (!line && data) {
          yield data.slice(0, -1);
          data = '';
        }
      }
      if (buffer.length > maxOutputBytes * 2) throw new Error('Upstream event is too large.');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function openRouterStreamAdapter(apiKey: string, request = fetch): StreamAdapter {
  return async (input, timeoutMs, canceled, emit) => {
    let content = '';
    let bytes = 0;
    let deltas = 0;
    let finish_reason: 'stop' | 'length' | undefined;
    let usage: Usage | undefined;
    let providerRequestId: string | undefined;
    try {
      const signal = AbortSignal.any([canceled, AbortSignal.timeout(timeoutMs)]);
      const response = await request('https://openrouter.ai/api/v1/chat/completions', completionOptions(apiKey, input, signal, true));
      if (!response.ok) return rejectedCompletion(response);
      if (response.body) {
        for await (const frame of providerFrames(response.body)) {
          if (frame === '[DONE]') {
            if (finish_reason) return { content, finish_reason, usage, providerRequestId };
            break;
          }
          const chunk: Completion | null = JSON.parse(frame);
          providerRequestId ??= requestId(chunk?.id);
          usage = completionUsage(chunk?.usage) ?? usage;
          const choice = chunk?.choices?.[0];
          const reason = choice?.finish_reason;
          if (reason === 'content_filter') return { error_code: 'policy_blocked', usage, providerRequestId, possiblyBillable: true };
          if (chunk?.error || choice?.error || (reason != null && reason !== 'stop' && reason !== 'length')) break;
          const text = choice?.delta?.content;
          if (typeof text === 'string' && text.length) {
            bytes += Buffer.byteLength(text);
            deltas++;
            if (deltas > maxDeltaEvents || bytes > maxOutputBytes || !validOutput(text)) {
              return { error_code: 'invalid_provider_output', usage, providerRequestId, possiblyBillable: true };
            }
            if (signal.aborted || !await emit(text, providerRequestId)) break;
            content += text;
          }
          if (reason === 'stop' || reason === 'length') finish_reason = reason;
        }
      }
    } catch {
      // Settlement keeps any deltas committed before the connection failed.
    }
    return {
      error_code: content || providerRequestId ? 'provider_stream_interrupted' : 'provider_outcome_unknown',
      usage, providerRequestId, possiblyBillable: true,
    };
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
  const generate = openRouterAdapter(key);
  return {
    generate, moderate: modelModerator(generate), stream: openRouterStreamAdapter(key),
    embed: openRouterEmbedder(key), lookupUsage: openRouterUsageLookup(key),
  };
}
