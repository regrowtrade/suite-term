// components/GrowthChart.tsx
'use client';

import { useState } from 'react';
import type { ChartPoint } from '@/app/lib/capital';
import { money, percent } from './Capital';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';

interface GrowthChartProps {
  data: ChartPoint[];
}

interface CustomChartTooltipProps {
  active?: boolean;
  payload?: Array<{ payload: ChartPoint }>;
}

function CustomChartTooltip({ active, payload }: CustomChartTooltipProps) {
  if (active && payload && payload.length) {
    const item = payload[0].payload;
    const isPnlPositive = item.pnl >= 0;
    return (
      <div className="bg-paper-2 border border-rule-2 p-3 rounded-pill min-w-[175px] space-y-1.5 text-xs">
        <p className="text-muted border-b border-rule pb-1">{item.at ? new Date(item.at).toLocaleString('es') : 'Apertura'}</p>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-ink-2">Balance</span>
          <span className="measured text-sm text-ink">
            ${Number(item.balance).toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        </div>
        {item.cash !== 0 && <p className="text-accent">{item.cash > 0 ? 'Depósito' : 'Retiro'} · {money(item.cash)}</p>}
        <p>Rentabilidad {percent(item.returnPct)}</p>
        {item.pnl !== undefined && item.pnl !== null && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted">PnL acumulado</span>
            <span className={`measured text-xs ${isPnlPositive ? 'text-ok' : 'text-bad'}`}>
              {isPnlPositive ? '+' : ''}${Number(item.pnl).toFixed(2)}
            </span>
          </div>
        )}
      </div>
    );
  }
  return null;
}

export function GrowthChart({ data }: GrowthChartProps) {
  const [metric, setMetric] = useState<'balance' | 'returnPct' | 'pnl'>('balance');
  if (!data || data.length === 0) return null;

  return (
    <>
    <div className="flex flex-wrap gap-1 items-center text-xs mb-3">
      {(['balance', 'returnPct', 'pnl'] as const).map(key => (
        <button type="button" key={key} onClick={() => setMetric(key)} aria-pressed={key === metric}
          className={`cursor-pointer px-3 py-1.5 border rounded-chip ${key === metric ? 'border-cool text-cool bg-cool-soft' : 'border-transparent text-muted'}`}>
          {{ balance: 'Saldo real', returnPct: 'Rendimiento %', pnl: 'PnL acumulado' }[key]}
        </button>
      ))}
      <span className="text-muted ml-auto"><span className="text-accent">●</span> Movimiento de capital</span>
    </div>
    {metric === 'returnPct' && data.some(d => d.returnPct === null) &&
      <p className="text-xs text-accent">Rentabilidad no calculable desde el cierre sin capital positivo.</p>}
    <div className="w-full h-[320px]">
      <ResponsiveContainer width="100%" height={320}>
        <AreaChart data={data} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
          <defs>
            <linearGradient id="consoleBalanceFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-cool)" stopOpacity={0.22} />
              <stop offset="100%" stopColor="var(--color-cool)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-rule)" vertical={false} />
          <XAxis
            dataKey={(point: ChartPoint) => point.at ?? 0}
            tickFormatter={at => at ? new Date(at).toLocaleDateString('es', { day: 'numeric', month: 'short' }) : 'Inicio'}
            stroke="var(--color-muted)"
            tick={{ fontSize: 11, fill: 'var(--color-muted)' }}
            tickLine={false}
            axisLine={false}
            dy={8}
          />
          <YAxis
            stroke="var(--color-muted)"
            tick={{ fontSize: 11, fill: 'var(--color-muted)' }}
            tickLine={false}
            axisLine={false}
            width={86}
            tickFormatter={(value) => metric === 'returnPct' ? `${value}%` : `$${Number(value).toLocaleString()}`}
            domain={['auto', 'auto']}
            dx={-4}
          />
          <Tooltip content={<CustomChartTooltip />} />
          <Area
            type="linear"
            dataKey={metric}
            isAnimationActive={false}
            dot={({ cx, cy, payload, index }) => (
              <circle key={index} cx={cx} cy={cy} r={payload.cash && cy != null ? 4 : 0} fill="var(--color-accent)" />
            )}
            stroke="var(--color-cool)"
            strokeWidth={2}
            fillOpacity={1}
            fill="url(#consoleBalanceFill)"
            activeDot={{
              r: 4,
              fill: 'var(--color-accent)',
              stroke: 'var(--color-paper-3)',
              strokeWidth: 2,
            }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
    </>
  );
}
