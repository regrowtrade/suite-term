'use client';

import { useMemo, useState } from 'react';
import {
  Shield,
  Layers,
  Target,
  Trash2,
  StopCircle,
  Loader2,
  Clock,
  AlertTriangle,
  ArrowUpDown,
  Columns3,
} from 'lucide-react';
import { ExitStrategy, PositionGroup, SafetyTarget, engineApi } from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { amount } from './EntrySummary';
import { formatLeverage, formatPercentage, formatPnL, formatPrice, formatQuantity, useNumberLocale } from '@/app/lib/financialFormatters';

type PositionLeg = NonNullable<PositionGroup['long']>;

export type WorkspaceTab = 'entry' | 'protect' | 'hedge' | 'tp';

interface LivePositionsPanelProps {
  onCloseTarget: (target: SafetyTarget) => void;
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  onAction: (symbol: string, tab: WorkspaceTab) => void;
  embedded?: boolean;
}

const PHASE_META: Record<PositionGroup['phase'], { label: string; chipClass: string; order: number }> = {
  REVIEW: { label: 'Verificar exposición', chipClass: 'chip-accent', order: 0 },
  UNPROTECTED: { label: 'Sin proteger', chipClass: 'chip-bad', order: 1 },
  HEDGED: { label: 'Dos patas abiertas', chipClass: 'chip-accent', order: 2 },
  DISMANTLING: { label: 'Desmonte activo', chipClass: 'chip-cool', order: 3 },
  PENDING_ENTRY: { label: 'Entrada pendiente', chipClass: 'chip-cool', order: 4 },
  PROTECTED: { label: 'Cobertura confirmada', chipClass: 'chip-ok', order: 5 },
};

type PendingConfirm =
  | { type: 'cancel-protection'; symbol: string }
  | { type: 'abort-hedge'; symbol: string }
  | null;

type FilterMode = 'all' | 'long' | 'short' | 'hedged' | 'attention';
type SortKey = 'symbol' | 'pnl' | 'notional' | 'phase';
type ColumnKey = 'entry' | 'mark' | 'exposure' | 'liq' | 'protection';

const COL_STORAGE = 'regrow.terminal.posCols.v1';
const DEFAULT_COLS: Record<ColumnKey, boolean> = {
  entry: true,
  mark: true,
  exposure: true,
  liq: false,
  protection: true,
};
const COL_LABELS: Record<ColumnKey, string> = {
  entry: 'Entrada / Cant.',
  mark: 'Mark',
  exposure: 'Exposición B/N',
  liq: 'Liquidación',
  protection: 'Protección / TP',
};

function readColumns(): Record<ColumnKey, boolean> {
  if (typeof window === 'undefined') return DEFAULT_COLS;
  try {
    const raw = window.localStorage.getItem(COL_STORAGE);
    if (!raw) return DEFAULT_COLS;
    const parsed = JSON.parse(raw);
    return {
      entry: typeof parsed.entry === 'boolean' ? parsed.entry : DEFAULT_COLS.entry,
      mark: typeof parsed.mark === 'boolean' ? parsed.mark : DEFAULT_COLS.mark,
      exposure: typeof parsed.exposure === 'boolean' ? parsed.exposure : DEFAULT_COLS.exposure,
      liq: typeof parsed.liq === 'boolean' ? parsed.liq : DEFAULT_COLS.liq,
      protection: typeof parsed.protection === 'boolean' ? parsed.protection : DEFAULT_COLS.protection,
    };
  } catch {
    return DEFAULT_COLS;
  }
}

