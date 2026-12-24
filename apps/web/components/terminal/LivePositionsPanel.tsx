'use client';

import { useState } from 'react';
import {
  Shield,
  Layers,
  Target,
  Trash2,
  StopCircle,
  Loader2,
  Clock,
  AlertTriangle,
} from 'lucide-react';
import { ExitStrategy, PositionGroup, engineApi } from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { ConfirmModal } from '@/components/ui/ConfirmModal';

export type WorkspaceTab = 'entry' | 'protect' | 'hedge' | 'tp';

interface LivePositionsPanelProps {
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  onAction: (symbol: string, tab: WorkspaceTab) => void;
}

const PHASE_META: Record<PositionGroup['phase'], { label: string; chipClass: string }> = {
  UNPROTECTED: {
    label: 'Sin proteger',
    chipClass: 'chip-bad',
  },
  PENDING_ENTRY: {
    label: 'Entrada pendiente',
    chipClass: 'chip-cool',
  },
  PROTECTED: {
    label: 'Protegida',
    chipClass: 'chip-ok',
  },
  HEDGED: {
    label: 'Cobertura activada',
    chipClass: 'chip-accent',
  },
  DISMANTLING: {
    label: 'Desmonte activo',
    chipClass: 'chip-cool',
  },
};

type PendingConfirm =
  | { type: 'cancel-protection'; symbol: string }
  | { type: 'abort-hedge'; symbol: string }
  | null;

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

