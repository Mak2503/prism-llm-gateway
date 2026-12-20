import '@fontsource-variable/inter';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  Activity, ArrowDownLeft, ArrowRight, ArrowUpRight, Box, CalendarDays, Check, ChevronLeft, ChevronRight,
  CircleAlert, CircleCheck, Clipboard, Clock3, Command, Layers3, LayoutDashboard, List, LogIn, LogOut,
  RefreshCw, ShieldCheck, Workflow, X, Zap,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  dashboardRequest, duration, fullDate, modelName, number, preview, providerName, routeNames,
  statusNames, type Config, type Detail, type Filters, type Operation, type Overview,
} from './data';
import './styles.css';

const Admin = lazy(() => import('./Admin'));
const Traffic = lazy(() => import('./Traffic'));

const tabs = [
  { name: 'Overview', icon: LayoutDashboard, description: 'Track your requests, token usage, and daily limits.' },
  { name: 'Operations', icon: List, description: 'Review the status, routing, and attempts for your recent requests.' },
  { name: 'Models', icon: Layers3, description: 'Browse the models configured for this Prism instance.' },
  { name: 'Tenant admin', icon: ShieldCheck, description: 'Review usage and quota activity across your tenant.' },
  { name: 'Provider health', icon: Activity, description: 'Review observed provider activity and routing performance for your tenant.' },
] as const;
type Tab = typeof tabs[number]['name'];
type Credentials = { kind: 'local' | 'github'; token: string };

function Modal({ title, children, onClose, wide = false }: {
  title: string; children: ReactNode; onClose: () => void; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-label={title} className={wide ? 'wide' : undefined}>
      <div className="modal-heading">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label="Close dialog" onClick={() => ref.current?.close()}><X size={19} /></button>
      </div>
      {children}
    </dialog>
  );
}

function Connect({ config, configError, client, onConnect, onClose }: {
  config: Config | undefined; configError: string; client: SupabaseClient | undefined;
  onConnect: (token: string) => void; onClose: () => void;
}) {
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function connectKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = key.trim();
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setBusy(true);
    try {
      await dashboardRequest<Overview>('overview', token, controller.signal);
      onConnect(token);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not connect to Prism.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function connectGithub() {
    if (!client) return;
    setBusy(true);
    setError('');
    try {
      const { error: failure } = await client.auth.signInWithOAuth({
        provider: 'github', options: { redirectTo: new URL('/dashboard/', window.location.origin).href },
      });
      if (failure) throw failure;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'GitHub sign-in could not start.');
      setBusy(false);
    }
  }

  return (
    <Modal title="Connect to Prism" onClose={onClose}>
      <p className="muted">Connect your account to see your own operations, usage, and limits.</p>
      {client && <button className="button primary full" disabled={busy} onClick={connectGithub}><LogIn size={16} /> Continue with GitHub</button>}
      {config?.local_keys && (
        <form className="key-form" onSubmit={connectKey} autoComplete="off">
          <label htmlFor="prism-key">Prism API key</label>
          <input id="prism-key" type="password" value={key} onChange={(event) => setKey(event.target.value)} placeholder="prism_…" required />
          <p className="hint">Use a key with read and usage scopes. Your key is kept in this tab’s memory.</p>
          <button className={client ? 'button full' : 'button primary full'} disabled={busy || !key.trim()}>{busy ? 'Connecting…' : 'Connect with API key'}</button>
        </form>
      )}
      {configError && <p className="error" role="alert">{configError}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {config && !config.local_keys && !config.supabase && <p className="hint">Sign-in is disabled on this Prism instance.</p>}
      {!config && !configError && <p role="status" className="hint">Loading sign-in options…</p>}
    </Modal>
  );
}

function Status({ value }: { value: string }) {
  return <span className={`status status-${value}`}><span />{statusNames[value] ?? value}</span>;
}

function Metrics({ data, days }: { data: Overview; days: string }) {
  const total = data.activity.reduce((sum, day) => ({
    requests: sum.requests + day.requests,
    succeeded: sum.succeeded + day.succeeded,
    tokens: sum.tokens + day.input_tokens + day.output_tokens,
    estimated: sum.estimated || day.estimated,
  }), { requests: 0, succeeded: 0, tokens: 0, estimated: false });
  const metrics = [
    { label: 'Requests', value: number.format(total.requests), hint: `Accepted in the last ${days} days`, icon: Activity, color: 'violet' },
    { label: 'Success rate', value: total.requests ? `${(100 * total.succeeded / total.requests).toFixed(1)}%` : '—', hint: `${number.format(total.succeeded)} succeeded of ${number.format(total.requests)} accepted`, icon: CircleCheck, color: 'green' },
    { label: 'Total tokens', value: number.format(total.tokens), hint: total.estimated ? 'Includes estimated tokens' : 'Input and output tokens', icon: Zap, color: 'blue' },
    { label: 'Active operations', value: number.format(data.profile.active), hint: `Concurrency limit of ${data.limits.active}`, icon: Workflow, color: 'amber' },
  ];
  return (
    <section className="metrics" aria-label="Usage summary">
      {metrics.map(({ label, value, hint, icon: Icon, color }) => (
        <article className="panel metric" key={label}>
          <div className="metric-label"><span className={`tile ${color}`}><Icon size={17} /></span>{label}</div>
          <strong>{value}</strong>
          <span className="hint">{hint}</span>
        </article>
      ))}
    </section>
  );
}

const resetTime = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });

