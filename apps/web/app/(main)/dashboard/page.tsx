// app/(main)/dashboard/page.tsx
'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { useAccount } from '@/app/context/AccountContext';
import { getStats, getCalendarData, getStrategyStats, getHedgeStats } from '@/app/actions';
import Link from 'next/link';
import { Pencil, Clock, Plus, Terminal as TerminalIcon } from 'lucide-react';
import { GrowthChart } from '@/components/GrowthChart';
import { SettingsModal } from '@/components/SettingsModal';
import { PnLCalendar } from '@/components/PnLCalendar';
import { StrategyDonut } from '@/components/StrategyDonut';
import { HedgeAnalytics } from '@/components/HedgeAnalytics';
import { TradeModal } from '@/components/TradeModal';
import { KpiCardSkeleton, Skeleton } from '@/components/ui/Skeleton';

interface DashboardStats {
  netPnL: string;
  winRate: string;
  profitFactor: string;
  totalTrades: number;
  currentBalance: string;
  initialBalance: string;
  chartData: { date: string; balance: number; pnl: number }[];
  totalFrozenLoss?: string;
  managingCount?: number;
  totalCommission?: string;
  totalFundingFee?: string;
  maxDrawdown?: string;
  rebuyBreakdown?: { label: string; total: number; wins: number; pnl: number; winRate: number }[];
}

interface DayData {
  date: string;
  pnl: number;
}

interface StrategyRow {
  name: string;
  value: number;
}