function ExitStatus({ state }: { state: ExitStrategy }) {
  const attention = state.reason || state.pending;
  return (
    <div className="mt-2 space-y-1 border-t border-rule pt-2 text-xs leading-relaxed" aria-live="polite">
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
  selectedSymbol,
  onSelectSymbol,
  onAction,
}: LivePositionsPanelProps) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const [busySymbol, setBusySymbol] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const positions = snapshot?.positions || [];

  async function executePendingConfirm() {
    if (!pendingConfirm) return;
    const { symbol, type } = pendingConfirm;
    setBusySymbol(symbol);
    setActionError(null);
    try {
      if (type === 'cancel-protection') {
        await engineApi.cancelProtection(symbol);
      } else if (type === 'abort-hedge') {
        await engineApi.abortHedge(symbol);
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
      await engineApi.cancelTp(symbol);
      await refreshSnapshot();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Error cancelando Auto-TP');
    } finally {
      setBusySymbol(null);
    }
  }

  return (
    <>
      <div className="console-panel overflow-hidden">
        <div className="px-4 py-3 border-b border-rule bg-paper-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-medium text-ink">Posiciones activas</h2>
            <span className="chip measured">{positions.length}</span>
          </div>
          <span className="text-xs text-muted">
            Selecciona una fila para sincronizar el gráfico
          </span>
        </div>

        {actionError && (
          <div className="px-4 py-2.5 bg-bad-soft border-b border-bad text-xs text-bad flex items-center justify-between gap-2">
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

        {!engineOnline ? (
          <div className="p-8 text-center space-y-2">
            <p className="text-sm font-medium text-ink">Motor Python desconectado</p>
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
          <div className="p-8 text-center space-y-1.5">
            <p className="text-sm font-medium text-ink">Sin posiciones abiertas en Binance Futures</p>
            <p className="text-xs text-muted max-w-sm mx-auto">
              Usa la consola de Entrada a la derecha para calcular el riesgo y colocar una orden protegida.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-rule">
            {positions.map((pos) => {
              const meta = PHASE_META[pos.phase];
              const isSelected = pos.symbol === selectedSymbol;
              const pnl = pos.unrealizedProfit;
              const isBusy = busySymbol === pos.symbol;

              const hedgeSpread =
                pos.long && pos.short
                  ? (Math.abs(pos.long.entryPrice - pos.short.entryPrice) /
                      Math.max(pos.long.entryPrice, pos.short.entryPrice)) *
                    100
                  : null;

              const filledOrders = pos.hedge?.filled_count ?? 0;
              const totalOrders = pos.hedge?.order_ids.length ?? 0;
              const gridProgress =
                totalOrders > 0 ? Math.min(100, (filledOrders / totalOrders) * 100) : 0;

              const rowTone =
                pnl > 0 ? 'row-ok' : pnl < 0 ? 'row-bad' : 'bg-paper-2';

              return (
                <div
                  key={pos.symbol}
                  onClick={() => onSelectSymbol(pos.symbol)}
                  className={`px-4 py-3.5 transition-colors cursor-pointer border-l-2 ${
                    isSelected
                      ? 'border-l-cool bg-paper'
                      : `border-l-transparent ${rowTone} hover:bg-paper`
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="measured text-sm text-ink">{pos.symbol}</span>
                      <span className={`chip ${meta.chipClass}`}>{meta.label}</span>
                      <span className="chip measured">{pos.leverage}x</span>
                      {pos.tp && (
                        <span className="chip chip-ok measured">
                          TP {pos.tp.mode === 'clean' ? '1:1.5' : `${pos.tp.take_profit.toFixed(2)}%`}
                        </span>
                      )}
                    </div>

                    <span
                      className={`measured text-sm ${
                        pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-muted'
                      }`}
                    >
                      {pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}
                    </span>
                  </div>

                  {/* Patas LONG / SHORT en tira sin tarjetas anidadas */}
                  <dl className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 pt-2.5 border-t border-rule text-xs">
                    {pos.long && (
                      <div className="flex items-center justify-between gap-3">
                        <dt className="font-medium text-ok">LONG</dt>
                        <dd className="measured text-ink">
                          {pos.long.amount} @ {pos.long.entryPrice}
                        </dd>
                      </div>
                    )}
                    {pos.short && (
                      <div className="flex items-center justify-between gap-3">
                        <dt className="font-medium text-bad">SHORT</dt>
                        <dd className="measured text-ink">
                          {pos.short.amount} @ {pos.short.entryPrice}
                        </dd>
                      </div>
                    )}
                  </dl>

                  {/* Contexto de protección */}
                  {pos.protection && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted">
                      <span>
                        Gatillo{' '}
                        <strong className="measured font-normal text-accent">
                          {pos.protection.trigger_price}
                        </strong>
                      </span>
                      <span>
                        Riesgo{' '}
                        <strong className="measured font-normal text-ink">
                          ${pos.protection.risk_usd.toFixed(2)} ({pos.protection.risk_pct}%)
                        </strong>
                      </span>
                      <span>
                        Recompras{' '}
                        <strong className="measured font-normal text-ink">
                          {pos.protection.recompra_order_ids.length}
                        </strong>
                      </span>
                      {pos.protection.rearm_pending === 1 && (
                        <span className="text-accent inline-flex items-center gap-1">
                          <Clock size={11} className="animate-spin" aria-hidden="true" />
                          Recalculando
                        </span>
                      )}
                    </div>
                  )}

                  {pos.protection?.exit_strategy && <ExitStatus state={pos.protection.exit_strategy} />}
                  {pos.phase === 'HEDGED' && hedgeSpread !== null && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-accent">
                      <span>
                        Spread entre patas{' '}
                        <strong className="measured font-normal">{hedgeSpread.toFixed(2)}%</strong>
                      </span>
                      <span className="text-ink-2">Lista para configurar grilla de desmonte</span>
                    </div>
                  )}

                  {pos.hedge && (
                    <div className="mt-2 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-ink-2">
                        <span>
                          Cerrando{' '}
                          <strong className="measured font-normal text-ink uppercase">
                            {pos.hedge.lado}
                          </strong>
                        </span>
                        <span>
                          Grilla{' '}
                          <strong className="measured font-normal text-cool">
                            {filledOrders}/{totalOrders}
                          </strong>
                        </span>
                        <span>
                          SL nativo{' '}
                          <strong
                            className={`measured font-normal ${
                              pos.hedge.sl_order_id ? 'text-ok' : 'text-accent'
                            }`}
                          >
                            {pos.hedge.sl_price ?? 'N/A'} ({pos.hedge.sl_order_id ? 'Armado' : 'En espera'})
                          </strong>
                        </span>
                      </div>
                      {totalOrders > 0 && (
                        <div className="h-1 w-full max-w-sm bg-paper-3 overflow-hidden">
                          <div className="h-full bg-cool" style={{ width: `${gridProgress}%` }} />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Acciones contextuales */}
                  <div
                    className="mt-3 pt-2.5 border-t border-rule flex flex-wrap items-center gap-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {pos.phase === 'UNPROTECTED' && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'protect')}
                        className="btn-primary min-h-[32px] px-3"
                      >
                        <Shield size={13} aria-hidden="true" /> Proteger ahora
                      </button>
                    )}

                    {pos.phase === 'HEDGED' && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'hedge')}
                        className="btn-primary min-h-[32px] px-3"
                      >
                        <Layers size={13} aria-hidden="true" /> Iniciar desmonte
                      </button>
                    )}

                    {(pos.phase === 'UNPROTECTED' || pos.phase === 'PROTECTED') && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'tp')}
                        className="btn-quiet min-h-[32px] px-3"
                      >
                        <Target size={13} className="text-cool" aria-hidden="true" /> Auto-TP
                      </button>
                    )}

                    {pos.tp && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancelTp(pos.symbol)}
                        className="btn-quiet min-h-[32px] px-3 text-muted hover:text-bad"
                      >
                        Quitar TP
                      </button>
                    )}

                    {(pos.phase === 'PROTECTED' || pos.phase === 'PENDING_ENTRY') && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          setPendingConfirm({ type: 'cancel-protection', symbol: pos.symbol })
                        }
                        className="btn-danger min-h-[32px] px-3 ml-auto"
                      >
                        {isBusy ? (
                          <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 size={12} aria-hidden="true" />
                        )}
                        Cancelar protección
                      </button>
                    )}

                    {pos.phase === 'DISMANTLING' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          setPendingConfirm({ type: 'abort-hedge', symbol: pos.symbol })
                        }
                        className="btn-danger min-h-[32px] px-3 ml-auto"
                      >
                        {isBusy ? (
                          <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <StopCircle size={12} aria-hidden="true" />
                        )}
                        Abortar grilla
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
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
            ? 'Se cancelarán las órdenes de recompra y la cobertura STOP_MARKET pendientes en Binance. Tu posición abierta permanecerá activa.'
            : 'Se detendrá el monitoreo del desmonte y se cancelarán las órdenes pendientes de la grilla. Ambas patas quedarán intactas.'
        }
        confirmLabel={
          pendingConfirm?.type === 'cancel-protection' ? 'Cancelar protección' : 'Abortar grilla'
        }
      />
    </>
  );
}
