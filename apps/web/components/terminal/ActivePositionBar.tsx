'use client';

import { memo } from 'react';
import { Layers, ShieldAlert, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { manualStopStatus, type PositionGroup, type SafetyTarget } from '@/app/lib/engineClient';
import type { WorkspaceTab } from './LivePositionsPanel';
import {
  formatLeverage,
  formatPercentage,
  formatPnL,
  formatPrice,
  formatQuantity,
  useNumberLocale,
} from '@/app/lib/financialFormatters';

interface ActivePositionBarProps {
  symbol: string;
  position: PositionGroup | null;
  allPositions: PositionGroup[];
  livePrice: number | null;
  verified: boolean;
  dryRun: boolean;
  onCloseTarget: (target: SafetyTarget) => void;
  onSelectSymbol: (symbol: string) => void;
  onManageTab: (symbol: string, tab: WorkspaceTab) => void;
  onShowDetails: () => void;
}

const PHASE_SHORT: Record<PositionGroup['phase'], { label: string; cls: string }> = {
  PROTECTED: { label: 'Protegida', cls: 'chip-ok' },
  HEDGED: { label: 'Dos patas', cls: 'chip-accent' },
  DISMANTLING: { label: 'Desmonte', cls: 'chip-cool' },
  REVIEW: { label: 'Revisión', cls: 'chip-accent' },
  UNPROTECTED: { label: 'Sin proteger', cls: 'chip-bad' },
  PENDING_ENTRY: { label: 'Pendiente', cls: 'chip-cool' },
};

export const ActivePositionBar = memo(function ActivePositionBar({
  symbol,
  position,
  allPositions,
  livePrice,
  verified,
  dryRun,
  onCloseTarget,
  onSelectSymbol,
  onManageTab,
  onShowDetails,
}: ActivePositionBarProps) {
  const [localeMode] = useNumberLocale();
  const hasPosition = Boolean(position && (position.long || position.short));

  if (!hasPosition) {
    const others = allPositions.filter((p) => (p.long || p.short) && p.symbol !== symbol);
    if (others.length === 0) return null;
    return (
      <div
        className="active-position-bar"
        role="region"
        aria-label="Resumen rápido de otras posiciones abiertas"
      >
        <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 w-full text-[11px]">
          <span className="text-muted shrink-0">
            Otras posiciones ({others.length}):
          </span>
          {others.slice(0, 6).map((p) => {
            const sideTag = p.long && p.short ? 'L+S' : p.long ? 'LONG' : 'SHORT';
            const sideCls = p.long && p.short ? 'text-accent' : p.long ? 'text-ok' : 'text-bad';
            const pnlCls = p.unrealizedProfit > 0 ? 'text-ok' : p.unrealizedProfit < 0 ? 'text-bad' : 'text-muted';
            return (
              <button
                key={p.symbol}
                type="button"
                onClick={() => onSelectSymbol(p.symbol)}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-chip border border-rule bg-paper-3 hover:border-cool cursor-pointer shrink-0 transition-colors"
                title={`Ver ${p.symbol} y gestionar su posición`}
              >
                <span className="measured font-medium text-ink">{p.symbol.replace(/USDT$/, '')}</span>
                <span className={`measured text-[10px] ${sideCls}`}>{sideTag}</span>
                <span className={`measured ${pnlCls}`}>
                  {verified ? formatPnL(p.unrealizedProfit, { digits: 2, mode: localeMode }) : '—'}
                </span>
              </button>
            );
          })}
          {others.length > 6 && (
            <button
              type="button"
              onClick={onShowDetails}
              className="text-cool hover:underline cursor-pointer shrink-0 px-1"
            >
              +{others.length - 6} más
            </button>
          )}
        </div>
      </div>
    );
  }

  const pos = position!;
  const twoLegs = Boolean(pos.long && pos.short);
  const stop = manualStopStatus(pos);
  const full = stop==='full';
  const meta = stop
    ? {label:full?'SL activo':stop==='partial'?'SL parcial':'Revisar SL', cls:full?'chip-ok':'chip-accent'} : PHASE_SHORT[pos.phase];
  const pnl = pos.unrealizedProfit;
  const pnlCls = pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-ink';
  const refPrice = livePrice ?? pos.markPrice;
  const triggerPrice = pos.protection?.trigger_price ?? null;
  const triggerDistPct = triggerPrice && refPrice && refPrice > 0
    ? ((triggerPrice - refPrice) / refPrice) * 100
    : null;

  if (twoLegs && pos.long && pos.short) {
    return (
      <div
        className="active-position-bar active-position-bar-hedged"
        role="region"
        aria-label={`Posición cubierta activa en ${pos.symbol}`}
        data-testid="active-position-bar"
      >
        <div className="flex flex-nowrap items-center justify-between gap-2 w-full text-[11px] overflow-x-auto terminal-scroll">
          <div className="flex flex-nowrap items-center gap-1.5 min-w-0 shrink-0">
            <span className="measured font-medium text-ink whitespace-nowrap">{pos.symbol}</span>
            <span className="chip chip-accent whitespace-nowrap">Dos patas</span>

            <span className="inline-flex items-center gap-1 rounded-chip border border-rule bg-paper-3 px-1.5 py-0.5 whitespace-nowrap">
              <span className="text-ok font-medium">L</span>
              <span className="measured text-ink">{formatQuantity(pos.long.amount, { mode: localeMode })}</span>
              <span className={`measured ${pos.long.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                {verified ? formatPnL(pos.long.unrealizedProfit, { digits: 2, mode: localeMode }) : '—'}
              </span>
              <button
                type="button"
                disabled={!verified}
                onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: 'LONG', percent: 50 })}
                className="text-cool hover:underline cursor-pointer disabled:opacity-50"
                aria-label={`Revisar reducción individual LONG ${pos.symbol}`}
              >
                Red.
              </button>
            </span>

            <span className="inline-flex items-center gap-1 rounded-chip border border-rule bg-paper-3 px-1.5 py-0.5 whitespace-nowrap">
              <span className="text-bad font-medium">S</span>
              <span className="measured text-ink">{formatQuantity(pos.short.amount, { mode: localeMode })}</span>
              <span className={`measured ${pos.short.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                {verified ? formatPnL(pos.short.unrealizedProfit, { digits: 2, mode: localeMode }) : '—'}
              </span>
              <button
                type="button"
                disabled={!verified}
                onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: 'SHORT', percent: 50 })}
                className="text-cool hover:underline cursor-pointer disabled:opacity-50"
                aria-label={`Revisar reducción individual SHORT ${pos.symbol}`}
              >
                Red.
              </button>
            </span>

            <span className="text-muted whitespace-nowrap">
              Neto{' '}
              <b className={`measured font-medium ${pnlCls}`}>
                {verified ? formatPnL(pnl, { digits: 2, mode: localeMode }) : '—'}
              </b>
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onManageTab(pos.symbol, 'hedge')}
              className="btn-quiet min-h-6 px-2 text-[11px] whitespace-nowrap"
              title="Gestionar cobertura"
            >
              <Layers size={11} aria-hidden="true" /> Cobertura
            </button>
            <button
              type="button"
              disabled={!verified}
              onClick={() => onCloseTarget({ scope: 'SYMBOL', symbol: pos.symbol })}
              className="btn-danger min-h-6 px-2 text-[11px] whitespace-nowrap"
              title="Revisar cierre de ambas patas"
            >
              Cerrar ambas
            </button>
          </div>
        </div>
      </div>
    );
  }

  const leg = (pos.long ?? pos.short)!;
  const isLong = leg.side === 'LONG';

  return (
    <div
      className="active-position-bar"
      role="region"
      aria-label={`Posición activa en ${pos.symbol}`}
      data-testid="active-position-bar"
    >
      <div className="flex flex-nowrap items-center justify-between gap-2 w-full text-[11px] overflow-x-auto terminal-scroll">
        {/* Información prioritaria: Símbolo, Dirección, Apalancamiento, Cantidad/Promedio, PnL, Protección y Gatillo */}
        <div className="flex flex-nowrap items-center gap-1.5 min-w-0 shrink-0">
          <span className="measured font-medium text-ink">{pos.symbol}</span>
          <span className={`chip ${isLong ? 'chip-ok' : 'chip-bad'}`}>
            {leg.side} {pos.leverage ? formatLeverage(pos.leverage) : ''}
          </span>
          <span className="hidden lg:inline measured text-ink-2">
            {formatQuantity(leg.amount, { mode: localeMode })} @ {formatPrice(leg.entryPrice, { mode: localeMode })}
          </span>
          <span className={`measured font-medium ${pnlCls}`}>
            {verified ? formatPnL(pnl, { digits: 2, unit: 'USDT', mode: localeMode }) : 'Sin verificar'}
          </span>
          <span className={`chip ${verified ? meta.cls : 'chip-accent'} inline-flex items-center gap-1`}>
            {pos.phase === 'PROTECTED' || full
              ? <ShieldCheck size={11} aria-hidden="true" />
              : pos.phase === 'UNPROTECTED' || pos.phase === 'REVIEW'
                ? <ShieldAlert size={11} aria-hidden="true" />
                : null}
            {verified ? (dryRun && pos.phase === 'PROTECTED' ? 'Protegida sim.' : meta.label) : 'Sin verificar'}
          </span>
          {triggerPrice != null && (
            <span
              className="hidden xl:inline text-muted measured"
              title={`Gatillo registrado: ${formatPrice(triggerPrice, { mode: localeMode })}`}
            >
              Gatillo {formatPrice(triggerPrice, { mode: localeMode })}
              {triggerDistPct != null && ` (${formatPercentage(triggerDistPct, { digits: 2, signed: true, mode: localeMode })})`}
            </span>
          )}
        </div>

        {/* Acciones de reducción segura (todas abren revisión en SafetyCenter, nunca ejecutan directo) */}
        <div className="flex items-center gap-1 shrink-0" role="group" aria-label={`Revisar reducción de ${pos.symbol}`}>
          {([25, 50, 75, 100] as const).map((pct) => (
            <button
              key={pct}
              type="button"
              disabled={!verified}
              onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: leg.side, percent: pct })}
              aria-label={`Revisar cierre ${pct}% ${leg.side} ${pos.symbol} desde barra activa`}
              className={`min-h-6 px-1.5 rounded-chip border measured text-[11px] cursor-pointer disabled:opacity-50 transition-colors ${
                pct === 100
                  ? 'border-bad bg-bad-soft text-bad hover:opacity-90'
                  : 'border-rule bg-paper-3 text-ink-2 hover:border-cool hover:text-ink'
              }`}
            >
              {pct}%
            </button>
          ))}
          <button
            type="button"
            disabled={!verified}
            onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: leg.side })}
            className="hidden sm:inline-flex min-h-6 px-1.5 rounded-chip border border-rule bg-paper-3 text-muted hover:text-ink hover:border-rule-2 cursor-pointer disabled:opacity-50"
            title="Revisar cierre por cantidad personalizada"
          >
            Otra
          </button>
          <button
            type="button"
            onClick={onShowDetails}
            className="inline-flex items-center gap-1 min-h-6 px-1.5 rounded-chip border border-rule bg-paper-3 text-cool hover:border-cool cursor-pointer"
            title="Ver detalles completos en tabla de posiciones"
          >
            <SlidersHorizontal size={11} aria-hidden="true" />
            <span className="hidden 2xl:inline">Detalles</span>
          </button>
        </div>
      </div>
    </div>
  );
});
