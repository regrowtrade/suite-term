'use client';

import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip, Legend } from 'recharts';
import { PieChart as PieChartIcon } from 'lucide-react';

interface StrategyData {
  name: string;
  value: number;
}

interface StrategyDonutProps {
  data: StrategyData[];
}

const CONSOLE_SERIES = [
  'var(--color-accent)',
  'var(--color-cool)',
  'var(--color-ok)',
  'var(--color-ink-2)',
  'var(--color-bad)',
  'var(--color-muted)',
];

interface CustomDonutTooltipProps {
  active?: boolean;
  payload?: Array<{
    name: string;
    value: number;
    color?: string;
    payload: { fill?: string };
  }>;
}

function CustomDonutTooltip({ active, payload }: CustomDonutTooltipProps) {
  if (active && payload && payload.length) {
    const item = payload[0];
    return (
      <div className="bg-paper-2 border border-rule-2 p-2.5 rounded-pill text-xs space-y-1">
        <div className="flex items-center gap-2">
          <span
            className="w-2 h-2 rounded-[2px]"
            style={{ backgroundColor: item.payload.fill || item.color }}
          />
          <span className="font-medium text-ink">{item.name}</span>
        </div>
        <div className="measured text-sm text-ok pl-4">
          +$
          {Number(item.value).toLocaleString(undefined, {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}
        </div>
      </div>
    );
  }
  return null;
}

export function StrategyDonut({ data }: StrategyDonutProps) {
  if (!data || data.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-muted space-y-2 p-6 text-center">
        <PieChartIcon size={20} className="text-muted" aria-hidden="true" />
        <p className="text-xs font-medium text-ink">Sin datos de estrategias con ganancia</p>
        <p className="text-xs text-muted max-w-[220px] leading-relaxed">
          Asigna una estrategia a tus operaciones ganadoras para ver su contribución.
        </p>
      </div>
    );
  }

  const totalProfit = data.reduce((acc, curr) => acc + (Number(curr.value) || 0), 0);

  return (
    <div className="w-full h-full min-h-[260px] flex flex-col">
      <div className="flex-1 min-h-[210px]">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={data}
              cx="50%"
              cy="50%"
              innerRadius={56}
              outerRadius={78}
              paddingAngle={2}
              dataKey="value"
              stroke="var(--color-paper-2)"
              strokeWidth={2}
            >
              {data.map((_, index) => (
                <Cell
                  key={`cell-${index}`}
                  fill={CONSOLE_SERIES[index % CONSOLE_SERIES.length]}
                  className="outline-none cursor-pointer"
                />
              ))}
            </Pie>

            <Tooltip content={<CustomDonutTooltip />} />

            <Legend
              verticalAlign="bottom"
              height={36}
              iconType="square"
              wrapperStyle={{ fontSize: '11px', color: 'var(--color-muted)', paddingTop: '8px' }}
            />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <div className="pt-3 border-t border-rule flex items-center justify-between text-xs text-muted">
        <span>Beneficio ganador total</span>
        <span className="measured text-ok">
          +${totalProfit.toLocaleString(undefined, { minimumFractionDigits: 2 })}
        </span>
      </div>
    </div>
  );
}
