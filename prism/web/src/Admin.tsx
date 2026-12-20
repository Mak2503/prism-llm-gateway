import type { SupabaseClient } from '@supabase/supabase-js';
import { Activity, ChevronLeft, ChevronRight, CircleAlert, Clock3, ShieldCheck, Users, Zap } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import Health, { type TenantHealth } from './Health';
import { DashboardError, dashboardRequest, fullDate, number } from './data';

type Usage = {
  requests: number;
  succeeded: number;
  input_tokens: number;
  output_tokens: number;
  estimated_operations: number;
};

type TenantOverview = {
  usage: Usage & {
    tenant: string;
    observed_at: string;
    resets_at: string;
    today_requests: number;
    active_operations: number;
    today_tokens: number;
    today_reserved_tokens: number;
  };
  limits: { requests: number; tokens: number; active: number };
  principals: (Usage & { id: string; name: string; kind: string; disabled: boolean })[];
  has_more: boolean;
  rejection_count: number;
  rejections: { occurred_at: string; code: string; retry_at: string | null; name: string | null }[];
};

function Authenticator({ client, onVerified }: { client: SupabaseClient; onVerified: () => void }) {
  const [factors, setFactors] = useState<{ id: string; label: string }[]>();
  const [factorId, setFactorId] = useState('');
  const [setup, setSetup] = useState<{ qr_code: string; secret: string }>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let current = true;
    client.auth.mfa.listFactors().then(({ data, error: failure }) => {
      if (!current) return;
      if (failure) {
        setError(failure.message);
        return;
      }
      const items = data.totp.map((factor, index) => ({ id: factor.id, label: factor.friendly_name ?? `Authenticator ${index + 1}` }));
      setFactors(items);
      setFactorId(items[0]?.id ?? '');
    }).catch(() => { if (current) setError('Could not load authenticators.'); });
    return () => { current = false; };
  }, [client, retry]);

  async function enroll() {
    setBusy(true);
    setError('');
    try {
      const { data, error: failure } = await client.auth.mfa.enroll({ factorType: 'totp' });
      if (failure) throw failure;
      setSetup(data.totp);
      setFactorId(data.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not set up the authenticator.');
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { error: failure } = await client.auth.mfa.challengeAndVerify({ factorId, code });
      if (failure) throw failure;
      setSetup(undefined);
      setCode('');
      onVerified();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not verify the authenticator.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel admin-auth">
      <span className="tile violet"><ShieldCheck size={18} /></span>
      <h2>Verify your authenticator</h2>
      <p className="muted">Tenant data requires a second factor. Use a code from your authenticator app.</p>
      {setup && <div className="authenticator-setup">
        {setup.qr_code.startsWith('data:image/svg+xml;') && <img src={setup.qr_code} alt="Scan with your authenticator app" width={144} height={144} />}
        <p className="hint">Scan the QR code or enter this setup key in your authenticator app.</p>
        <code>{setup.secret}</code>
      </div>}
      {factorId ? (
        <form className="key-form" onSubmit={verify}>
          {factors && factors.length > 1 && <label>Authenticator
            <select value={factorId} onChange={(event) => setFactorId(event.target.value)}>
              {factors.map((factor) => <option key={factor.id} value={factor.id}>{factor.label}</option>)}
            </select>
          </label>}
          <label htmlFor="admin-otp">Six-digit code</label>
          <input id="admin-otp" inputMode="numeric" autoComplete="one-time-code" value={code} maxLength={6}
            pattern="[0-9]{6}" required onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))} />
          <button className="button primary" disabled={busy || code.length !== 6}>{busy ? 'Verifying…' : 'Verify and continue'}</button>
        </form>
      ) : factors ? (
        <button className="button primary" onClick={enroll} disabled={busy}>{busy ? 'Setting up…' : 'Set up authenticator'}</button>
      ) : error ? (
        <button className="button" onClick={() => { setError(''); setRetry((value) => value + 1); }}>Retry</button>
      ) : <p className="hint" role="status">Loading authenticators…</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

const rejectionNames: Record<string, string> = {
  rate_limit: 'Request allowance',
  concurrency_limit: 'Concurrent operations',
  budget_limit: 'Token allowance',
};

function TenantUsage({ data, days, page, onPage }: { data: TenantOverview; days: string; page: number; onPage: (page: number) => void }) {
  const { usage, limits } = data;
  const quotas = [
    { name: 'Daily requests', used: usage.today_requests, limit: limits.requests },
    { name: 'Daily tokens', used: usage.today_tokens + usage.today_reserved_tokens, limit: limits.tokens },
    { name: 'Active operations', used: usage.active_operations, limit: limits.active },
  ];
  return <>
    <p className="hint admin-updated">{usage.tenant} · Updated {fullDate.format(new Date(usage.observed_at))}</p>
    <section className="metrics admin-metrics" aria-label="Tenant usage">
      <article className="panel metric"><div className="metric-label"><span className="tile violet"><Activity size={17} /></span>Requests</div>
        <strong>{number.format(usage.requests)}</strong><span className="hint">{number.format(usage.succeeded)} succeeded in the last {days} days</span></article>
      <article className="panel metric"><div className="metric-label"><span className="tile blue"><Zap size={17} /></span>Accounted tokens</div>
        <strong>{number.format(usage.input_tokens + usage.output_tokens)}</strong><span className="hint">{usage.estimated_operations ? `Includes estimates for ${number.format(usage.estimated_operations)} operations` : `Input and output in the last ${days} days`}</span></article>
      <article className="panel metric"><div className="metric-label"><span className="tile amber"><CircleAlert size={17} /></span>Quota rejections</div>
        <strong>{number.format(data.rejection_count)}</strong><span className="hint">Recorded in the last 7 days</span></article>
    </section>
    <section className="panel admin-section">
      <div className="panel-heading"><div><h2>Tenant quota</h2><p className="hint">Daily counters reset at 00:00 UTC. Usage includes {number.format(usage.today_reserved_tokens)} reserved tokens.</p></div><Clock3 size={18} className="muted" /></div>
      <div className="quota-items admin-quotas">{quotas.map(({ name, used, limit }) =>
        <div className="quota violet" key={name}><div><span>{name}</span><span><strong>{number.format(used)}</strong> / {number.format(limit)}</span></div>
          <progress aria-label={name} max={limit} value={Math.min(used, limit)} /></div>
      )}</div>
    </section>
    <section className="panel admin-section">
      <div className="panel-heading"><div><h2>Usage by principal</h2><p className="hint">Users and service accounts in your tenant</p></div><Users size={18} className="muted" /></div>
      {data.principals.length ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Usage by principal">
        <table>
          <thead><tr><th scope="col">Principal</th><th scope="col">Type</th><th scope="col">Requests</th><th scope="col">Succeeded</th><th scope="col">Accounted tokens</th></tr></thead>
          <tbody>{data.principals.map((principal) => <tr key={principal.id}>
            <th scope="row">{principal.name}{principal.disabled && <span className="hint"> · Disabled</span>}</th>
            <td>{principal.kind === 'user' ? 'User' : 'Service account'}</td><td>{number.format(principal.requests)}</td>
            <td>{number.format(principal.succeeded)}</td><td>{principal.estimated_operations ? '≈' : ''}{number.format(principal.input_tokens + principal.output_tokens)}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="empty hint">No principals on this page.</p>}
      {(page > 1 || data.has_more) && <div className="pagination">
        <span className="hint">Page {page}</span>
        <button className="icon-button" aria-label="Previous page" disabled={page === 1} onClick={() => onPage(page - 1)}><ChevronLeft size={18} /></button>
        <button className="icon-button" aria-label="Next page" disabled={!data.has_more || page >= 999} onClick={() => onPage(page + 1)}><ChevronRight size={18} /></button>
      </div>}
    </section>
    <section className="panel admin-section">
      <div className="panel-heading"><div><h2>Recent quota rejections</h2><p className="hint">Latest generation requests blocked by a limit in the past 7 days</p></div></div>
      {data.rejections.length ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Quota rejections">
        <table>
          <thead><tr><th scope="col">Principal</th><th scope="col">Limit</th><th scope="col">Rejected</th><th scope="col">Retry guidance</th></tr></thead>
          <tbody>{data.rejections.map((event, index) => <tr key={index}>
            <th scope="row">{event.name ?? 'Unknown principal'}</th>
            <td>{rejectionNames[event.code] ?? event.code}</td><td>{fullDate.format(new Date(event.occurred_at))}</td>
            <td>{event.retry_at ? fullDate.format(new Date(event.retry_at)) : 'When an operation finishes'}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="empty hint">No quota rejections recorded in the past 7 days.</p>}
    </section>
  </>;
}

export default function Admin({ client, token, days, hours, refresh }: {
  client: SupabaseClient; token: string; days: string; hours?: string; refresh: number;
}) {
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ key: string; usage?: TenantOverview; health?: TenantHealth; error?: string; mfa?: boolean }>();
  const key = `${hours ?? days}:${page}:${refresh}:${retry}`;
  useEffect(() => {
    const controller = new AbortController();
    const request = hours
      ? dashboardRequest<TenantHealth>(`health?hours=${hours}`, token, controller.signal).then((health) => ({ health }))
      : dashboardRequest<TenantOverview>(`admin/overview?days=${days}&page=${page}`, token, controller.signal).then((usage) => ({ usage }));
    request.then((data) => { if (!controller.signal.aborted) setResult({ key, ...data }); })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setResult({ key, error: error.message, mfa: error instanceof DashboardError && error.code === 'mfa_required' });
      });
    return () => controller.abort();
  }, [days, hours, key, page, token]);

  if (result?.key !== key) return <div className="panel empty" role="status">Loading tenant dashboard…</div>;
  if (result.mfa) return <Authenticator client={client} onVerified={() => setRetry((value) => value + 1)} />;
  if (result.error) return <div className="notice" role="alert"><CircleAlert size={19} /><div>{result.error}</div>
    <button className="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></div>;
  if (result.health) return <Health data={result.health} />;
  return result.usage && <TenantUsage data={result.usage} days={days} page={page} onPage={setPage} />;
}