export default function DashboardPage() {
  const { user } = useAuth();
  const { selectedAccount, isLoading: isAccountLoading, refreshCurrentBalance } = useAccount();

  const [loading, setLoading] = useState(true);
  const [daysRange, setDaysRange] = useState<number>(0);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isTradeModalOpen, setIsTradeModalOpen] = useState(false);

  const [stats, setStats] = useState<DashboardStats>({
    netPnL: '0.00',
    winRate: '0.0',
    profitFactor: '0.00',
    totalTrades: 0,
    currentBalance: '0.00',
    initialBalance: '0.00',
    chartData: [],
    totalFrozenLoss: '0.00',
    managingCount: 0,
  });

  const [calendarData, setCalendarData] = useState<DayData[]>([]);
  const [strategyData, setStrategyData] = useState<StrategyRow[]>([]);
  const [hedgeData, setHedgeData] = useState<Parameters<typeof HedgeAnalytics>[0]['data']>(null);

  const loadData = useCallback(
    async (userId: string, accountId: number, range: number) => {
      setLoading(true);

      const [statsRes, calendarRes, strategyRes, hedgeRes] = await Promise.all([
        getStats(userId, accountId, range || undefined),
        getCalendarData(userId, accountId),
        getStrategyStats(userId, accountId),
        getHedgeStats(userId, accountId),
      ]);

      if (statsRes.success && statsRes.data) {
        const backendData = statsRes.data as DashboardStats;
        setStats({
          netPnL: backendData.netPnL,
          winRate: backendData.winRate,
          profitFactor: backendData.profitFactor,
          totalTrades: backendData.totalTrades,
          currentBalance: backendData.currentBalance,
          initialBalance: backendData.initialBalance || '0',
          chartData: backendData.chartData || [],
          totalFrozenLoss: backendData.totalFrozenLoss || '0.00',
          managingCount: backendData.managingCount || 0,
          totalCommission: backendData.totalCommission || '0.00',
          totalFundingFee: backendData.totalFundingFee || '0.00',
          maxDrawdown: backendData.maxDrawdown || '0.00',
          rebuyBreakdown: backendData.rebuyBreakdown || [],
        });
      }

      if (calendarRes.success && calendarRes.data) {
        setCalendarData(calendarRes.data as DayData[]);
      }

      if (strategyRes.success && strategyRes.data) {
        setStrategyData(strategyRes.data as StrategyRow[]);
      }

      if (hedgeRes.success && hedgeRes.data) {
        setHedgeData(hedgeRes.data as Parameters<typeof HedgeAnalytics>[0]['data']);
      }

      setLoading(false);
      if (refreshCurrentBalance) {
        refreshCurrentBalance();
      }
    },
    [refreshCurrentBalance]
  );

  useEffect(() => {
    if (user && selectedAccount) {
      queueMicrotask(() => {
        void loadData(user.id, selectedAccount.id, daysRange);
      });
    }
  }, [user, selectedAccount, daysRange, loadData]);

  const netPnlNum = Number(stats.netPnL);
  const isPnlPositive = netPnlNum >= 0;
  const initialBalNum = Number(stats.initialBalance) || 1;
  const returnPercentage = ((netPnlNum / initialBalNum) * 100).toFixed(2);
  const winRateNum = Number(stats.winRate);
  const profitFactorNum = Number(stats.profitFactor);

  if (isAccountLoading || !selectedAccount) {
    return (
      <div className="space-y-5 pb-12">
        <Skeleton className="h-32 w-full" />
        <div className="console-panels grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <KpiCardSkeleton key={i} />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <Skeleton className="lg:col-span-2 h-[360px]" />
          <Skeleton className="lg:col-span-1 h-[360px]" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 pb-12">
      {/* ACCOUNT EQUITY HEADER (Console reading set large, no glow, no nested cards) */}
      <div className="console-panels grid-cols-1 lg:grid-cols-12">
        <div className="lg:col-span-7 p-6 flex flex-col justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl sm:text-3xl font-medium text-ink">
              {selectedAccount.name}
            </h1>
            <p className="text-sm text-muted">
              Rendimiento acumulado, curva de capital y gestión de coberturas de la cuenta{' '}
              <span className="measured text-ink-2">#{selectedAccount.id}</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setIsTradeModalOpen(true)}
              className="btn-primary"
            >
              <Plus size={15} aria-hidden="true" />
              <span>Registrar trade</span>
            </button>
            <Link href="/terminal" className="btn-quiet">
              <TerminalIcon size={14} className="text-cool" aria-hidden="true" />
              <span>Terminal en vivo</span>
            </Link>
            <button
              type="button"
              onClick={() => setIsSettingsOpen(true)}
              className="btn-quiet"
            >
              <Pencil size={13} aria-hidden="true" />
              <span>Editar capital base</span>
            </button>
          </div>
        </div>

        <div className="lg:col-span-5 p-6 bg-paper-3 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-muted">Equity actual</span>
            <span className={`chip measured ${isPnlPositive ? 'chip-ok' : 'chip-bad'}`}>
              {isPnlPositive ? '+' : ''}
              {returnPercentage}%
            </span>
          </div>

          {loading ? (
            <Skeleton className="h-10 w-44" />
          ) : (
            <p className="reading-lg text-3xl sm:text-4xl text-ink">
              ${Number(stats.currentBalance).toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-rule text-xs">
            <span className="text-muted">
              Capital base{' '}
              <span className="measured text-ink-2">
                ${Number(stats.initialBalance).toLocaleString()}
              </span>
            </span>
            {stats.totalFrozenLoss && Number(stats.totalFrozenLoss) > 0 && (
              <span className="chip chip-accent measured">
                <Clock size={11} aria-hidden="true" /> -${stats.totalFrozenLoss} ({stats.managingCount} en gestión)
              </span>
            )}
          </div>
        </div>
      </div>

      {/* JOINED 4-METRIC INSTRUMENT ROW */}
      {loading ? (
        <div className="console-panels grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <KpiCardSkeleton key={i} />
          ))}
        </div>
      ) : (
        <div className="console-panels grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          <div className={`p-5 ${isPnlPositive ? 'row-ok' : 'row-bad'}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">PnL neto</span>
              <span className={`chip measured ${isPnlPositive ? 'chip-ok' : 'chip-bad'}`}>
                {isPnlPositive ? '+' : ''}
                {returnPercentage}%
              </span>
            </div>
            <p className={`reading-lg text-2xl sm:text-3xl mt-2 ${isPnlPositive ? 'text-ok' : 'text-bad'}`}>
              {isPnlPositive ? '+' : ''}$
              {Number(stats.netPnL).toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </p>
            <p className="text-xs text-muted mt-2">Resultado neto acumulado</p>
          </div>

          <div className="p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Ratio de acierto</span>
              <span className={`chip ${winRateNum >= 50 ? 'chip-ok' : 'chip-accent'}`}>
                {winRateNum >= 50 ? 'Sólido' : 'En ajuste'}
              </span>
            </div>
            <p className="reading-lg text-2xl sm:text-3xl text-ink mt-2">{stats.winRate}%</p>
            <div className="w-full h-1.5 bg-paper-3 mt-3 overflow-hidden flex">
              <div
                style={{ width: `${Math.min(100, Math.max(0, winRateNum))}%` }}
                className="bg-ok"
              />
              <div
                style={{ width: `${Math.min(100, Math.max(0, 100 - winRateNum))}%` }}
                className="bg-bad"
              />
            </div>
          </div>

          <div className="p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Profit Factor</span>
              <span
                className={`chip ${
                  profitFactorNum >= 2.0
                    ? 'chip-ok'
                    : profitFactorNum >= 1.2
                      ? 'chip-cool'
                      : ''
                }`}
              >
                {profitFactorNum >= 2.0 ? 'Excelente' : profitFactorNum >= 1.2 ? 'Rentable' : 'Bajo'}
              </span>
            </div>
            <p className="reading-lg text-2xl sm:text-3xl text-ink mt-2">{stats.profitFactor}</p>
            <p className="text-xs text-muted mt-2">Ganancias brutas sobre pérdidas</p>
          </div>

          <div className="p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Operaciones</span>
              <span className="chip measured">{daysRange > 0 ? `${daysRange}D` : 'Histórico'}</span>
            </div>
            <p className="reading-lg text-2xl sm:text-3xl text-ink mt-2">{stats.totalTrades}</p>
            <p className="text-xs text-muted mt-2">Total computado en esta cuenta</p>
          </div>
        </div>
      )}

      {/* CHARTS ROW (Joined 2:1 hairline panels) */}
      <div className="console-panels grid-cols-1 lg:grid-cols-12">
        <div className="lg:col-span-8 p-5 flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="text-base font-medium text-ink">Curva de crecimiento del capital</h2>
              <p className="text-xs text-muted mt-0.5">
                Evolución cronológica del saldo tras cada cierre
              </p>
            </div>
            <div className="flex gap-1 bg-paper-3 p-1 rounded-pill border border-rule">
              {[
                { label: '7D', val: 7 },
                { label: '30D', val: 30 },
                { label: '90D', val: 90 },
                { label: 'Todo', val: 0 },
              ].map((r) => (
                <button
                  key={r.label}
                  type="button"
                  onClick={() => setDaysRange(r.val)}
                  className={`text-xs measured px-2.5 py-1 rounded-chip border cursor-pointer transition-colors ${
                    daysRange === r.val
                      ? 'bg-cool-soft border-cool text-cool'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 min-h-[320px]">
            {loading ? (
              <Skeleton className="h-[320px] w-full" />
            ) : stats.chartData.length > 0 ? (
              <GrowthChart data={stats.chartData} />
            ) : (
              <div className="h-full min-h-[300px] flex flex-col items-center justify-center text-muted border border-dashed border-rule rounded-pill p-8 text-center space-y-1.5">
                <p className="text-sm font-medium text-ink">
                  Sin datos suficientes para proyectar la curva
                </p>
                <p className="text-xs text-muted">
                  Registra tus operaciones cerradas para visualizar la evolución del capital.
                </p>
              </div>
            )}
          </div>
        </div>

        <div className="lg:col-span-4 p-5 flex flex-col">
          <div className="mb-4">
            <h2 className="text-base font-medium text-ink">Fuente de ganancias</h2>
            <p className="text-xs text-muted mt-0.5">Beneficio agrupado por estrategia</p>
          </div>
          <div className="flex-1 min-h-[300px]">
            {loading ? (
              <Skeleton className="h-[300px] w-full" />
            ) : (
              <StrategyDonut data={strategyData} />
            )}
          </div>
        </div>
      </div>

      {/* COSTOS REALES Y EFECTIVIDAD POR RECOMPRAS */}
      <div className="console-panel overflow-hidden">
        <div className="px-5 py-4 border-b border-rule flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-medium text-ink">
              Costos reales y efectividad por recompras
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Comisiones y funding capturados desde Binance junto al rendimiento por nivel de defensa
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="chip">
              Drawdown máx. <strong className="measured font-normal text-bad">{stats.maxDrawdown || '0.00'}%</strong>
            </span>
            <span className="chip">
              Comisiones <strong className="measured font-normal text-accent">${stats.totalCommission || '0.00'}</strong>
            </span>
            <span className="chip">
              Funding <strong className="measured font-normal text-cool">${stats.totalFundingFee || '0.00'}</strong>
            </span>
          </div>
        </div>

        {stats.rebuyBreakdown && stats.rebuyBreakdown.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-rule bg-paper-3">
            {stats.rebuyBreakdown.map((b) => (
              <div key={b.label} className="p-4 space-y-1.5">
                <span className="text-xs font-medium text-muted">{b.label}</span>
                <div className="flex items-baseline justify-between">
                  <span className="measured text-lg text-ink">{b.total} ops</span>
                  <span className={`measured text-xs ${b.pnl >= 0 ? 'text-ok' : 'text-bad'}`}>
                    {b.pnl >= 0 ? '+' : ''}${b.pnl.toFixed(2)}
                  </span>
                </div>
                <p className="measured text-xs text-muted">Win rate {b.winRate}%</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* HEDGE ANALYTICS */}
      <HedgeAnalytics
        data={hedgeData}
        loading={loading}
        accountName={selectedAccount.name}
        userId={user?.id}
        accountId={selectedAccount.id}
        stats={stats}
      />

      {/* CALENDAR */}
      <div>
        {loading ? (
          <Skeleton className="h-[360px] w-full" />
        ) : (
          <PnLCalendar data={calendarData} />
        )}
      </div>

      {user && selectedAccount && (
        <SettingsModal
          userId={user.id}
          accountId={selectedAccount.id}
          isOpen={isSettingsOpen}
          onClose={() => {
            setIsSettingsOpen(false);
            void loadData(user.id, selectedAccount.id, daysRange);
          }}
          currentInitialBalance={stats.initialBalance}
        />
      )}

      {user && selectedAccount && (
        <TradeModal
          userId={user.id}
          accountId={selectedAccount.id}
          isOpen={isTradeModalOpen}
          onClose={() => {
            setIsTradeModalOpen(false);
            void loadData(user.id, selectedAccount.id, daysRange);
          }}
        />
      )}
    </div>
  );
}
