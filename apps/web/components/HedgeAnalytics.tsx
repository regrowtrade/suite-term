// components/HedgeAnalytics.tsx
'use client';

import { useState } from 'react';
import {
  Layers,
  Clock,
  Download,
  Loader2,
  FileSpreadsheet,
} from 'lucide-react';
import { getTrades } from '@/app/actions';
import { exportStatisticsCSV, exportStatisticsExcel, TradeExportItem } from '@/app/lib/exportCsv';
import { KpiCardSkeleton, Skeleton } from '@/components/ui/Skeleton';

interface HedgeData {
  totalHedgeTrades: number;
  notTriggeredCount: number;
  notTriggeredRate: string;
  notTriggeredPnl?: string;
  triggeredCount: number;
  triggeredRate: string;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  managingCount?: number;
  managingRate?: string;
  winRate: string;
  lossRate: string;
  breakevenRate: string;
  totalHedgePnl: string;
  totalHedgeWinsPnl: string;
  totalHedgeLossesPnl: string;
  totalManagingFrozenLoss?: string;
  avgRiskPercent: string;
  initialAvgRiskPercent?: string;
}

interface HedgeAnalyticsProps {
  data: HedgeData | null;
  loading?: boolean;
  accountName?: string;
  userId?: string;
  accountId?: number;
  stats?: {
    netPnL: string;
    winRate: string;
    profitFactor: string;
    totalTrades: number;
    currentBalance: string;
    initialBalance: string;
  } | null;
}

