import { Activity, Clock3, GitFork, Server, Workflow } from 'lucide-react';
import { duration, fullDate, number, providerName } from './data';

type Provider = {
  provider: string;
  configured: boolean;
  unit: string;
  last_sample_at: string | null;
  samples: number;
  succeeded: number;
  provider_failures: number;
  gateway_failures: number;
  moderation_failures: number;
  unknown_outcomes: number;
  canceled: number;
};

export type TenantHealth = {
  observed_at: string;
  window_hours: number;
  routing: {
    decisions: number; hits: number; misses: number; rejected: number; bypassed: number;
    unavailable: number; rules: number; model_fallbacks: number; timed_samples: number; p95_ms: number | null;
  };
  operations: {
    succeeded: number; failed: number; indeterminate: number; provider_failures: number;
    gateway_failures: number; moderation_failures: number; unknown_failures: number;
  };
  providers: Provider[];
  first_output: { samples: number; p95_ms: number | null };
  queue: { waiting: number; oldest_wait_ms: number | null };
  retries_scheduled: number;
  stream_reconnects: number;
};

function latency(value: number | null) {
  return value === null ? '—' : duration(value);
}

function ProviderCard({ provider, observedAt }: { provider: Provider; observedAt: string }) {
  const lastSample = provider.last_sample_at ? Date.parse(provider.last_sample_at) : null;
  const stale = lastSample !== null && Date.parse(observedAt) - lastSample >= 3_600_000;
  let status = 'No activity in this window';
  let color = '';
  if (!provider.configured) status = 'Disabled in Prism';
  else if (provider.provider_failures > 0) {
    status = 'Provider errors observed';
    color = ' status-failed';
  } else if (provider.unknown_outcomes > 0) {
    status = 'Uncertain outcomes observed';
    color = ' status-indeterminate';
  } else if (provider.succeeded > 0) {
    status = 'Successful activity observed';
    color = ' status-succeeded';
  } else if (provider.samples > 0) status = 'No successful sample';

  return <article className="panel health-provider">
    <div className="panel-heading">
      <div>
        <h2>{providerName(provider.provider)}</h2>
        <p className="hint">{provider.provider === 'openrouter' ? 'Shared upstream provider' : 'Local execution'} · {number.format(provider.samples)} completed {provider.unit}</p>
      </div>
      <span className={`status${color}`}><span />{status}</span>
    </div>
    <dl className="health-counts">
      <div><dt>Succeeded</dt><dd>{number.format(provider.succeeded)}</dd></div>
      <div><dt>Provider failures</dt><dd>{number.format(provider.provider_failures)}</dd></div>
      <div><dt>Gateway failures</dt><dd>{number.format(provider.gateway_failures)}</dd></div>
      <div><dt>Moderation</dt><dd>{number.format(provider.moderation_failures)}</dd></div>
      <div><dt>Uncertain</dt><dd>{number.format(provider.unknown_outcomes)}</dd></div>
      <div><dt>Canceled</dt><dd>{number.format(provider.canceled)}</dd></div>
    </dl>
    {lastSample !== null && <p className="hint health-sample">Last sample {fullDate.format(lastSample)}{stale && ' · Over an hour old'}</p>}
  </article>;
}

export default function Health({ data }: { data: TenantHealth }) {
  const { routing, operations, first_output: output, queue } = data;
  const cacheLookups = routing.hits + routing.misses + routing.rejected;
  const cacheRate = cacheLookups ? `${(100 * routing.hits / cacheLookups).toFixed(1)}%` : '—';
  const signals = [
    { label: 'Cache hit rate', value: cacheRate, hint: `${number.format(routing.hits)} used of ${number.format(cacheLookups)} cache lookups`, icon: GitFork, color: 'violet' },
    { label: 'Routing p95', value: latency(routing.p95_ms), hint: `${number.format(routing.timed_samples)} timed routing decisions`, icon: Clock3, color: 'blue' },
    { label: 'First output p95', value: latency(output.p95_ms), hint: `${number.format(output.samples)} samples measured from acceptance`, icon: Activity, color: 'green' },
    { label: 'Waiting to start', value: number.format(queue.waiting), hint: queue.oldest_wait_ms === null ? 'Current dispatch queue' : `Oldest wait ${latency(queue.oldest_wait_ms)}`, icon: Server, color: 'amber' },
  ];
  return <>
    <p className="hint admin-updated">Tenant activity · Updated {fullDate.format(new Date(data.observed_at))}</p>
    <section className="metrics" aria-label="Observability summary">
      {signals.map(({ label, value, hint, icon: Icon, color }) => <article className="panel metric" key={label}>
        <div className="metric-label"><span className={`tile ${color}`}><Icon size={17} /></span>{label}</div>
        <strong>{value}</strong><span className="hint">{hint}</span>
      </article>)}
    </section>
    <section className="health-providers admin-section" aria-label="Observed provider activity">
      {data.providers.map((provider) => <ProviderCard key={provider.provider} provider={provider} observedAt={data.observed_at} />)}
    </section>
    <div className="health-providers">
      <section className="panel admin-section">
        <div className="panel-heading"><div><h2>Routing decisions</h2><p className="hint">{number.format(routing.decisions)} automatic routing decisions in this window</p></div><Workflow size={18} className="muted" /></div>
        <dl className="health-counts">
          <div><dt>Cache hits used</dt><dd>{number.format(routing.hits)}</dd></div>
          <div><dt>Cache misses</dt><dd>{number.format(routing.misses)}</dd></div>
          <div><dt>Cached selections over quota</dt><dd>{number.format(routing.rejected)}</dd></div>
          <div><dt>Cache bypassed</dt><dd>{number.format(routing.bypassed)}</dd></div>
          <div><dt>Cache unavailable</dt><dd>{number.format(routing.unavailable)}</dd></div>
          <div><dt>Local rules selected</dt><dd>{number.format(routing.rules)}</dd></div>
          <div><dt>Model quota fallbacks</dt><dd>{number.format(routing.model_fallbacks)}</dd></div>
        </dl>
      </section>
      <section className="panel admin-section">
        <div className="panel-heading"><div><h2>Operation outcomes</h2><p className="hint">Final outcomes across the tenant</p></div><Activity size={18} className="muted" /></div>
        <dl className="health-counts">
          <div><dt>Succeeded</dt><dd>{number.format(operations.succeeded)}</dd></div>
          <div><dt>Failed or indeterminate</dt><dd>{number.format(operations.failed + operations.indeterminate)}</dd></div>
          <div><dt>Provider failures</dt><dd>{number.format(operations.provider_failures)}</dd></div>
          <div><dt>Gateway failures</dt><dd>{number.format(operations.gateway_failures)}</dd></div>
          <div><dt>Moderation blocks or errors</dt><dd>{number.format(operations.moderation_failures)}</dd></div>
          <div><dt>Unknown cause</dt><dd>{number.format(operations.unknown_failures)}</dd></div>
          <div><dt>Provider retries scheduled</dt><dd>{number.format(data.retries_scheduled)}</dd></div>
          <div><dt>Stream reconnects</dt><dd>{number.format(data.stream_reconnects)}</dd></div>
        </dl>
      </section>
    </div>
  </>;
}
