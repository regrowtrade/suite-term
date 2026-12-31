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
        <div className={embedded ? 'position-tools' : 'px-3 py-2 bg-paper-2 border-b border-rule flex flex-wrap items-center justify-between gap-1.5'}>
          <div className={embedded && !simulated ? 'sr-only' : 'flex items-center gap-1.5'}>
            <h2 className="text-xs font-medium text-ink">{simulated ? 'Posiciones simuladas' : 'Posiciones activas'}</h2>
            <span className="chip measured py-0 px-1.5 text-[10px]">{fresh ? snapshot.active_counts.positions : '—'}</span>
            {simulated && <span className="chip chip-accent py-0 px-1.5 text-[10px]">Virtual</span>}
          </div>

          {positions.length > 0 && (
            <div id="position-filters" popover={embedded ? 'auto' : undefined} className={embedded ? 'position-actions' : 'flex flex-wrap items-center gap-1 text-[11px]'}>
              {embedded && <div className="flex justify-between text-xs">
                <span>Filtrar posiciones</span>
                <button type="button" className="cursor-pointer text-cool" popoverTarget="position-filters" popoverTargetAction="hide">Listo</button>
              </div>}
              <div className="flex flex-wrap items-center gap-0.5 rounded-pill border border-rule bg-paper-3 p-0.5" role="group" aria-label="Filtrar posiciones">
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
                    className={`px-1.5 py-0.5 rounded-chip text-[10px] font-medium cursor-pointer ${
                      filter === id ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1 text-xs text-ink-2 cursor-pointer px-1 select-none">
                <input
                  type="checkbox"
                  checked={hideOtherSymbols}
                  onChange={(e) => setHideOtherSymbols(e.target.checked)}
                />
                <span>Solo par actual</span>
              </label>
              <input
                type="search"
                aria-label="Filtrar posiciones por símbolo"
                placeholder="Filtrar…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="console-input measured h-6 w-32 px-1.5 text-xs"
              />
              <div className="relative">
                <button
                  type="button"
                  popoverTarget="position-columns"
                  aria-label="Configurar columnas de posiciones"
                  className="btn-quiet min-h-6 px-1.5 text-[10px]"
                >
                  <Columns3 size={11} aria-hidden="true" /> Columnas
                </button>
                  <div id="position-columns" popover="auto" className="m-auto w-52 rounded-pill border border-rule-2 bg-paper-2 p-4 space-y-3 text-ink">
                    <div className="text-xs text-ink">Columnas visibles</div>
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
              </div>
            </div>
          )}
          {embedded && (filter !== 'all' || query || hideOtherSymbols) && (
            <button type="button" className="text-xs text-cool cursor-pointer" onClick={() => {
              setFilter('all'); setQuery(''); setHideOtherSymbols(false);
            }}>Filtros activos: {visiblePositions.length} de {positions.length} pares. Mostrar todos</button>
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
          <div className="overflow-x-auto terminal-scroll">
            <table className="w-full border-collapse text-[11px]" aria-label="Tabla de posiciones abiertas">
              <thead className="sticky top-0 z-10 bg-paper-3 border-b border-rule text-[10px] text-muted">
                <tr>
                  <th className="py-1 px-1.5 text-left font-medium whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('symbol')} className="inline-flex items-center gap-0.5 cursor-pointer hover:text-ink">
                      Símbolo <ArrowUpDown size={10} aria-hidden="true" />
                    </button>
                  </th>
                  {cols.entry && <th className="py-1 px-1.5 text-left font-medium whitespace-nowrap">Patas / Entrada</th>}
                  {cols.mark && <th className="py-1 px-1.5 text-right font-medium whitespace-nowrap">Mark</th>}
                  {cols.exposure && (
                    <th className="py-1 px-1.5 text-right font-medium whitespace-nowrap">
                      <button type="button" onClick={() => toggleSort('notional')} className="inline-flex items-center gap-0.5 cursor-pointer hover:text-ink">
                        Exp. B/N <ArrowUpDown size={10} aria-hidden="true" />
                      </button>
                    </th>
                  )}
                  {cols.liq && <th className="py-1 px-1.5 text-right font-medium whitespace-nowrap">Liq.</th>}
                  <th className="py-1 px-1.5 text-right font-medium whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('pnl')} className="inline-flex items-center gap-0.5 cursor-pointer hover:text-ink">
                      PnL <ArrowUpDown size={10} aria-hidden="true" />
                    </button>
                  </th>
                  {cols.protection && <th className="py-1 px-1.5 text-left font-medium whitespace-nowrap">Estado / TP</th>}
                  <th className="py-1 px-1.5 text-right font-medium whitespace-nowrap">Acciones</th>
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
                          : 'border-l-transparent bg-paper-2 hover:bg-paper'
                      }`}
                    >
                      <td className="py-1.5 px-1.5 whitespace-nowrap">
                        <div className="flex items-center gap-1">
                          <button type="button" className="measured text-xs text-ink hover:text-cool cursor-pointer font-medium"
                            aria-label={`Ver gráfico de ${pos.symbol}`}>{pos.symbol}</button>
                          {pos.leverage && <span className="chip measured py-0 px-1 text-[9px]">{formatLeverage(pos.leverage)}</span>}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1">
                          <span className={`chip py-0 px-1.5 text-[10px] ${fresh ? meta.chipClass : 'chip-accent'}`}>
                            {fresh ? (simulated && pos.phase === 'PROTECTED' ? 'Sim.' : meta.label) : 'Último estado'}
                          </span>
                          {twoLegs && hedgeSpread !== null && (
                            <span className="measured text-[10px] text-muted" title="Diferencia entre entradas LONG y SHORT">
                              Δ {formatPercentage(hedgeSpread, { digits: 2, mode: localeMode })}
                            </span>
                          )}
                        </div>
                      </td>

                      {cols.entry && (
                        <td className="py-1.5 px-1.5">
                          <div className="space-y-0.5">
                            {pos.long && (
                              <div className="flex items-center gap-1 whitespace-nowrap">
                                <span className="chip chip-ok py-0 px-1 text-[9px]">L</span>
                                <span className="measured text-ink">
                                  {formatQuantity(pos.long.amount, { mode: localeMode })} @ {formatPrice(pos.long.entryPrice, { mode: localeMode })}
                                </span>
                                {twoLegs && (
                                  <span className={`measured text-[10px] ${pos.long.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                                    ({formatPnL(pos.long.unrealizedProfit, { digits: 2, mode: localeMode })})
                                  </span>
                                )}
                              </div>
                            )}
                            {pos.short && (
                              <div className="flex items-center gap-1 whitespace-nowrap">
                                <span className="chip chip-bad py-0 px-1 text-[9px]">S</span>
                                <span className="measured text-ink">
                                  {formatQuantity(pos.short.amount, { mode: localeMode })} @ {formatPrice(pos.short.entryPrice, { mode: localeMode })}
                                </span>
                                {twoLegs && (
                                  <span className={`measured text-[10px] ${pos.short.unrealizedProfit >= 0 ? 'text-ok' : 'text-bad'}`}>
                                    ({formatPnL(pos.short.unrealizedProfit, { digits: 2, mode: localeMode })})
                                  </span>
                                )}
                              </div>
                            )}
                            {!pos.long && !pos.short && <span className="text-muted">—</span>}
                          </div>
                        </td>
                      )}

                      {cols.mark && (
                        <td className="py-1.5 px-1.5 text-right whitespace-nowrap measured text-ink-2">
                          {fresh && pos.markPrice != null ? formatPrice(pos.markPrice, { mode: localeMode }) : '—'}
                        </td>
                      )}

                      {cols.exposure && (
                        <td className="py-1.5 px-1.5 text-right whitespace-nowrap">
                          <div className="measured text-ink">
                            {fresh && exp.gross != null ? `${amount(exp.gross, 2)}` : '—'}
                          </div>
                          <div className="measured text-[10px] text-muted">
                            {fresh && exp.net != null ? `${exp.net > 0 ? '+' : ''}${amount(exp.net, 2)}` : '—'}
                          </div>
                        </td>
                      )}

                      {cols.liq && (
                        <td className="py-1.5 px-1.5 text-right whitespace-nowrap measured text-muted">
                          {[pos.long, pos.short].filter((l): l is PositionLeg => !!l).map((l) => (
                            <div key={l.side}>
                              {l.side[0]}: {l.liquidationPrice != null && l.liquidationPrice > 0 ? amount(l.liquidationPrice, 4) : '—'}
                            </div>
                          ))}
                        </td>
                      )}

                      <td className="py-1.5 px-1.5 text-right whitespace-nowrap">
                        <span className={`measured text-xs font-medium ${pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-muted'}`}>
                          {fresh && (pos.long || pos.short) && Number.isFinite(pnl) ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : '—'}
                        </span>
                        {twoLegs && <div className="text-[9px] text-muted">L+S</div>}
                      </td>

                      {cols.protection && (
                        <td className="py-1.5 px-1.5 max-w-[175px]">
                          <div className="space-y-0.5 text-[10px] text-muted leading-snug">
                            {pos.protection && (
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span>Gat. <strong className="measured font-normal text-accent">{pos.protection.trigger_price}</strong></span>
                                <span>Riesgo <strong className="measured font-normal text-ink">${pos.protection.risk_usd.toFixed(2)}</strong></span>
                                <span>Rec. <strong className="measured font-normal text-ink">{pos.protection.recompra_order_ids.length}</strong></span>
                              </div>
                            )}
                            {pos.tp && (
                              <span className="chip measured py-0 px-1 text-[9px]">
                                {(!fresh || !pos.tp.confirmed) && 'Sin conf.: '}
                                TP {pos.tp.mode === 'clean' ? '1:1.5' : `${pos.tp.take_profit.toFixed(2)}%`}
                              </span>
                            )}
                            {pos.protection?.rearm_pending === 1 && (
                              <span className="text-accent inline-flex items-center gap-1">
                                <Clock size={10} className="animate-spin" aria-hidden="true" /> Ajuste pend.
                              </span>
                            )}
                            {pos.protection?.exit_strategy && <ExitStatus state={pos.protection.exit_strategy} />}
                            {pos.protection && pos.protection.total_qty > (pos.long?.amount ?? pos.short?.amount ?? 0) && (
                              <p className="text-accent">
                                Cobertura {fresh && pos.protection.confirmed ? 'conf.' : 'sin ver.'} {pos.protection.total_qty} &gt; ejecutada.
                              </p>
                            )}
                            {pos.hedge && (
                              <div className="text-ink-2">
                                Cerrando <strong className="measured uppercase">{pos.hedge.lado}</strong> · <strong className="measured text-cool">{filledOrders}/{totalOrders}</strong> · SL <strong className={`measured ${fresh && pos.hedge.sl_confirmed ? 'text-ok' : 'text-accent'}`}>{pos.hedge.sl_price ?? 'N/A'}</strong>
                              </div>
                            )}
                          </div>
                        </td>
                      )}

                      <td className="py-1.5 px-1.5 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <button type="button" className="text-xs cursor-pointer text-cool hover:underline py-1"
                          popoverTarget={`manage-${pos.symbol}`}>Gestionar</button>
                        <div id={`manage-${pos.symbol}`} popover="auto" className="position-actions"
                          onClick={event => {
                            if ((event.target as Element).closest('button')) event.currentTarget.hidePopover();
                          }}>
                          <div className="flex items-center justify-between gap-4 text-xs">
                            <span className="measured text-ink">{pos.symbol}</span>
                            <button type="button" className="text-muted cursor-pointer">Volver</button>
                          </div>
                          {[pos.long, pos.short].map((leg) => leg && (
                            <div key={leg.side} className="flex items-center justify-end gap-0.5">
                              <span className={`text-[11px] font-medium mr-auto ${leg.side === 'LONG' ? 'text-ok' : 'text-bad'}`}>
                                {leg.side}
                              </span>
                              {[25, 50, 75, 100].map((percent) => (
                                <button
                                  type="button"
                                  className={percent === 100 ? 'btn-danger min-h-5 px-1.5 text-[10px] leading-none' : 'btn-quiet min-h-5 px-1.5 text-[10px] leading-none'}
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
                                className="btn-quiet min-h-5 px-1 text-[10px] leading-none"
                                disabled={!engineOnline}
                                title={`Otra cantidad ${leg.side}`}
                                aria-label={`Otra cantidad ${leg.side} ${pos.symbol}`}
                                onClick={() => onCloseTarget({ scope: 'LEG', symbol: pos.symbol, leg: leg.side })}
                              >
                                Otra
                              </button>
                            </div>
                          ))}

                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {twoLegs && (
                              <button
                                type="button"
                                className="btn-danger min-h-5 px-1.5 text-[10px] leading-none"
                                disabled={!engineOnline}
                                title="Revisar cierre de ambas patas"
                                onClick={() => onCloseTarget({ scope: 'SYMBOL', symbol: pos.symbol })}
                              >
                                Cerrar L+S
                              </button>
                            )}

                            {!simulated ? (
                              <fieldset disabled={!fresh} className="flex items-center justify-end gap-1">
                                {pos.phase === 'UNPROTECTED' && (
                                  <button type="button" onClick={() => onAction(pos.symbol, 'protect')} className="btn-quiet min-h-5 px-1.5 text-[10px] leading-none">
                                    <Shield size={10} aria-hidden="true" /> Proteger
                                  </button>
                                )}
                                {pos.phase === 'HEDGED' && (
                                  <button type="button" onClick={() => onAction(pos.symbol, 'hedge')} className="btn-quiet min-h-5 px-1.5 text-[10px] leading-none">
                                    <Layers size={10} aria-hidden="true" /> Desmonte
                                  </button>
                                )}
                                {(pos.phase === 'UNPROTECTED' || pos.phase === 'PROTECTED') && (
                                  <button type="button" onClick={() => onAction(pos.symbol, 'tp')} className="btn-quiet min-h-5 px-1.5 text-[10px] leading-none">
                                    <Target size={10} className="text-cool" aria-hidden="true" /> TP
                                  </button>
                                )}
                                {pos.tp && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleCancelTp(pos.symbol)}
                                    className="btn-quiet min-h-5 px-1.5 text-[10px] leading-none text-muted hover:text-bad"
                                  >
                                    Quitar TP
                                  </button>
                                )}
                                {pos.phase === 'PENDING_ENTRY' && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setPendingConfirm({ type: 'cancel-protection', symbol: pos.symbol })}
                                    className="btn-danger min-h-5 px-1.5 text-[10px] leading-none"
                                  >
                                    {isBusy ? <Loader2 size={10} className="animate-spin" aria-hidden="true" /> : <Trash2 size={10} aria-hidden="true" />}
                                    Cancelar
                                  </button>
                                )}
                                {pos.phase === 'DISMANTLING' && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setPendingConfirm({ type: 'abort-hedge', symbol: pos.symbol })}
                                    className="btn-danger min-h-5 px-1.5 text-[10px] leading-none"
                                  >
                                    {isBusy ? <Loader2 size={10} className="animate-spin" aria-hidden="true" /> : <StopCircle size={10} aria-hidden="true" />}
                                    Abortar
                                  </button>
                                )}
                              </fieldset>
                            ) : (
                              <fieldset disabled={!fresh} className="flex items-center justify-end gap-1">
                                {pos.phase === 'HEDGED' && (
                                  <button type="button" onClick={() => onAction(pos.symbol, 'hedge')} className="btn-quiet min-h-5 px-1.5 text-[10px] leading-none">
                                    <Layers size={10} aria-hidden="true" /> Desmonte
                                  </button>
                                )}
                                {pos.phase === 'DISMANTLING' && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setPendingConfirm({ type: 'abort-hedge', symbol: pos.symbol })}
                                    className="btn-danger min-h-5 px-1.5 text-[10px] leading-none"
                                  >
                                    <StopCircle size={10} aria-hidden="true" /> Abortar
                                  </button>
                                )}
                              </fieldset>
                            )}
                          </div>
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
