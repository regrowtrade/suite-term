// components/GrowthChart.tsx
'use client';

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
  data: { date: string; balance: number; pnl: number }[];
}

interface CustomChartTooltipProps {
  active?: boolean;
  payload?: Array<{ payload: { date: string; balance: number; pnl: number } }>;
}

function CustomChartTooltip({ active, payload }: CustomChartTooltipProps) {
  if (active && payload && payload.length) {
    const item = payload[0].payload;
    const isPnlPositive = item.pnl >= 0;
    return (
      <div className="bg-paper-2 border border-rule-2 p-3 rounded-pill min-w-[175px] space-y-1.5 text-xs">
        <p className="text-muted border-b border-rule pb-1">{item.date}</p>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-ink-2">Balance</span>
          <span className="measured text-sm text-ink">
            ${Number(item.balance).toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        </div>
        {item.pnl !== undefined && item.pnl !== null && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted">PnL cierre</span>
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
  if (!data || data.length === 0) return null;

  return (
    <div className="w-full h-[320px]">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
          <defs>
            <linearGradient id="consoleBalanceFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-cool)" stopOpacity={0.22} />
              <stop offset="100%" stopColor="var(--color-cool)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-rule)" vertical={false} />
          <XAxis
            dataKey="date"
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
            tickFormatter={(value) => `$${Number(value).toLocaleString()}`}
            domain={['auto', 'auto']}
            dx={-4}
          />
          <Tooltip content={<CustomChartTooltip />} />
          <Area
            type="monotone"
            dataKey="balance"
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
  );
}
