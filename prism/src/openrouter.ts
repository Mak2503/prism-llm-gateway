import { readFileSync } from 'node:fs';
import type { PreparedGeneration } from './generation.js';

type Completion = {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
};

type Usage = { input_tokens: number; output_tokens: number; estimated: false };
type CompletionResult =
  | { content: string; finish_reason: 'stop' | 'length'; usage?: Usage }
  | { error_code: string; usage?: Usage; possiblyBillable: boolean };

export type GenerationAdapter = (input: PreparedGeneration, timeoutMs: number) => Promise<CompletionResult>;

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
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
        const ambiguous = response.status >= 500 || response.status === 408;
        return {
          error_code: ambiguous ? 'provider_outcome_unknown' : 'provider_rejected',
          possiblyBillable: ambiguous,
        };
      }

      const completion: Completion | null = await response.json();
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = completion?.usage ?? {};
      const usage: Usage | undefined = tokenCount(inputTokens) && tokenCount(outputTokens)
        ? { input_tokens: inputTokens, output_tokens: outputTokens, estimated: false }
        : undefined;
      const choice = completion?.choices?.[0];
      const content = choice?.message?.content;
      const reason = choice?.finish_reason;
      if (reason === 'content_filter') return { error_code: 'policy_blocked', usage, possiblyBillable: true };
      if (typeof content !== 'string' || (reason !== 'stop' && reason !== 'length')) {
        return { error_code: 'provider_error', usage, possiblyBillable: true };
      }
      return { content, finish_reason: reason, usage };
    } catch {
      return { error_code: 'provider_outcome_unknown', possiblyBillable: true };
    }
  };
}

export function configuredOpenRouterAdapter() {
  const path = process.env.OPENROUTER_API_KEY_FILE;
  if (!path) return;
  const key = readFileSync(path, 'utf8').trim();
  if (!key || /\s/.test(key)) throw new Error('OPENROUTER_API_KEY_FILE must contain one API key.');
  return openRouterAdapter(key);
}