const exitLabels: Record<string, string> = {
  WAIT: 'En seguimiento',
  REBUY: 'Trailing inactivo por recompra',
  REARMED: 'Grid rearmado',
  RESTORE: 'Restaurando recompras pendientes',
  TRAIL_PAUSED: 'Trailing en pausa',
  TRAIL_CONFIRM: 'Verificando cobertura y retirando órdenes',
  TRAILING: 'Cobertura de trailing confirmada',
  BE: 'Esperando break even',
  BE_PAUSED: 'Descarga en pausa',
  DRAIN: 'Descarga en curso · grid suspendido',
  GRID: 'Rearmando grid',
  REVIEW: 'Revisión necesaria',
  SIZE_CHECK: 'Verificando cantidad',
  TP_WAIT: 'Descarga en pausa por TP',
};

function legExposure(pos: PositionGroup): { gross: number | null; net: number | null } {
  const legs = [pos.long, pos.short].filter((l): l is PositionLeg => l !== null);
  if (legs.length === 0) return { gross: null, net: null };
  if (legs.some((l) => typeof l.notional !== 'number' || !Number.isFinite(l.notional))) {
    return { gross: null, net: null };
  }
  const longNotional = pos.long ? Math.abs(pos.long.notional) : 0;
  const shortNotional = pos.short ? Math.abs(pos.short.notional) : 0;
  return {
    gross: longNotional + shortNotional,
    net: longNotional - shortNotional,
  };
}

function ExitStatus({ state }: { state: ExitStrategy }) {
  const attention = state.reason || state.pending;
  return (
    <div className="mt-1.5 space-y-1 border-t border-rule pt-1.5 text-xs leading-relaxed" aria-live="polite">
      <p className={attention ? 'text-accent' : 'text-cool'}>
        {exitLabels[state.phase] ?? state.phase}
        {state.trailing && !state.rebought && ' · Trailing asistido'}
        {state.unload && ' · Descarga BE'}
      </p>
      {state.target != null && (
        <p className="measured text-ink">Cobertura propuesta: {state.target_qty} @ {state.target}</p>
      )}
      {state.break_even != null && (
        <p className="measured text-ink">BE estimado: {state.break_even} · Por descargar: {state.remaining}</p>
      )}
      {state.reason && <p className="text-accent">{state.reason}</p>}
      {state.pending && (
        <p className="break-all text-accent">Orden sin confirmar: {state.pending.client_id}. Evita duplicarla.</p>
      )}
    </div>
  );
}

