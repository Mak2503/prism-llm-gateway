import type { PreparedGeneration } from './generation.js';
import type { GenerationAdapter } from './openrouter.js';

export const moderationModel = 'meta-llama/llama-guard-4-12b';
export type ModerationPolicy = 'standard' | 'strict';
export type Moderator = (messages: PreparedGeneration['messages'], timeout: number) => Promise<'allow' | 'block' | 'unavailable'>;
export type ModerationError = 'policy_blocked' | 'moderation_unavailable';

const credentials = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bsk-or-v1-[a-f\d]{40,}\b|\bprism_[a-f\d-]{36}\.[A-Za-z\d_-]{43}\b/i;
const personalData = /\b[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+\b|\b\d{3}-\d{2}-\d{4}\b/;

export function containsSensitiveData(policy: ModerationPolicy, text: string) {
  return credentials.test(text) || (policy === 'strict' && personalData.test(text));
}

export function modelModerator(generate: GenerationAdapter): Moderator {
  return async (messages, timeout) => {
    const result = await generate({ model: moderationModel, messages, max_output_tokens: 24, temperature: 0 }, timeout);
    if (!('content' in result)) return 'unavailable';
    const verdict = result.content.trim();
    if (/^unsafe(?:\s+S\d+(?:\s*,\s*S\d+)*)?$/i.test(verdict)) return 'block';
    return result.finish_reason === 'stop' && verdict.toLowerCase() === 'safe' ? 'allow' : 'unavailable';
  };
}

export async function checkModeration(
  moderate: Moderator, policy: ModerationPolicy, input: PreparedGeneration, deadline: Date, output?: string,
): Promise<ModerationError | undefined> {
  const inputText = input.messages.map(({ content }) => content).join('\n');
  const text = output ?? inputText;
  if (containsSensitiveData(policy, text)) return 'policy_blocked';
  const timeout = Math.min(4_000, deadline.getTime() - Date.now());
  if (timeout <= 0) return 'moderation_unavailable';

  const messages: PreparedGeneration['messages'] = output === undefined
    ? [{ role: 'user', content: JSON.stringify(input.messages) }]
    : [{ role: 'user', content: tail(inputText, 4_096) }, { role: 'assistant', content: output }];
  try {
    const decision = await moderate(messages, timeout);
    if (Date.now() >= deadline.getTime()) return 'moderation_unavailable';
    if (decision === 'allow') return;
    return decision === 'block' ? 'policy_blocked' : 'moderation_unavailable';
  } catch {
    return 'moderation_unavailable';
  }
}

export function tail(text: string, length: number) {
  const ending = text.slice(-length);
  return ending.replace(/^[\uDC00-\uDFFF]/, '');
}
