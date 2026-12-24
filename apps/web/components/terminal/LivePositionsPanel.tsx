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
import { ExitStrategy, PositionGroup, SafetyTarget, engineApi } from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { ConfirmModal } from '@/components/ui/ConfirmModal';

export type WorkspaceTab = 'entry' | 'protect' | 'hedge' | 'tp';

interface LivePositionsPanelProps {
  onCloseTarget: (target: SafetyTarget) => void;
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  onAction: (symbol: string, tab: WorkspaceTab) => void;
}

const PHASE_META: Record<PositionGroup['phase'], { label: string; chipClass: string }> = {
  REVIEW: { label: 'Verificar exposición', chipClass: 'chip-accent' },
  UNPROTECTED: {
    label: 'Sin proteger',
    chipClass: 'chip-bad',
  },
  PENDING_ENTRY: {
    label: 'Entrada pendiente',
    chipClass: 'chip-cool',
  },
  PROTECTED: {
    label: 'Cobertura confirmada',
    chipClass: 'chip-ok',
  },
  HEDGED: {
    label: 'Dos patas abiertas',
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
  onCloseTarget,
  selectedSymbol,
  onSelectSymbol,
  onAction,
}: LivePositionsPanelProps) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const [busySymbol, setBusySymbol] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const positions = snapshot?.positions || [];
  const ctx = snapshot?.safety.context;
  const simulated = !!snapshot?.dry_run;
  const fresh = engineOnline && snapshot?.fresh;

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
      <div className="console-panel overflow-hidden">
        <div className="px-4 py-3 border-b border-rule bg-paper-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-medium text-ink">{simulated ? 'Posiciones simuladas' : 'Posiciones activas'}</h2>
            <span className="chip measured">{fresh ? snapshot.active_counts.positions : '—'}</span>
            {simulated && <span className="chip chip-accent">Cartera virtual</span>}
          </div>
          {positions.length > 0 && <span className="text-xs text-muted">
            Selecciona una fila para sincronizar el gráfico
          </span>}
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

        {!fresh && !positions.length ? (
          <div className="p-8 text-center space-y-2">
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
          <div className="p-8 text-center space-y-1.5">
            <p className="text-sm font-medium text-ink">{simulated ? 'Sin posiciones simuladas' : 'Sin posiciones abiertas en Binance Futures'}</p>
            <p className="text-xs text-muted max-w-sm mx-auto">
              {simulated
                ? 'Confirma una entrada en la boleta para abrir una posición virtual. Su evolución queda en el Simulador y en el diario local.'
                : 'Consulta los niveles y el riesgo de la boleta antes de confirmar.'}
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
                      <span className={`chip ${fresh ? meta.chipClass : 'chip-accent'}`}>
                        {fresh ? (simulated && pos.phase === 'PROTECTED' ? 'Cobertura simulada' : meta.label) : 'Último estado conocido'}
                      </span>
                      {pos.leverage && <span className="chip measured">{pos.leverage}x</span>}
                      {pos.tp && (
                        <span className="chip measured">
                          {(!fresh || !pos.tp.confirmed) && 'Sin confirmar: '}
                          TP {pos.tp.mode === 'clean' ? '1:1.5' : `${pos.tp.take_profit.toFixed(2)}%`}
                        </span>
                      )}
                    </div>

                    <span
                      className={`measured text-sm ${
                        pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-muted'
                      }`}
                    >
                      {fresh && (pos.long || pos.short) && Number.isFinite(pnl) ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : '—'}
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
                  <div className="mt-2 space-y-2" onClick={e => e.stopPropagation()}>
                    {[pos.long, pos.short].map(leg => leg && (
                      <div key={leg.side} className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-muted">Reducir {leg.side}</span>
                        {[25, 50, 75, 100].map(percent => (
                          <button type="button" className="btn-quiet" key={percent} disabled={!engineOnline}
                            aria-label={`Revisar cierre ${percent}% ${leg.side} ${pos.symbol}`}
                            onClick={() => onCloseTarget({scope:'LEG', symbol:pos.symbol, leg:leg.side, percent})}>
                            {percent}%
                          </button>
                        ))}
                        <button type="button" className="btn-quiet" disabled={!engineOnline}
                          onClick={() => onCloseTarget({scope:'LEG', symbol:pos.symbol, leg:leg.side})}>Otra cantidad</button>
                      </div>
                    ))}
                    {pos.long && pos.short && <button type="button" className="btn-danger" disabled={!engineOnline}
                      onClick={() => onCloseTarget({scope:'SYMBOL', symbol:pos.symbol})}>Revisar cierre de ambas patas</button>}
                  </div>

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
                          Ajuste manual pendiente
                        </span>
                      )}
                    </div>
                  )}

                  {pos.protection?.exit_strategy && <ExitStatus state={pos.protection.exit_strategy} />}
                  {pos.protection && pos.protection.total_qty > (pos.long?.amount ?? pos.short?.amount ?? 0) &&
                    <p className="mt-2 text-xs text-accent">Cobertura {fresh && pos.protection.confirmed ? 'confirmada' : 'sin verificar'} de {pos.protection.total_qty}: supera la cantidad ejecutada. Revisa el riesgo de exposición contraria.</p>}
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
                              fresh && pos.hedge.sl_confirmed ? 'text-ok' : 'text-accent'
                            }`}
                          >
                            {pos.hedge.sl_price ?? 'N/A'} ({fresh && pos.hedge.sl_confirmed ? 'Armado' : 'Sin verificar'})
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
                  <fieldset disabled={!fresh}
                    className="mt-3 pt-2.5 border-t border-rule flex flex-wrap items-center gap-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!simulated && pos.phase === 'UNPROTECTED' && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'protect')}
                          className="btn-quiet min-h-[32px] px-3"
                      >
                        <Shield size={13} aria-hidden="true" /> Proteger ahora
                      </button>
                    )}

                    {!simulated && pos.phase === 'HEDGED' && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'hedge')}
                          className="btn-quiet min-h-[32px] px-3"
                      >
                        <Layers size={13} aria-hidden="true" /> Iniciar desmonte
                      </button>
                    )}

                    {!simulated && (pos.phase === 'UNPROTECTED' || pos.phase === 'PROTECTED') && (
                      <button
                        type="button"
                        onClick={() => onAction(pos.symbol, 'tp')}
                        className="btn-quiet min-h-[32px] px-3"
                      >
                        <Target size={13} className="text-cool" aria-hidden="true" /> Auto-TP
                      </button>
                    )}

                    {!simulated && pos.tp && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancelTp(pos.symbol)}
                        className="btn-quiet min-h-[32px] px-3 text-muted hover:text-bad"
                      >
                        Quitar TP
                      </button>
                    )}

                    {!simulated && pos.phase === 'PENDING_ENTRY' && (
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

                    {!simulated && pos.phase === 'DISMANTLING' && (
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
                  </fieldset>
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
