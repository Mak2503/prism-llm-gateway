export type Operation = {
  id: string;
  model: string;
  provider: string;
  status: string;
  accepted_at: string;
  terminal_at: string | null;
  attempt_count: number;
  routing_source: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated: boolean | null;
};

export type Detail = Operation & {
  error_code?: string | null;
  attempts: { attempt_no: number; model: string; provider: string; started_at: string; finished_at: string | null; outcome: string | null }[];
};

export type Overview = {
  profile: { name: string; tenant: string; observed_at: string; resets_at: string; active: number; dashboard_admin: boolean };
  today: { accepted_operations: number; settled_operations: number; input_tokens: number; output_tokens: number; reserved_tokens: number; estimated: boolean };
  activity: { day: string; requests: number; succeeded: number; input_tokens: number; output_tokens: number; estimated: boolean }[];
  limits: { requests: number; tokens: number; active: number };
  models: { model: string; provider: string; context_tokens: number; capabilities: string[] }[];
  operations: Operation[];
  has_more: boolean;
};

export type Config = { local_keys: boolean; supabase: { url: string; publishable_key: string } | null };
export type Filters = { days: string; model: string; status: string; page: number };

export class DashboardError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export async function dashboardRequest<T>(path: string, token?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/dashboard/api/${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new DashboardError(response.status, body?.error?.message ?? 'The dashboard service is temporarily unavailable.', body?.error?.code);
  }
  return response.json();
}

export const names: Record<string, string> = {
  'google/gemini-2.5-flash-lite': 'Gemini 2.5 Flash-Lite',
  'openai/gpt-4.1-mini': 'GPT-4.1 Mini',
  'prism-fixture': 'Prism Fixture',
};

export const statusNames: Record<string, string> = {
  accepted: 'Queued', running: 'Running', retry_wait: 'Retrying', succeeded: 'Succeeded',
  failed: 'Failed', canceled: 'Canceled', indeterminate: 'Indeterminate',
};

export const routeNames: Record<string, string> = {
  exact_cache: 'Exact cache match', semantic_cache: 'Semantic cache match', classifier: 'Prompt classifier',
  rules: 'Routing rules', model_limit_fallback: 'Quota fallback',
};

export const number = new Intl.NumberFormat('en', { maximumFractionDigits: 0 });
export const shortNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const chartDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const fullDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' });
export const modelName = (model: string) => names[model] ?? model;
export const providerName = (provider: string) => provider === 'openrouter' ? 'OpenRouter' : 'Local fixture';
export const duration = (milliseconds: number) => milliseconds >= 1000 ? `${(milliseconds / 1000).toFixed(2)} s` : `${milliseconds} ms`;

const previewModels = Object.keys(names).map((model) => ({
  model, provider: model === 'prism-fixture' ? 'fixture' : 'openrouter', context_tokens: 16_384, capabilities: ['text', 'streaming'],
}));
const previewIdStart = '183c7a64-11af-4bd0-9abf-';

export function preview(filters: Filters): Overview {
  const now = new Date();
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const catalog = Array.from({ length: 30 }, (_, index) => {
    const age = 29 - index;
    const total = [4, 3, 5, 4, 2, 3, 2][age % 7];
    return Array.from({ length: total }, (_, item): Operation => {
      const model = previewModels[(age + item * 2) % 3];
      const id = `${previewIdStart}${(age * 5 + item + 100).toString(16).padStart(12, '0')}`;
      const start = age === 0 ? Math.max(utc, now.getTime() - (total - item) * 1_800_000) : utc - age * 86_400_000 + (item + 9) * 3_600_000;
      const status = age === 0 && item === total - 1 ? 'running' : (age + item) % 11 === 2 ? 'failed' : 'succeeded';
      return {
        id, model: model.model, provider: model.provider, status, accepted_at: new Date(start).toISOString(),
        terminal_at: status === 'running' ? null : new Date(start + 530 + ((age + 2) * (item + 1) * 213) % 1280).toISOString(),
        attempt_count: model.provider === 'fixture' ? 0 : item === 2 ? 2 : 1,
        routing_source: model.provider === 'fixture' ? null : item % 2 ? 'semantic_cache' : 'classifier',
        input_tokens: status === 'running' ? null : 680 + ((age + 11) * (item + 3) * 125) % 2900,
        output_tokens: status === 'running' ? null : status === 'failed' ? 0 : 215 + item * 83,
        estimated: model.provider === 'fixture',
      };
    });
  });
  const recent = catalog.slice(-Number(filters.days)).flat();
  const filtered = recent.filter(({ model }) => !filters.model || model === filters.model);
  const rows = filtered.filter(({ status }) => !filters.status || status === filters.status).reverse();
  const daily = catalog.at(-1)!;
  const offset = (filters.page - 1) * 8;
  return {
    profile: { name: 'Preview user', tenant: 'Demo workspace', observed_at: now.toISOString(), resets_at: new Date(utc + 86_400_000).toISOString(), active: 1, dashboard_admin: false },
    today: {
      accepted_operations: daily.length, settled_operations: daily.length - 1, reserved_tokens: 760, estimated: true,
      input_tokens: daily.reduce((sum, item) => sum + (item.input_tokens ?? 0), 0),
      output_tokens: daily.reduce((sum, item) => sum + (item.output_tokens ?? 0), 0),
    },
    activity: catalog.slice(-Number(filters.days)).map((items, index) => {
      const day = new Date(utc - (Number(filters.days) - 1 - index) * 86_400_000).toISOString().slice(0, 10);
      const scoped = items.filter(({ model }) => !filters.model || model === filters.model);
      return {
        day, requests: scoped.length, succeeded: scoped.filter(({ status }) => status === 'succeeded').length,
        input_tokens: scoped.reduce((sum, item) => sum + (item.input_tokens ?? 0), 0),
        output_tokens: scoped.reduce((sum, item) => sum + (item.output_tokens ?? 0), 0),
        estimated: scoped.some(({ estimated }) => estimated),
      };
    }),
    models: previewModels,
    limits: { requests: 5, tokens: 50_000, active: 1 },
    operations: rows.slice(offset, offset + 8),
    has_more: rows.length > offset + 8,
  };
}