function Limits({ data }: { data: Overview }) {
  const usedTokens = data.today.input_tokens + data.today.output_tokens;
  const quota = [
    { label: 'Requests', value: data.today.accepted_operations, limit: data.limits.requests, color: 'violet' },
    { label: 'Tokens', value: usedTokens + data.today.reserved_tokens, limit: data.limits.tokens, color: 'blue' },
    { label: 'Active operations', value: data.profile.active, limit: data.limits.active, color: 'green' },
  ];
  return (
    <section className="panel limits">
      <div className="panel-heading"><div><h2>Daily limits</h2><p className="hint">Current usage for your account</p></div><Clock3 size={18} className="muted" /></div>
      <div className="quota-items">
        {quota.map(({ label, value, limit, color }) => (
          <div className={`quota ${color}`} key={label}>
            <div><span>{label}</span><span><strong>{number.format(value)}</strong> / {number.format(limit)}</span></div>
            <progress aria-label={label} value={Math.min(value, limit)} max={limit} />
          </div>
        ))}
      </div>
      <p className="hint quota-note"><Clock3 size={14} /> Daily counters reset at {resetTime.format(new Date(data.profile.resets_at))} UTC</p>
      {data.today.reserved_tokens > 0 && <p className="hint token-note">Token usage includes {number.format(data.today.reserved_tokens)} reserved for active requests.</p>}
    </section>
  );
}

