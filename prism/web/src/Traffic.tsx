import { useState } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { chartDate, number, shortNumber, type Overview } from './data';

export default function Traffic({ data }: { data: Overview }) {
  const [metric, setMetric] = useState<'requests' | 'tokens'>('requests');
  const points = data.activity.map((point) => ({ ...point, tokens: point.input_tokens + point.output_tokens }));
  return (
    <section className="panel traffic">
      <div className="panel-heading">
        <div><h2>Activity</h2><p className="hint">Daily activity across your operations</p></div>
        <div className="segment" aria-label="Activity metric">
          <button aria-pressed={metric === 'requests'} onClick={() => setMetric('requests')}>Requests</button>
          <button aria-pressed={metric === 'tokens'} onClick={() => setMetric('tokens')}>Tokens</button>
        </div>
      </div>
      <div className="chart" aria-label={metric === 'requests' ? 'Requests by day' : 'Tokens by day'}>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={points} margin={{ top: 9, right: 13, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id="activity-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#a68bff" stopOpacity={0.33} />
                <stop offset="100%" stopColor="#a68bff" stopOpacity={0.015} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke="#2a2a39" strokeDasharray="4 5" />
            <XAxis dataKey="day" tickFormatter={(day) => chartDate.format(new Date(day))} tickLine={false} axisLine={false} tick={{ fill: '#9a9aaf', fontSize: 11 }} tickMargin={11} minTickGap={22} />
            <YAxis allowDecimals={false} width={40} tickFormatter={(value) => shortNumber.format(value)} tickLine={false} axisLine={false} tick={{ fill: '#9a9aaf', fontSize: 11 }} domain={[0, (max: number) => Math.max(max, 4)]} />
            <Tooltip contentStyle={{ background: '#222131', border: '1px solid #353248', borderRadius: 8, fontSize: 12 }} itemStyle={{ color: '#e5deff' }} labelFormatter={(day) => chartDate.format(new Date(String(day)))} formatter={(value) => number.format(Number(value))} />
            <Area type="monotone" dataKey={metric} name={metric === 'requests' ? 'Requests' : 'Tokens'} stroke="#ad95ff" strokeWidth={2.5} fill="url(#activity-fill)" isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}