export function HedgeAnalytics({
  data,
  loading,
  accountName = 'Cuenta Principal',
  userId,
  accountId,
  stats,
}: HedgeAnalyticsProps) {
  const [isExporting, setIsExporting] = useState(false);

  async function handleDownloadExcel() {
    if (!data || isExporting) return;
    setIsExporting(true);
    try {
      let tradesList: TradeExportItem[] = [];
      if (userId && accountId) {
        const res = await getTrades(userId, accountId);
        if (res.success && res.data) {
          tradesList = res.data;
        }
      }
      await exportStatisticsExcel({
        accountName,
        stats: stats || null,
        hedgeData: data,
        trades: tradesList,
      });
    } catch (err) {
      console.error('Error exporting Excel from HedgeAnalytics:', err);
      exportStatisticsCSV({
        accountName,
        stats: stats || null,
        hedgeData: data,
        trades: [],
      });
    } finally {
      setIsExporting(false);
    }
  }

  async function handleDownloadCSV() {
    if (!data || isExporting) return;
    setIsExporting(true);
    try {
      let tradesList: TradeExportItem[] = [];
      if (userId && accountId) {
        const res = await getTrades(userId, accountId);
        if (res.success && res.data) {
          tradesList = res.data;
        }
      }
      exportStatisticsCSV({
        accountName,
        stats: stats || null,
        hedgeData: data,
        trades: tradesList,
      });
    } catch (err) {
      console.error('Error exporting CSV from HedgeAnalytics:', err);
      exportStatisticsCSV({
        accountName,
        stats: stats || null,
        hedgeData: data,
        trades: [],
      });
    } finally {
      setIsExporting(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-14 w-full" />
        <div className="console-panels grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <KpiCardSkeleton key={i} />
          ))}
        </div>
      </div>
    );
  }

  if (!data || data.totalHedgeTrades === 0) {
    return (
      <div className="console-panel p-8 text-center space-y-2">
        <Layers size={20} className="text-cool mx-auto" aria-hidden="true" />
        <h2 className="text-base font-medium text-ink">Hedge Risk Desk</h2>
        <p className="text-xs text-muted max-w-lg mx-auto leading-relaxed">
          Aún no hay operaciones registradas con Modo Cobertura activado. Al activar cobertura al registrar o editar una operación, este panel calcula la reducción de riesgo real y el resultado neto de tus protecciones.
        </p>
      </div>
    );
  }

  const netPnlNum = parseFloat(data.totalHedgePnl);
  const netPnlColor = netPnlNum > 0 ? 'text-ok' : netPnlNum < 0 ? 'text-bad' : 'text-muted';
  const noTriggerPnl = parseFloat(data.notTriggeredPnl || '0');

  return (
    <div className="console-panel overflow-hidden">
      {/* HEADER */}
      <div className="px-5 py-4 border-b border-rule flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-medium text-ink">Hedge Risk Desk</h2>
          <p className="text-xs text-muted mt-0.5">
            Efectividad de coberturas, contención de riesgo y PnL consolidado
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="chip">
            Total hedge <strong className="measured font-normal text-ink">{data.totalHedgeTrades}</strong>
          </span>
          <span
            className="chip chip-cool"
            title={
              data.initialAvgRiskPercent
                ? `Riesgo inicial ${data.initialAvgRiskPercent}% / efectivo ${data.avgRiskPercent}%`
                : undefined
            }
          >
            Riesgo real <strong className="measured font-normal">{data.avgRiskPercent}%</strong>
          </span>

          <button
            type="button"
            onClick={handleDownloadExcel}
            disabled={isExporting}
            className="btn-quiet min-h-[32px] px-3 text-xs"
            title="Descargar informe completo en Excel (.xlsx)"
          >
            {isExporting ? (
              <Loader2 size={13} className="animate-spin text-cool" aria-hidden="true" />
            ) : (
              <FileSpreadsheet size={13} className="text-ok" aria-hidden="true" />
            )}
            <span>{isExporting ? 'Exportando…' : 'Excel (.xlsx)'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadCSV}
            disabled={isExporting}
            className="btn-quiet min-h-[32px] px-2.5 text-xs"
            title="Descargar CSV plano"
          >
            <Download size={13} aria-hidden="true" />
            <span>CSV</span>
          </button>
        </div>
      </div>

      {/* 4 PIPELINE CELLS (Hairline divider grid, no nested cards) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-rule border-b border-rule bg-paper-2">
        <div className="p-4 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-cool">Sin cobertura</span>
            <span className="chip chip-cool measured">{data.notTriggeredRate}%</span>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="reading-lg text-2xl text-ink">{data.notTriggeredCount}</p>
            <span className={`measured text-xs ${noTriggerPnl >= 0 ? 'text-ok' : 'text-bad'}`}>
              {noTriggerPnl > 0 ? '+' : ''}${data.notTriggeredPnl || '0.00'}
            </span>
          </div>
          <p className="text-xs text-muted leading-snug">
            Directas al objetivo sin activar cobertura.
          </p>
        </div>

        <div className="p-4 space-y-1.5 row-ok">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-ok">Coberturas ganadas</span>
            <span className="chip chip-ok measured">{data.winRate}%</span>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="reading-lg text-2xl text-ink">{data.winCount}</p>
            <span className="measured text-xs text-ok">+${data.totalHedgeWinsPnl}</span>
          </div>
          <p className="text-xs text-muted leading-snug">
            Revertidas con cierre en beneficio neto.
          </p>
        </div>

        <div className="p-4 space-y-1.5 row-bad">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-bad">Coberturas perdidas</span>
            <span className="chip chip-bad measured">{data.lossRate}%</span>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="reading-lg text-2xl text-ink">{data.lossCount}</p>
            <span className="measured text-xs text-bad">-${data.totalHedgeLossesPnl}</span>
          </div>
          <p className="text-xs text-muted leading-snug">
            Cerradas con pérdida contenida y cuantificada.
          </p>
        </div>

        <div className="p-4 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-accent">Breakeven</span>
            <span className="chip chip-accent measured">{data.breakevenRate}%</span>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="reading-lg text-2xl text-ink">{data.breakevenCount}</p>
            <span className="measured text-xs text-muted">$0.00</span>
          </div>
          <p className="text-xs text-muted leading-snug">
            Cerradas en equilibrio exacto.
          </p>
        </div>
      </div>

      {/* CALLOUT EN GESTIÓN */}
      {data.managingCount && data.managingCount > 0 ? (
        <div className="px-5 py-3 bg-accent-soft border-b border-rule flex items-center justify-between flex-wrap gap-3 text-xs">
          <div className="flex items-center gap-2.5 text-ink">
            <Clock size={14} className="text-accent shrink-0" aria-hidden="true" />
            <span>
              <strong className="font-medium text-accent">
                {data.managingCount}{' '}
                {data.managingCount === 1 ? 'cobertura en gestión activa' : 'coberturas en gestión activa'}
              </strong>
              {' '}con{' '}
              <span className="measured text-bad">-${data.totalManagingFrozenLoss || '0.00'}</span>{' '}
              descontados como flotante pendiente.
            </span>
          </div>
          <span className="chip chip-accent measured">{data.managingRate}% activo</span>
        </div>
      ) : null}

      {/* PIPELINE BAR + NET HEDGE PNL */}
      <div className="grid grid-cols-1 md:grid-cols-12 divide-y md:divide-y-0 md:divide-x divide-rule bg-paper-3">
        <div className="md:col-span-8 p-5 space-y-2.5">
          <div className="flex justify-between text-xs text-muted">
            <span className="font-medium text-ink">Distribución del pipeline</span>
            <span className="measured">
              {data.triggeredCount} activadas ({data.triggeredRate}%) / {data.notTriggeredCount} sin activar
            </span>
          </div>

          <div className="w-full h-2.5 bg-paper overflow-hidden flex border border-rule">
            <div
              style={{ width: `${data.notTriggeredRate}%` }}
              className="bg-cool"
              title={`Sin cobertura: ${data.notTriggeredCount} (${data.notTriggeredRate}%)`}
            />
            {data.managingCount && data.managingCount > 0 ? (
              <div
                style={{ width: `${(data.managingCount / data.totalHedgeTrades) * 100}%` }}
                className="bg-accent"
                title={`En gestión: ${data.managingCount}`}
              />
            ) : null}
            <div
              style={{ width: `${(data.winCount / data.totalHedgeTrades) * 100}%` }}
              className="bg-ok"
              title={`Ganadas: ${data.winCount}`}
            />
            <div
              style={{ width: `${(data.breakevenCount / data.totalHedgeTrades) * 100}%` }}
              className="bg-ink-2"
              title={`Breakeven: ${data.breakevenCount}`}
            />
            <div
              style={{ width: `${(data.lossCount / data.totalHedgeTrades) * 100}%` }}
              className="bg-bad"
              title={`Perdidas: ${data.lossCount}`}
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted pt-1">
            <span className="chip chip-cool">Sin cobertura ({data.notTriggeredCount})</span>
            {data.managingCount && data.managingCount > 0 ? (
              <span className="chip chip-accent">En gestión ({data.managingCount})</span>
            ) : null}
            <span className="chip chip-ok">Ganadas ({data.winCount})</span>
            <span className="chip">BE ({data.breakevenCount})</span>
            <span className="chip chip-bad">Perdidas ({data.lossCount})</span>
          </div>
        </div>

        <div className="md:col-span-4 p-5 flex flex-col justify-center md:items-end">
          <span className="text-xs font-medium text-muted">PnL neto de coberturas</span>
          <span className={`reading-lg text-2xl mt-1 ${netPnlColor}`}>
            {netPnlNum > 0 ? '+' : ''}${data.totalHedgePnl}
          </span>
          <span className="text-xs text-muted mt-1">Resultado neto consolidado</span>
        </div>
      </div>
    </div>
  );
}