function Operations({ data, filters, onFilter, onDetail, onViewAll }: {
  data: Overview; filters: Filters; onFilter: (next: Filters) => void;
  onDetail: (operation: Operation) => void; onViewAll?: () => void;
}) {
  const filtered = !!(filters.model || filters.status);
  return (
    <section className="panel operations">
      <div className="panel-heading">
        <div><h2>{onViewAll ? 'Recent operations' : 'Operation history'}</h2><p className="hint">Requests processed by Prism in the selected range</p></div>
        {onViewAll ? <button className="button subtle" onClick={onViewAll}>View all <ArrowRight size={16} /></button> : (
          <div className="filters">
            <select aria-label="Filter by model" value={filters.model} onChange={(event) => onFilter({ ...filters, model: event.target.value, page: 1 })}>
              <option value="">All models</option>
              {data.models.map(({ model }) => <option key={model} value={model}>{modelName(model)}</option>)}
            </select>
            <select aria-label="Filter by status" value={filters.status} onChange={(event) => onFilter({ ...filters, status: event.target.value, page: 1 })}>
              <option value="">All statuses</option>
              {Object.entries(statusNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </div>
        )}
      </div>
      {data.operations.length ? (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Operations table">
          <table>
            <thead><tr><th scope="col">Operation</th><th scope="col">Model</th><th scope="col">Status</th><th scope="col">Duration</th><th scope="col">Tokens</th><th scope="col">Accepted</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
            <tbody>
              {data.operations.slice(0, onViewAll ? 5 : undefined).map((item) => (
                <tr key={item.id}>
                  <th scope="row"><button className="op-link" onClick={() => onDetail(item)}><span className="op-symbol"><Command size={14} /></span><code>{item.id.slice(0, 6)}…{item.id.slice(-5)}</code></button></th>
                  <td><div className="model-name">{modelName(item.model)}</div><span className="hint">{providerName(item.provider)}</span></td>
                  <td><Status value={item.status} /></td>
                  <td>{item.terminal_at ? duration(Date.parse(item.terminal_at) - Date.parse(item.accepted_at)) : '—'}</td>
                  <td>{item.input_tokens === null ? '—' : `${item.estimated ? '≈' : ''}${number.format(item.input_tokens + (item.output_tokens ?? 0))}`}</td>
                  <td className="muted">{fullDate.format(new Date(item.accepted_at))}</td>
                  <td><button className="icon-button row-action" onClick={() => onDetail(item)} aria-label={`View operation ${item.id}`}><ChevronRight size={17} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty"><Activity size={23} /><strong>No operations to display</strong><p className="hint">{filtered ? 'Try another status, model, or date range.' : 'Operations will appear here once Prism accepts a request.'}</p></div>
      )}
      {!onViewAll && (filters.page > 1 || data.has_more) && (
        <div className="pagination">
          <span className="hint">Page {filters.page}</span>
          <button className="icon-button" aria-label="Previous page" disabled={filters.page === 1} onClick={() => onFilter({ ...filters, page: filters.page - 1 })}><ChevronLeft size={18} /></button>
          <button className="icon-button" aria-label="Next page" disabled={!data.has_more || filters.page >= 999} onClick={() => onFilter({ ...filters, page: filters.page + 1 })}><ChevronRight size={18} /></button>
        </div>
      )}
    </section>
  );
}

function OperationDetails({ operation, token, onClose }: { operation: Operation; token?: string; onClose: () => void }) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [copy, setCopy] = useState('');
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    dashboardRequest<Detail>(`operations/${operation.id}`, token, controller.signal)
      .then(setDetail).catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [operation.id, token]);

  const item = detail ?? operation;
  async function copyId() {
    try {
      await navigator.clipboard.writeText(item.id);
      setCopy('Copied');
    } catch {
      setCopy('Select the ID to copy it.');
    }
  }
  return (
    <Modal title="Operation details" onClose={onClose} wide>
      <div className="detail-id"><code>{item.id}</code><button className="icon-button" onClick={copyId} aria-label="Copy operation ID">{copy === 'Copied' ? <Check size={17} /> : <Clipboard size={17} />}</button></div>
      {copy && <p className="hint" role="status">{copy}</p>}
      <dl className="detail-grid">
        <div><dt>Status</dt><dd><Status value={item.status} /></dd></div>
        <div><dt>Accepted</dt><dd>{fullDate.format(new Date(item.accepted_at))}</dd></div>
        <div><dt>Model</dt><dd>{modelName(item.model)}</dd></div>
        <div><dt>Provider</dt><dd>{providerName(item.provider)}</dd></div>
        <div><dt>Input tokens</dt><dd><ArrowUpRight size={14} />{item.input_tokens === null ? '—' : number.format(item.input_tokens)}</dd></div>
        <div><dt>Output tokens</dt><dd><ArrowDownLeft size={14} />{item.output_tokens === null ? '—' : number.format(item.output_tokens)}</dd></div>
        <div><dt>Route</dt><dd>{item.routing_source ? routeNames[item.routing_source] ?? item.routing_source : '—'}</dd></div>
        <div><dt>Provider attempts</dt><dd>{item.attempt_count}</dd></div>
        {detail?.error_code && <div><dt>Error code</dt><dd><code>{detail.error_code}</code></dd></div>}
      </dl>
      {item.estimated && <p className="hint">Token counts are estimated.</p>}
      {detail && detail.attempts.length > 0 && (
        <div className="attempts">
          <h3>Attempts</h3>
          <ol>{detail.attempts.map((attempt) => (
            <li key={attempt.attempt_no}><div><strong>{modelName(attempt.model)}</strong><span className="hint">{providerName(attempt.provider)} · {fullDate.format(new Date(attempt.started_at))}</span></div><span>{attempt.outcome?.replaceAll('_', ' ') ?? 'In progress'}</span></li>
          ))}</ol>
        </div>
      )}
      {token && !detail && !error && <p className="hint" role="status">Loading provider attempts…</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </Modal>
  );
}

function Models({ data }: { data: Overview }) {
  return (
    <section className="models" aria-label="Configured models">
      {data.models.map((model) => (
        <article className="panel model-card" key={model.model}>
          <span className="tile violet"><Box size={18} /></span>
          <h2>{modelName(model.model)}</h2>
          <code className="muted">{model.model}</code>
          <dl className="detail-grid">
            <div><dt>Provider</dt><dd>{providerName(model.provider)}</dd></div>
            <div><dt>Context window</dt><dd>{number.format(model.context_tokens)} tokens</dd></div>
          </dl>
          <div className="capabilities">{model.capabilities.map((capability) => <span key={capability}>{capability}</span>)}</div>
        </article>
      ))}
    </section>
  );
}

const initialFilters: Filters = { days: '7', model: '', status: '', page: 1 };
const authError = new URLSearchParams(window.location.search).get('error_description');

function App() {
  const [tab, setTab] = useState<Tab>('Overview');
  const [hours, setHours] = useState('24');
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [config, setConfig] = useState<Config>();
  const [configError, setConfigError] = useState('');
  const [client, setClient] = useState<SupabaseClient>();
  const [credentials, setCredentials] = useState<Credentials>();
  const [refresh, setRefresh] = useState(0);
  const [live, setLive] = useState<{ token: string; data: Overview }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(Boolean(authError));
  const [detail, setDetail] = useState<Operation>();

  useEffect(() => {
    const controller = new AbortController();
    dashboardRequest<Config>('config', undefined, controller.signal).then(async (options) => {
      if (options.supabase) {
        const { createClient } = await import('@supabase/supabase-js');
        if (controller.signal.aborted) return;
        setClient(createClient(options.supabase.url, options.supabase.publishable_key, { auth: { flowType: 'pkce' } }));
      }
      setConfig(options);
    }).catch(() => {
      if (!controller.signal.aborted) setConfigError('Could not reach Prism. Confirm the API is running and reload this page.');
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!client) return;
    const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
      setCredentials((current) => current?.kind === 'local' ? current : session ? { kind: 'github', token: session.access_token } : undefined);
    });
    return () => subscription.unsubscribe();
  }, [client]);

  useEffect(() => {
    const token = credentials?.token;
    if (!token) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ days: filters.days, page: String(filters.page) });
    if (filters.model) query.set('model', filters.model);
    if (filters.status) query.set('status', filters.status);
    setLoading(true);
    setError('');
    dashboardRequest<Overview>(`overview?${query}`, token, controller.signal).then((data) => setLive({ token, data })).catch((failure: Error) => {
      if (!controller.signal.aborted) {
        setLive(undefined);
        setError(failure.message);
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [credentials?.token, filters, refresh]);

  async function disconnect() {
    if (credentials?.kind === 'github' && client) {
      const { error: failure } = await client.auth.signOut({ scope: 'local' });
      if (failure) {
        setError(failure.message);
        return;
      }
    }
    setCredentials(undefined);
    if (adminTab) setTab('Overview');
    setLive(undefined);
    setDetail(undefined);
    setError('');
    setLoading(false);
    setFilters(initialFilters);
  }

  function navigate(next: Tab) {
    setTab(next);
    setFilters((current) => current.model || current.status || current.page !== 1 ? { ...initialFilters, days: current.days } : current);
  }

  const data = credentials ? live?.token === credentials.token ? live.data : undefined : preview(filters);
  const adminTab = tab === 'Tenant admin' || tab === 'Provider health';
  const isAdmin = data?.profile.dashboard_admin && credentials?.kind === 'github' && !!client;
  const currentTab = tabs.find(({ name }) => name === tab)!;
  return (
    <div className={`shell ${isAdmin ? 'shell-admin' : ''}`}>
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark" aria-hidden="true" /><span>Prism</span></div>
        <nav aria-label="Workspace">
          <p className="nav-label">Workspace</p>
          {tabs.filter(({ name }) => (name !== 'Tenant admin' && name !== 'Provider health') || isAdmin).map(({ name, icon: Icon }) => <button key={name} aria-current={tab === name ? 'page' : undefined} onClick={() => navigate(name)}><Icon size={18} />{name}</button>)}
        </nav>
        <div className="sidebar-account">
          <div className="avatar" aria-hidden="true">{(data?.profile.name ?? 'P').slice(0, 1).toUpperCase()}</div>
          <div><strong>{data?.profile.name ?? 'Connected account'}</strong><span>{data?.profile.tenant ?? 'Prism workspace'}</span></div>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="breadcrumbs"><span>Workspace</span><ChevronRight size={14} /><strong>{tab}</strong></div>
          <div className="header-actions">
            <span className={`connection ${credentials ? error ? 'disconnected' : 'connected' : ''}`}><span />{credentials ? error ? 'Access issue' : 'Connected' : 'Preview data'}</span>
            {credentials
              ? <button className="button" onClick={disconnect}><LogOut size={15} /> Sign out</button>
              : <button className="button primary" onClick={() => setConnecting(true)}><LogIn size={16} /> Connect</button>}
          </div>
        </header>
        <main aria-busy={!!credentials && loading}>
          <div className="page-heading">
            <div><h1>{tab}</h1><p className="muted">{currentTab.description}</p></div>
            {tab !== 'Models' && (
              <div className="page-actions">
                {tab === 'Provider health'
                  ? <label className="range"><Clock3 size={16} /><select aria-label="Health window" value={hours} onChange={(event) => setHours(event.target.value)}>
                    <option value="1">Last hour</option><option value="24">Last 24 hours</option><option value="168">Last 7 days</option>
                  </select></label>
                  : <label className="range"><CalendarDays size={16} /><select aria-label="Date range" value={filters.days} onChange={(event) => setFilters({ ...filters, days: event.target.value, page: 1 })}><option value="7">Last 7 days</option><option value="14">Last 14 days</option><option value="30">Last 30 days</option></select></label>}
                <button className="icon-button refresh" aria-label="Refresh dashboard" title="Refresh dashboard" disabled={loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={17} /></button>
              </div>
            )}
          </div>
          {error && credentials && <div className="notice" role="alert"><CircleAlert size={19} /><div><strong>Dashboard access unavailable</strong><p>{error}</p></div><button className="button" onClick={() => setRefresh((value) => value + 1)}>Retry</button></div>}
          {credentials && !data && !error && <div className="panel empty" role="status"><RefreshCw className="spin" size={23} /><strong>Loading dashboard</strong></div>}
          {data && tab === 'Overview' && <>
            <Metrics data={data} days={filters.days} />
            <div className="overview-grid">
              <Suspense fallback={<section className="panel empty" role="status">Loading activity…</section>}><Traffic data={data} /></Suspense>
              <Limits data={data} />
            </div>
            <Operations data={data} filters={filters} onFilter={setFilters} onDetail={setDetail} onViewAll={() => navigate('Operations')} />
          </>}
          {data && tab === 'Operations' && <Operations data={data} filters={filters} onFilter={setFilters} onDetail={setDetail} />}
          {data && tab === 'Models' && <Models data={data} />}
          {data && adminTab && (isAdmin && client && credentials
            ? <Suspense fallback={<div className="panel empty" role="status">Loading tenant dashboard…</div>}>
              <Admin key={`${credentials.token}:${tab}:${filters.days}`} token={credentials.token} client={client} days={filters.days} hours={tab === 'Provider health' ? hours : undefined} refresh={refresh} />
            </Suspense>
            : <div className="panel empty">Sign in with a tenant administrator account to view this page.</div>)}
        </main>
      </div>
      {connecting && <Connect config={config} configError={configError || authError || ''} client={client} onClose={() => setConnecting(false)} onConnect={(token) => {
        setLive(undefined);
        setFilters(initialFilters);
        setCredentials({ kind: 'local', token });
        setConnecting(false);
      }} />}
      {detail && <OperationDetails key={detail.id} operation={detail} token={credentials?.token} onClose={() => setDetail(undefined)} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