export function LivePositionsPanel({
  onCloseTarget,
  selectedSymbol,
  onSelectSymbol,
  onAction,
  embedded = false,
}: LivePositionsPanelProps) {
  const [localeMode] = useNumberLocale();
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const [busySymbol, setBusySymbol] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [hideOtherSymbols, setHideOtherSymbols] = useState(false);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('phase');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [cols, setCols] = useState<Record<ColumnKey, boolean>>(() => readColumns());
  const [colsMenuOpen, setColsMenuOpen] = useState(false);

  const positions = useMemo(() => snapshot?.positions || [], [snapshot?.positions]);
  const ctx = snapshot?.safety.context;
  const simulated = !!snapshot?.dry_run;
  const fresh = engineOnline && snapshot?.fresh;

  const toggleColumn = (key: ColumnKey) => {
    setCols((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        window.localStorage.setItem(COL_STORAGE, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(key);
      setSortDir(key === 'pnl' || key === 'notional' ? 'desc' : 'asc');
    }
  };

  const visiblePositions = useMemo(() => {
    const clean = query.trim().toUpperCase();
    const filtered = positions.filter((pos) => {
      if (hideOtherSymbols && pos.symbol !== selectedSymbol) return false;
      if (clean && !pos.symbol.includes(clean)) return false;
      if (filter === 'long') return !!pos.long && !pos.short;
      if (filter === 'short') return !!pos.short && !pos.long;
      if (filter === 'hedged') return !!(pos.long && pos.short);
      if (filter === 'attention') return pos.phase === 'REVIEW' || pos.phase === 'UNPROTECTED';
      return true;
    });
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sortBy === 'symbol') return a.symbol.localeCompare(b.symbol) * dir;
      if (sortBy === 'pnl') return ((a.unrealizedProfit ?? 0) - (b.unrealizedProfit ?? 0)) * dir;
      if (sortBy === 'notional') return ((legExposure(a).gross ?? -1) - (legExposure(b).gross ?? -1)) * dir;
      return (PHASE_META[a.phase].order - PHASE_META[b.phase].order) * dir;
    });
  }, [positions, query, filter, sortBy, sortDir, hideOtherSymbols, selectedSymbol]);

  async function executePendingConfirm() {
    if (!pendingConfirm) return;
    const { symbol, type } = pendingConfirm;
    setBusySymbol(symbol);
    setActionError(null);
    try {
      if (type === 'cancel-protection') {
        await engineApi.cancelProtection(symbol, ctx);
      } else if (type === 'abort-hedge') {
        const result = await engineApi.abortHedge(symbol, ctx);
        if (result.failures?.length) throw new Error(`Revisa estas órdenes: ${result.failures.join(', ')}`);
      }
      await refreshSnapshot();
      setPendingConfirm(null);
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : 'No se pudo completar la acción en Binance'
      );
      setPendingConfirm(null);
    } finally {
      setBusySymbol(null);
    }
  }

  async function handleCancelTp(symbol: string) {
    setBusySymbol(symbol);
    setActionError(null);
    try {
      await engineApi.cancelTp(symbol, ctx);
      await refreshSnapshot();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Error cancelando Auto-TP');
    } finally {
      setBusySymbol(null);
    }
  }

  return (
    <>
      <div className={embedded ? 'overflow-hidden' : 'console-panel overflow-hidden'}>
        <div className={`${embedded ? 'px-1 pb-2' : 'px-3 py-2.5 bg-paper-2'} border-b border-rule flex flex-wrap items-center justify-between gap-2`}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-ink">{simulated ? 'Posiciones simuladas' : 'Posiciones activas'}</h2>
            <span className="chip measured">{fresh ? snapshot.active_counts.positions : '—'}</span>
            {simulated && <span className="chip chip-accent">Cartera virtual</span>}
          </div>

          {positions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <div className="flex items-center gap-0.5 rounded-pill border border-rule bg-paper-3 p-0.5" role="group" aria-label="Filtrar posiciones">
                {(
                  [
                    ['all', 'Todas'],
                    ['long', 'LONG'],
                    ['short', 'SHORT'],
                    ['hedged', 'Dos patas'],
                    ['attention', 'Revisión'],
                  ] as [FilterMode, string][]
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={filter === id}
                    onClick={() => setFilter(id)}
                    className={`px-2 py-0.5 rounded-chip text-[11px] font-medium cursor-pointer ${
                      filter === id ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-2 cursor-pointer px-1.5 select-none">
                <input
                  type="checkbox"
                  checked={hideOtherSymbols}
                  onChange={(e) => setHideOtherSymbols(e.target.checked)}
                />
                <span>Ocultar otros símbolos</span>
              </label>
              <input
                type="search"
                aria-label="Filtrar posiciones por símbolo"
                placeholder="Filtrar par"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="console-input measured h-7 w-24 px-2 text-[11px]"
              />
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setColsMenuOpen((v) => !v)}
                  aria-expanded={colsMenuOpen}
                  aria-label="Configurar columnas de posiciones"
                  className="btn-quiet min-h-7 px-2 text-[11px]"
                >
                  <Columns3 size={12} aria-hidden="true" /> Columnas
                </button>
                {colsMenuOpen && (
                  <div className="absolute right-0 top-full mt-1 z-30 w-44 rounded-pill border border-rule-2 bg-paper-2 p-2 space-y-1">
                    {(Object.keys(COL_LABELS) as ColumnKey[]).map((key) => (
                      <label key={key} className="flex items-center gap-2 text-[11px] text-ink-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cols[key]}
                          onChange={() => toggleColumn(key)}
                        />
                        <span>{COL_LABELS[key]}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {actionError && (
          <div className="px-3 py-2 bg-bad-soft border-b border-bad text-xs text-bad flex items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
              {actionError}
            </span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="console-link text-xs cursor-pointer"
            >
              Ocultar
            </button>
          </div>
        )}

        {!fresh && !positions.length ? (
          <div className="p-6 text-center space-y-2">
            <p className="text-sm font-medium text-ink">Posiciones sin confirmar. Verifica Binance.</p>
            <p className="text-xs text-muted max-w-md mx-auto leading-relaxed">
              Inicia el motor con{' '}
              <code className="measured text-cool bg-paper-3 border border-rule px-1.5 py-0.5 rounded-chip">
                start-terminal.ps1
              </code>{' '}
              o desde{' '}
              <code className="measured text-cool bg-paper-3 border border-rule px-1.5 py-0.5 rounded-chip">
                services/engine
              </code>{' '}
              para monitorear Binance Futures en tiempo real.
            </p>
          </div>
        ) : positions.length === 0 ? (
          <div className="py-4 px-3 text-center space-y-1">
            <p className="text-xs font-medium text-ink">{simulated ? 'Sin posiciones simuladas' : 'Sin posiciones abiertas en Binance Futures'}</p>
            <p className="text-[11px] text-muted max-w-md mx-auto">
              {simulated
                ? 'Confirma una entrada en la boleta para abrir una posición virtual.'
                : 'Consulta los niveles y el riesgo en la boleta antes de confirmar.'}
            </p>
          </div>
        ) : visiblePositions.length === 0 ? (
          <p className="p-4 text-xs text-muted">Ninguna posición coincide con el filtro activo.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs" aria-label="Tabla de posiciones abiertas">
              <thead className="sticky top-0 z-10 bg-paper-3 border-b border-rule text-[11px] text-muted">
                <tr>
                  <th className="py-1.5 px-2.5 text-left font-medium">
                    <button type="button" onClick={() => toggleSort('symbol')} className="inline-flex items-center gap-1 cursor-pointer hover:text-ink">
                      Símbolo / Fase <ArrowUpDown size={11} aria-hidden="true" />
                    </button>
                  </th>
                  {cols.entry && <th className="py-1.5 px-2 text-left font-medium">Patas / Entrada</th>}
                  {cols.mark && <th className="py-1.5 px-2 text-right font-medium">Mark</th>}
                  {cols.exposure && (
                    <th className="py-1.5 px-2 text-right font-medium">
                      <button type="button" onClick={() => toggleSort('notional')} className="inline-flex items-center gap-1 cursor-pointer hover:text-ink">
                        Exposición B / N <ArrowUpDown size={11} aria-hidden="true" />
                      </button>
                    </th>
                  )}
                  {cols.liq && <th className="py-1.5 px-2 text-right font-medium">Liquidación</th>}
                  <th className="py-1.5 px-2 text-right font-medium">
                    <button type="button" onClick={() => toggleSort('pnl')} className="inline-flex items-center gap-1 cursor-pointer hover:text-ink">
                      PnL flotante <ArrowUpDown size={11} aria-hidden="true" />
                    </button>
                  </th>
                  {cols.protection && <th className="py-1.5 px-2 text-left font-medium">Protección / TP</th>}
                  <th className="py-1.5 px-2.5 text-right font-medium">Reducción y acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {visiblePositions.map((pos) => {
                  const meta = PHASE_META[pos.phase];
                  const isSelected = pos.symbol === selectedSymbol;
                  const pnl = pos.unrealizedProfit;
                  const isBusy = busySymbol === pos.symbol;
                  const exp = legExposure(pos);
                  const twoLegs = !!(pos.long && pos.short);
                  const hedgeSpread = twoLegs && pos.long && pos.short
                    ? (Math.abs(pos.long.entryPrice - pos.short.entryPrice) /
                        Math.max(pos.long.entryPrice, pos.short.entryPrice)) * 100
                    : null;
                  const filledOrders = pos.hedge?.filled_count ?? 0;
                  const totalOrders = pos.hedge?.order_ids.length ?? 0;

                  return (
                    <tr
                      key={pos.symbol}
                      onClick={() => onSelectSymbol(pos.symbol)}
                      className={`cursor-pointer border-l-2 align-top transition-colors ${
                        isSelected
                          ? 'border-l-cool bg-cool-soft/25'
                          : pnl > 0
                            ? 'border-l-transparent row-ok hover:bg-paper'
                            : pnl < 0
                              ? 'border-l-transparent row-bad hover:bg-paper'
                              : 'border-l-transparent bg-paper-2 hover:bg-paper'
                      }`}
                    >
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="measured text-sm text-ink font-medium">{pos.symbol}</span>
                          {pos.leverage && <span className="chip measured">{formatLeverage(pos.leverage)}</span>}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          <span className={`chip ${fresh ? meta.chipClass : 'chip-accent'}`}>
                            {fresh ? (simulated && pos.phase === 'PROTECTED' ? 'Cobertura simulada' : meta.label) : 'Último estado conocido'}
                          </span>
                          {twoLegs && hedgeSpread !== null && (
                            <span className="chip measured" title="Diferencia entre entradas LONG y SHORT">
                              Spread {formatPercentage(hedgeSpread, { digits: 2, mode: localeMode })}
                            </span>
                          )}
                        </div>
                      </td>

                      {cols.entry && (
                        <td className="py-2.5 px-2">
                          <div className="space-y-1">
                            {pos.long && (
                              <div className="flex items-center gap-2 whitespace-nowrap">
                                <span className="chip chip-ok">LONG</span>
                                <span className="measured text-ink">
                                  {formatQuantity(pos.long.amount, { mode: localeMode })} @ {formatPrice(pos.long.entryPrice, { mode: localeMode })}
                                </span>
                                {twoLegs && (
                                  <span className={`measured text-[11px] ${pos.long.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                                    ({formatPnL(pos.long.unrealizedProfit, { digits: 2, mode: localeMode })})
                                  </span>
                                )}
                              </div>
                            )}
                            {pos.short && (
                              <div className="flex items-center gap-2 whitespace-nowrap">
                                <span className="chip chip-bad">SHORT</span>
                                <span className="measured text-ink">
                                  {formatQuantity(pos.short.amount, { mode: localeMode })} @ {formatPrice(pos.short.entryPrice, { mode: localeMode })}
                                </span>
                                {twoLegs && (
                                  <span className={`measured text-[11px] ${pos.short.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                                    ({formatPnL(pos.short.unrealizedProfit, { digits: 2, mode: localeMode })})
                                  </span>
                                )}
                              </div>
                            )}
                            {!pos.long && !pos.short && <span className="text-muted">Sin posición abierta</span>}
                          </div>
                        </td>
                      )}

                      {cols.mark && (
                        <td className="py-2.5 px-2 text-right whitespace-nowrap measured text-ink-2">
                          {fresh && pos.markPrice != null ? formatPrice(pos.markPrice, { mode: localeMode }) : '—'}
                        </td>
                      )}

                      {cols.exposure && (
                        <td className="py-2.5 px-2 text-right whitespace-nowrap">
                          <div className="measured text-ink">
                            {fresh && exp.gross != null ? `${amount(exp.gross, 2)}` : '—'}
                          </div>
                          <div className="measured text-[11px] text-muted">
                            Neta {fresh && exp.net != null ? `${exp.net > 0 ? '+' : ''}${amount(exp.net, 2)}` : '—'}
                          </div>
                        </td>
                      )}

                      {cols.liq && (
                        <td className="py-2.5 px-2 text-right whitespace-nowrap measured text-muted">
                          {[pos.long, pos.short].filter((l): l is PositionLeg => !!l).map((l) => (
                            <div key={l.side}>
                              {l.side[0]}: {l.liquidationPrice != null && l.liquidationPrice > 0 ? amount(l.liquidationPrice, 4) : '—'}
                            </div>
                          ))}
                        </td>
                      )}

                      <td className="py-2.5 px-2 text-right whitespace-nowrap">
                        <span className={`measured text-sm ${pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-muted'}`}>
                          {fresh && (pos.long || pos.short) && Number.isFinite(pnl) ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : '—'}
                        </span>
                        {twoLegs && <div className="text-[10px] text-muted">Combinado L+S</div>}
                      </td>

                      {cols.protection && (
                        <td className="py-2.5 px-2 min-w-[160px]">
                          <div className="space-y-1 text-[11px] text-muted">
                            {pos.protection && (
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                                <span>Gatillo <strong className="measured font-normal text-accent">{pos.protection.trigger_price}</strong></span>
                                <span>Riesgo <strong className="measured font-normal text-ink">${pos.protection.risk_usd.toFixed(2)}</strong></span>
                                <span>Rec. <strong className="measured font-normal text-ink">{pos.protection.recompra_order_ids.length}</strong></span>
                              </div>
                            )}
                            {pos.tp && (
                              <span className="chip measured">
                                {(!fresh || !pos.tp.confirmed) && 'Sin confirmar: '}
                                TP {pos.tp.mode === 'clean' ? '1:1.5' : `${pos.tp.take_profit.toFixed(2)}%`}
                              </span>
                            )}
                            {pos.protection?.rearm_pending === 1 && (
                              <span className="text-accent inline-flex items-center gap-1">
                                <Clock size={11} className="animate-spin" aria-hidden="true" /> Ajuste manual pendiente
                              </span>
                            )}
                            {pos.protection?.exit_strategy && <ExitStatus state={pos.protection.exit_strategy} />}
                            {pos.protection && pos.protection.total_qty > (pos.long?.amount ?? pos.short?.amount ?? 0) && (
                              <p className="text-accent">
                                Cobertura {fresh && pos.protection.confirmed ? 'confirmada' : 'sin verificar'} de {pos.protection.total_qty}: supera la cantidad ejecutada.
                              </p>
                            )}
                            {pos.hedge && (
                              <div className="text-ink-2">
                                Cerrando <strong className="measured uppercase">{pos.hedge.lado}</strong> · Grilla <strong className="measured text-cool">{filledOrders}/{totalOrders}</strong> · SL <strong className={`measured ${fresh && pos.hedge.sl_confirmed ? 'text-ok' : 'text-accent'}`}>{pos.hedge.sl_price ?? 'N/A'}</strong>
                              </div>
                            )}
                          </div>
                        </td>
                      )}

                      <td className="py-2.5 px-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-col items-end gap-1.5">
                          {[pos.long, pos.short].map((leg) => leg && (
                            <div key={leg.side} className="flex flex-wrap items-center justify-end gap-1">
                              <span className="text-[11px] text-muted">Reducir {leg.side}</span>
                              {[25, 50, 75, 100].map((percent) => (
                                <button
                                  type="button"
                                  className={percent === 100 ? 'btn-danger min-h-7 px-2 text-[11px]' : 'btn-quiet min-h-7 px-2 text-[11px]'}
                                  key={percent}
                                  disabled={!engineOnline}
                                  aria-label={`Revisar cierre ${percent}% ${leg.side} ${pos.symbol}`}
                                  onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: leg.side, percent })}
                                >
                                  {percent}%
                                </button>
                              ))}
                              <button
                                type="button"
                                className="btn-quiet min-h-7 px-2 text-[11px]"
                                disabled={!engineOnline}
                                onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: leg.side })}
                              >
                                Otra cantidad
                              </button>
                            </div>
                          ))}
                          {twoLegs && (
                            <button
                              type="button"
                              className="btn-danger min-h-7 px-2 text-[11px]"
                              disabled={!engineOnline}
                              onClick={() => onCloseTarget({ scope: 'SYMBOL', symbol: pos.symbol })}
                            >
                              Revisar cierre de ambas patas
                            </button>
                          )}

                          {!simulated ? (
                            <fieldset disabled={!fresh} className="flex flex-wrap items-center justify-end gap-1 pt-1">
                              {pos.phase === 'UNPROTECTED' && (
                                <button type="button" onClick={() => onAction(pos.symbol, 'protect')} className="btn-quiet min-h-7 px-2 text-[11px]">
                                  <Shield size={12} aria-hidden="true" /> Proteger ahora
                                </button>
                              )}
                              {pos.phase === 'HEDGED' && (
                                <button type="button" onClick={() => onAction(pos.symbol, 'hedge')} className="btn-quiet min-h-7 px-2 text-[11px]">
                                  <Layers size={12} aria-hidden="true" /> Iniciar desmonte
                                </button>
                              )}
                              {(pos.phase === 'UNPROTECTED' || pos.phase === 'PROTECTED') && (
                                <button type="button" onClick={() => onAction(pos.symbol, 'tp')} className="btn-quiet min-h-7 px-2 text-[11px]">
                                  <Target size={12} className="text-cool" aria-hidden="true" /> Auto-TP
                                </button>
                              )}
                              {pos.tp && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleCancelTp(pos.symbol)}
                                  className="btn-quiet min-h-7 px-2 text-[11px] text-muted hover:text-bad"
                                >
                                  Quitar TP
                                </button>
                              )}
                              {pos.phase === 'PENDING_ENTRY' && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setPendingConfirm({ type: 'cancel-protection', symbol: pos.symbol })}
                                  className="btn-danger min-h-7 px-2 text-[11px]"
                                >
                                  {isBusy ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <Trash2 size={11} aria-hidden="true" />}
                                  Cancelar protección
                                </button>
                              )}
                              {pos.phase === 'DISMANTLING' && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setPendingConfirm({ type: 'abort-hedge', symbol: pos.symbol })}
                                  className="btn-danger min-h-7 px-2 text-[11px]"
                                >
                                  {isBusy ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <StopCircle size={11} aria-hidden="true" />}
                                  Abortar grilla
                                </button>
                              )}
                            </fieldset>
                          ) : (
                            <fieldset disabled={!fresh} className="flex flex-wrap items-center justify-end gap-1 pt-1">
                              {pos.phase === 'HEDGED' && (
                                <button type="button" onClick={() => onAction(pos.symbol, 'hedge')} className="btn-quiet min-h-7 px-2 text-[11px]">
                                  <Layers size={12} aria-hidden="true" /> Desmonte virtual
                                </button>
                              )}
                              {pos.phase === 'DISMANTLING' && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setPendingConfirm({ type: 'abort-hedge', symbol: pos.symbol })}
                                  className="btn-danger min-h-7 px-2 text-[11px]"
                                >
                                  <StopCircle size={11} aria-hidden="true" /> Abortar desmonte
                                </button>
                              )}
                            </fieldset>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmModal
        isOpen={pendingConfirm !== null}
        onClose={() => setPendingConfirm(null)}
        onConfirm={executePendingConfirm}
        loading={busySymbol !== null}
        variant="danger"
        title={
          pendingConfirm?.type === 'cancel-protection'
            ? `¿Detener protección en ${pendingConfirm.symbol}?`
            : `¿Abortar grilla de desmonte en ${pendingConfirm?.symbol ?? ''}?`
        }
        description={
          pendingConfirm?.type === 'cancel-protection'
            ? 'Solo se retirarán las recompras y la cobertura propias si no hay exposición ni entradas pendientes. Cancela primero la entrada desde Emergencia.'
            : 'Se intentará cancelar la grilla del motor. Verifica posibles ejecuciones durante la cancelación.'
        }
        confirmLabel={
          pendingConfirm?.type === 'cancel-protection' ? 'Cancelar protección' : 'Abortar grilla'
        }
      />
    </>
  );
}
