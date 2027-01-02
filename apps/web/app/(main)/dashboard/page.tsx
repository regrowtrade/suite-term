// app/(main)/dashboard/page.tsx
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { useAccount } from '@/app/context/AccountContext';
import { getStats, getStrategyStats, getHedgeStats } from '@/app/actions';
import { balanceBefore, dailySessions, localDay } from '@/app/lib/capital';
import Link from 'next/link';
import { ArrowDownUp, Clock, Plus, Terminal as TerminalIcon } from 'lucide-react';
import { GrowthChart } from '@/components/GrowthChart';
import { CapitalHistory, MovementDialog, money, percent, type DashboardStats } from '@/components/Capital';
import { PnLCalendar } from '@/components/PnLCalendar';
import { StrategyDonut } from '@/components/StrategyDonut';
import { HedgeAnalytics } from '@/components/HedgeAnalytics';
import { TradeModal } from '@/components/TradeModal';
import { KpiCardSkeleton, Skeleton } from '@/components/ui/Skeleton';

interface StrategyRow {
  name: string;
  value: number;
}

export default function DashboardPage() {
  const { user } = useAuth();
  const { selectedAccount, isLoading: isAccountLoading, syncCapital } = useAccount();
  const accountId = selectedAccount?.id;
  const userId = user?.id;
  const request = useRef(0);

  const [loading, setLoading] = useState(true);
  const [daysRange, setDaysRange] = useState<number>(0);
  const [movementAccount, setMovementAccount] = useState<number | null>(null);
  const [isTradeModalOpen, setIsTradeModalOpen] = useState(false);

  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [failed, setFailed] = useState(false);
  const [strategyData, setStrategyData] = useState<StrategyRow[]>([]);
  const [hedgeData, setHedgeData] = useState<Parameters<typeof HedgeAnalytics>[0]['data']>(null);

  const loadData = useCallback(
    async (userId: string, accountId: number, range: number) => {
      const key = ++request.current;
      setLoading(true);
      setFailed(false);
      try {
        const [statsRes, strategyRes, hedgeRes] = await Promise.all([
          getStats(userId, accountId, range || undefined),
          getStrategyStats(userId, accountId),
          getHedgeStats(userId, accountId),
        ]);
        if (key !== request.current) return;
        if (!statsRes.data) throw new Error('Sin datos');
        setStats(statsRes.data);
        syncCapital(accountId, statsRes.data.currentBalance, {
          capitalVersion: statsRes.data.version,
          initialBalance: statsRes.data.initialBalance,
          targetBalance: statsRes.data.target,
        });
        setStrategyData(strategyRes.data ?? []);
        setHedgeData(hedgeRes.data as Parameters<typeof HedgeAnalytics>[0]['data']);
      } catch {
        if (key === request.current) setFailed(true);
      } finally {
        if (key === request.current) setLoading(false);
      }
    },
    [syncCapital]
  );

  useEffect(() => {
    if (userId && accountId) {
      queueMicrotask(() => {
        void loadData(userId, accountId, daysRange);
      });
    }
  }, [userId, accountId, daysRange, loadData]);

  if (failed && userId && accountId) return <div role="alert" className="console-panel p-5">
    No se pudo cargar el saldo. <button className="btn-quiet" onClick={() => void loadData(userId, accountId, daysRange)}>Reintentar</button>
  </div>;
  if (isAccountLoading || !selectedAccount || !userId || !stats || stats.accountId !== accountId) {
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

  const isPnlPositive = Number(stats.netPnL) >= 0;
  const winRateNum = Number(stats.winRate);
  const profitFactorNum = Number(stats.profitFactor);
  const initial = Number(stats.initialBalance);
  const today = new Date();
  const dayStart = today.setHours(0, 0, 0, 0);
  const opening = balanceBefore(stats.events, initial, dayStart);
  const sessions = dailySessions(initial, stats.events);
  const session = sessions.find(d => d.date === localDay(dayStart));
  const reload = () => void loadData(userId, selectedAccount.id, daysRange);
  const periodLabel = daysRange ? `Últimos ${daysRange} días` : 'Histórico';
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
              Cuenta #{selectedAccount.id} · Capital inicial {money(initial)} · Apertura de hoy {money(opening)}
            </p>
            {session?.traded && <p className="text-xs text-ink-2">
              Hoy · PnL {money(session.pnl)} · Rendimiento {percent(session.returnPct)}
            </p>}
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
              disabled={loading}
              onClick={() => setMovementAccount(selectedAccount.id)}
              className="btn-quiet"
            >
              <ArrowDownUp size={14} aria-hidden="true" />
              <span>Movimientos de capital</span>
            </button>
          </div>
        </div>

        <div className="lg:col-span-5 p-6 bg-paper-3 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-muted">Saldo realizado actual · USD</span>
            <span className="chip">{periodLabel}</span>
          </div>

          {loading ? (
            <Skeleton className="h-10 w-44" />
          ) : (
            <p className="reading-lg text-3xl sm:text-4xl text-ink">
              {money(+stats.currentBalance)}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-rule text-xs">
            <span className="text-muted">
              Depósitos <span className="measured text-ink-2">{money(stats.deposits)}</span>
            </span>
            <span className="text-muted">Retiros <span className="measured text-ink-2">{money(stats.withdrawals)}</span></span>
            {stats.target && <span>Objetivo {money(+stats.target)} · Diferencia {money(+stats.currentBalance - +stats.target)}</span>}
            {stats.totalFrozenLoss && Number(stats.totalFrozenLoss) > 0 && (
              <span className="chip chip-accent measured">
                <Clock size={11} aria-hidden="true" /> Equity estimado {money(+stats.estimatedEquity)} · {money(-Number(stats.totalFrozenLoss))} ({stats.managingCount} en gestión)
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
              <span className={`chip measured ${stats.returnPct === null ? '' : stats.returnPct >= 0 ? 'chip-ok' : 'chip-bad'}`}>
                TWR {percent(stats.returnPct)}
              </span>
            </div>
            <p className={`reading-lg text-2xl sm:text-3xl mt-2 ${isPnlPositive ? 'text-ok' : 'text-bad'}`}>
              {isPnlPositive ? '+' : ''}{money(+stats.netPnL)}
            </p>
            <p className="text-xs text-muted mt-2">{periodLabel} · Apertura {money(stats.opening)}</p>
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
                  !stats.losses
                    ? ''
                    : profitFactorNum >= 2.0
                    ? 'chip-ok'
                    : profitFactorNum >= 1.2
                      ? 'chip-cool'
                      : ''
                }`}
              >
                {!stats.losses ? (stats.wins ? 'Sin pérdidas' : 'Sin resultado') : profitFactorNum >= 2.0 ? 'Excelente' : profitFactorNum >= 1.2 ? 'Rentable' : 'Bajo'}
              </span>
            </div>
            <p className="reading-lg text-2xl sm:text-3xl text-ink mt-2">
              {stats.profitFactor}
            </p>
            <p className="text-xs text-muted mt-2">Ganancias brutas sobre pérdidas</p>
          </div>

          <div className="p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Operaciones</span>
              <span className="chip measured">{daysRange > 0 ? `${daysRange}D` : 'Histórico'}</span>
            </div>
            <p className="reading-lg text-2xl sm:text-3xl text-ink mt-2">{stats.totalTrades}</p>
            <p className="text-xs text-muted mt-2">Cierres del período</p>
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
                Rentabilidad y drawdown sobre cierres realizados. Se excluye el PnL flotante.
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
            ) : stats.chartData.length > 1 ? (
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
            <p className="text-xs text-muted mt-0.5">Beneficio histórico por estrategia</p>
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
              Drawdown máx. <strong className="measured font-normal text-bad">{stats.maxDrawdown === null ? '—' : `${stats.maxDrawdown}%`}</strong>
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

      <CapitalHistory key={stats.accountId} stats={stats} onSaved={reload} />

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
          <PnLCalendar data={sessions} initial={initial} events={stats.events}
            firstMonth={localDay(Math.min(stats.createdAt?.getTime() ?? dayStart, stats.events[0]?.at ?? dayStart)).slice(0, 7)}
            accountId={selectedAccount.id} />
        )}
      </div>

      {movementAccount === selectedAccount.id && (
        <MovementDialog stats={stats} name={selectedAccount.name} onClose={() => setMovementAccount(null)} onSaved={reload} />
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
