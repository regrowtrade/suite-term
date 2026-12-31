'use client';

import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, SymbolOrder, SymbolOrdersResponse } from '@/app/lib/engineClient';
import { orderBookAge, orderBookIsVerified } from '@/app/hooks/useSymbolOrders';
import { ConfirmModal } from '@/components/ui/ConfirmModal';

interface OrderCenterProps {
  symbol: string;
  clock: number;
  engineOnline: boolean;
  orders: SymbolOrdersResponse | null;
  ordersError: string | null;
  ordersLoading: boolean;
  onRefreshOrders: () => void;
  onReviewEntryCancellation: () => void;
  view?: 'all' | 'open' | 'conditional' | 'history';
  embedded?: boolean;
}

type OrderActionKind = 'cancel_tp' | 'cancel_protection' | 'abort_hedge';

const ENTRY_STATUS: Record<string, { label: string; tone: string }> = {
  SUBMITTING: { label: 'Enviando · sin confirmar', tone: 'text-accent' },
  ACCEPTED: { label: 'Aceptada', tone: 'text-cool' },
  PROTECTING: { label: 'Protección en curso', tone: 'text-accent' },
  REVIEW: { label: 'Revisión manual requerida', tone: 'text-accent' },
  DONE: { label: 'Registrada', tone: 'text-muted' },
  REJECTED: { label: 'Rechazada por Binance', tone: 'text-bad' },
  REVIEWED: { label: 'Revisión confirmada', tone: 'text-muted' },
};

function actionFor(order: SymbolOrder): OrderActionKind | 'entries' | null {
  if (order.owner !== 'own') return null;
  if (order.role === 'tp') return 'cancel_tp';
  if (order.role === 'rebuy' || order.role === 'coverage') return 'cancel_protection';
  if (order.role === 'grid' || order.role === 'hedge_sl' || order.role === 'hedge_tp') return 'abort_hedge';
  if (order.role === 'entry') return 'entries';
  return null;
}

function actionLabel(kind: OrderActionKind | 'entries'): string {
  if (kind === 'entries') return 'Revisar cancelación';
  if (kind === 'cancel_tp') return 'Cancelar Auto-TP';
  if (kind === 'cancel_protection') return 'Cancelar protección';
  return 'Abortar desmonte';
}

function statusText(order: SymbolOrder): string {
  switch (order.status) {
    case 'NEW': return order.kind === 'algo' ? 'Activa' : 'Abierta';
    case 'PARTIALLY_FILLED': return 'Ejecución parcial';
    case 'FILLED': return 'Ejecutada';
    case 'CANCELED': return 'Cancelada';
    case 'EXPIRED': return 'Caducada';
    case 'EXPIRED_IN_MATCH': return 'Caducada por STP';
    case 'REJECTED': return 'Rechazada';
    case 'TRIGGERED': return 'Disparada';
    case 'FINISHED': return 'Finalizada';
    case null: return 'Estado sin confirmar';
    default: return order.status;
  }
}

function statusTone(order: SymbolOrder): string {
  if (order.status === 'PARTIALLY_FILLED') return 'chip-accent';
  if (order.status === 'REJECTED' || order.status === 'EXPIRED_IN_MATCH') return 'chip-bad';
  if (order.status === 'FILLED') return 'chip-ok';
  if (order.status === 'NEW') return 'chip-cool';
  return '';
}

function priceText(order: SymbolOrder): string {
  const parts: string[] = [];
  if (order.trigger_price && order.trigger_price !== '0') parts.push(`Gatillo ${order.trigger_price}`);
  if (order.price && order.price !== '0') parts.push(`Precio ${order.price}`);
  if (!parts.length && order.average_price && order.average_price !== '0') {
    parts.push(`Promedio ${order.average_price}`);
  }
  return parts.length ? parts.join(' · ') : 'Precio —';
}

function executionText(order: SymbolOrder): string {
  return `Ejecutado ${order.executed_qty ?? '—'} de ${order.quantity ?? '—'}`;
}

function progressPercent(order: SymbolOrder): number | null {
  if (!order.executed_qty || !order.quantity) return null;
  const executed = Number(order.executed_qty);
  const quantity = Number(order.quantity);
  if (!Number.isFinite(executed) || !Number.isFinite(quantity) || quantity <= 0) return null;
  return Math.max(0, Math.min(100, (executed / quantity) * 100));
}

function dateText(value: number | null): string {
  return value === null ? '—' : new Date(value).toLocaleString();
}

function OrderRow({
  order, actionable, busy, onAction, showRole = true,
}: {
  order: SymbolOrder;
  actionable: boolean;
  busy: boolean;
  onAction: (order: SymbolOrder, kind: OrderActionKind | 'entries') => void;
  showRole?: boolean;
}) {
  const action = actionFor(order);
  const progress = progressPercent(order);
  const roleText = order.owner === 'own' ? `Propia · ${order.role_label}` : 'Externa · no gestionada';
  return (
    <div
      className="order-row px-4 py-2.5 space-y-1.5 text-xs"
      data-order-id={`${order.kind}-${order.id}`}
      data-owner={order.owner}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="measured text-ink">{order.kind === 'algo' ? 'Algo' : 'Orden'} #{order.id}</span>
        <span className={`chip ${order.side === 'BUY' ? 'chip-ok' : order.side === 'SELL' ? 'chip-bad' : ''}`}>
          {order.side ?? '—'}
        </span>
        {order.position_side && <span className="chip measured">{order.position_side}</span>}
        <span className="text-muted">{order.type ?? 'Tipo —'}</span>
        <span className={`chip ml-auto ${statusTone(order)}`} title={order.status ?? undefined}>
          {statusText(order)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
        {showRole && (
          <span className={`chip ${order.owner === 'external' ? 'chip-accent' : ''}`}>{roleText}</span>
        )}
        {order.reduce_only && <span className="chip">reduceOnly</span>}
        {order.close_position && <span className="chip">closePosition</span>}
        <span className="measured text-ink-2">{priceText(order)}</span>
        <span className="measured">{executionText(order)}</span>
      </div>
      {order.status === 'PARTIALLY_FILLED' && progress !== null && (
        <div className="h-1 w-full max-w-sm bg-paper-3 overflow-hidden" aria-hidden="true">
          <div className="h-full bg-cool" style={{ width: `${progress}%` }} />
        </div>
      )}
      {order.owner === 'own' && order.status === 'PARTIALLY_FILLED' && (
        <p className="text-accent">Ejecución parcial: el saldo pendiente sigue expuesto a ejecución.</p>
      )}
      {action && (
        actionable ? (
          <button
            type="button"
            className="btn-quiet min-h-8 px-2.5"
            disabled={busy}
            onClick={() => onAction(order, action)}
          >
            {actionLabel(action)}
          </button>
        ) : (
          <p className="text-muted">Sin cancelación disponible hasta verificar el estado.</p>
        )
      )}
      {order.owner === 'external' && (
        <p className="text-accent">Orden externa: el motor la conserva y no la cancela.</p>
      )}
    </div>
  );
}

export function OrderCenter({
  symbol, clock, engineOnline, orders, ordersError, ordersLoading, onRefreshOrders,
  onReviewEntryCancellation, view = 'all', embedded = false,
}: OrderCenterProps) {
  const { snapshot, refreshSnapshot } = useEngine();
  const ctx = snapshot?.safety.context;
  const dryRun = !!snapshot?.dry_run;
  const verified = orderBookIsVerified(orders, ordersError, engineOnline, clock, symbol);
  const age = orderBookAge(orders, clock);
  const stale = !!orders && orders.symbol === symbol && !dryRun && !verified;
  const actionable = verified && !dryRun && engineOnline && !!ctx && !!snapshot?.fresh && orders?.context === ctx;

  const [pending, setPending] = useState<{ kind: OrderActionKind; order: SymbolOrder } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastSymbol, setLastSymbol] = useState(symbol);
  const running = useRef(false);

  if (lastSymbol !== symbol) {
    setLastSymbol(symbol);
    setPending(null);
    setError(null);
    setFeedback(null);
  }

  const open = useMemo(() => {
    if (!orders || orders.symbol !== symbol) return [];
    if (view === 'open') return orders.open_orders;
    if (view === 'conditional') return orders.open_algos;
    return [...orders.open_orders, ...orders.open_algos];
  }, [orders, symbol, view]);
  const ownOpen = open.filter((order) => order.owner === 'own');
  const externalOpen = open.filter((order) => order.owner === 'external');
  const history = orders && orders.symbol === symbol ? orders.history : [];
  const entries = orders && orders.symbol === symbol ? orders.entries : [];
  const showOpenSections = view === 'all' || view === 'open' || view === 'conditional';
  const showHistorySections = view === 'all' || view === 'history';
  const sectionTitle = view === 'open' ? 'Órdenes abiertas'
    : view === 'conditional' ? 'Órdenes condicionales'
    : view === 'history' ? 'Historial y entradas'
    : 'Órdenes y actividad';

  const handleAction = (order: SymbolOrder, kind: OrderActionKind | 'entries') => {
    setError(null);
    setFeedback(null);
    if (kind === 'entries') {
      onReviewEntryCancellation();
      return;
    }
    setPending({ order, kind });
  };

  async function executePending() {
    if (!pending || running.current || !ctx || !engineOnline) return;
    if (!actionable || !orderBookIsVerified(orders, ordersError, engineOnline, clock, symbol)
        || !ownOpen.some(order => order.id === pending.order.id && order.kind === pending.order.kind
          && order.role === pending.order.role && order.client_id === pending.order.client_id
          && order.executed_qty === pending.order.executed_qty && order.status === pending.order.status)) {
      setPending(null);
      setError('La orden cambió o dejó de estar verificada. Actualiza y vuelve a revisar.');
      onRefreshOrders();
      return;
    }
    running.current = true;
    setBusy(true);
    setError(null);
    setFeedback(null);
    const { order, kind } = pending;
    try {
      let result: Record<string, unknown>;
      if (kind === 'cancel_tp') {
        result = await engineApi.cancelTp(symbol, ctx);
      } else if (kind === 'cancel_protection') {
        result = await engineApi.cancelProtection(symbol, ctx);
      } else {
        result = await engineApi.abortHedge(symbol, ctx);
        const failures = result.failures;
        if (Array.isArray(failures) && failures.length) {
          throw new Error(`Revisa estas órdenes: ${failures.join(', ')}`);
        }
      }
      if (result.symbol !== symbol || typeof result.message !== 'string' || !result.message.trim()) {
        throw new Error('Respuesta de cancelación sin verificar. Revisa las órdenes antes de repetir.');
      }
      const message = result.message;
      setPending(null);
      setFeedback(message);
      onRefreshOrders();
      await refreshSnapshot();
    } catch (err) {
      setPending(null);
      setError(err instanceof Error ? err.message : `No se confirmó la cancelación de la orden #${order.id}.`);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const modal = pending ? (
    pending.kind === 'cancel_tp'
      ? {
          title: `¿Cancelar Auto-TP en ${symbol}?`,
          description: 'Detiene el monitor Auto-TP y solicita cancelar su orden límite. Comprueba el resultado en la lista actualizada de Binance; el resto de órdenes propias no se modifica.',
          confirmLabel: 'Sí, cancelar Auto-TP',
          variant: 'danger' as const,
        }
      : pending.kind === 'cancel_protection'
        ? {
            title: `¿Cancelar protección en ${symbol}?`,
            description: 'Retira las recompras y la cobertura propias del motor. El motor rechazará la cancelación si hay exposición abierta o una entrada pendiente. No afecta a órdenes externas.',
            confirmLabel: 'Sí, cancelar protección',
            variant: 'danger' as const,
          }
        : {
            title: `¿Abortar desmonte en ${symbol}?`,
            description: 'Cancela la grilla propia y su SL nativo. No cierra posiciones. El motor rechazará la operación si el stop sigue activo con exposición; comprueba el resultado en Binance.',
            confirmLabel: 'Sí, abortar desmonte',
            variant: 'danger' as const,
          }
  ) : null;

  return (
    <>
      <div className={embedded ? 'overflow-hidden' : 'console-panel overflow-hidden'}>
        <div className={`${embedded ? 'px-1 pb-1' : 'px-4 py-3 bg-paper-2'} border-b border-rule flex flex-wrap items-center justify-between gap-2`}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className={embedded ? 'sr-only' : 'text-sm font-medium text-ink'}>{sectionTitle}</h2>
            <span className="measured text-xs text-cool">{symbol}</span>
            <span className={`chip ${dryRun ? 'chip-accent' : verified ? 'chip-ok' : stale ? 'chip-accent' : 'chip'}`}>
              {dryRun ? 'Simulación'
                : !engineOnline ? 'Motor desconectado'
                : verified ? `Verificado hace ${age ?? 0} s`
                : stale ? 'Última lectura sin verificar'
                : ordersLoading ? 'Consultando…' : 'Sin verificar'}
            </span>
            {embedded && showOpenSections && verified && <span className="text-xs text-muted">
              Binance: {ownOpen.length} propias / {externalOpen.length} externas
            </span>}
          </div>
          <button
            type="button"
            onClick={onRefreshOrders}
            disabled={!engineOnline || dryRun || ordersLoading}
            aria-label="Actualizar órdenes"
            title="Actualizar órdenes"
            className="p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink hover:border-rule-2 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw size={13} className={ordersLoading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>

        <div className={embedded ? 'compact-orders text-xs space-y-1' : 'space-y-3 p-3 text-xs'}>
          {feedback && (
            <div role="status" className="flex items-start gap-2 rounded-pill border border-ok bg-ok-soft px-3 py-2 text-ok">
              <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="leading-snug text-ink">{feedback}</span>
            </div>
          )}
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-pill border border-bad bg-bad-soft px-3 py-2 text-bad">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="leading-snug text-ink">{error}</span>
            </div>
          )}

          {dryRun ? (
            <p className="leading-relaxed text-muted">
              Este panel muestra órdenes reales de Binance. En simulación la cartera y sus órdenes virtuales están en el Simulador; no hay órdenes reales ni cancelaciones desde aquí.
            </p>
          ) : !engineOnline ? (
            <p className="leading-relaxed text-accent">
              Motor desconectado. No se pueden verificar las órdenes; comprueba directamente en Binance.
            </p>
          ) : ordersError ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-pill border border-bad bg-bad-soft px-3 py-2 text-bad">
              <span className="flex items-start gap-2 leading-relaxed">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                No se pudieron verificar las órdenes en Binance. {ordersError}
              </span>
              <button type="button" className="btn-quiet min-h-7 px-2" onClick={onRefreshOrders} disabled={ordersLoading}>
                Reintentar
              </button>
            </div>
          ) : !orders && ordersLoading ? (
            <p className="flex items-center gap-2 text-muted">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" /> Consultando órdenes de {symbol} en Binance…
            </p>
          ) : !orders ? (
            <p className="text-muted">Sin lectura verificada de órdenes para {symbol}.</p>
          ) : null}

          {stale && (
            <p role="alert" className="leading-relaxed text-accent">
              Última lectura sin verificar; las órdenes pueden haber cambiado. Actualiza antes de cancelar.
            </p>
          )}

          {orders && orders.symbol === symbol && !dryRun && (verified || stale) && (
            <>
              {showOpenSections && (
                <>
                  <p className={verified && embedded ? 'sr-only' : verified ? 'text-muted' : 'text-accent'}>
                    {verified
                      ? view === 'conditional' ? 'Órdenes condicionales confirmadas en Binance' : 'Órdenes abiertas confirmadas en Binance'
                      : 'Última lectura conocida (sin verificar)'}
                    {' · '}Propias <strong className="measured font-normal text-ink">{ownOpen.length}</strong>
                    {' · '}Externas <strong className="measured font-normal text-ink">{externalOpen.length}</strong>
                  </p>

                  {verified && open.length === 0 && (
                    <p className="text-muted">
                      {view === 'conditional'
                        ? `Sin órdenes condicionales abiertas en Binance para ${symbol}.`
                        : `Sin órdenes abiertas en Binance para ${symbol}.`}
                    </p>
                  )}

                  {ownOpen.length > 0 && (
                    <div className={embedded ? '' : 'overflow-hidden rounded-pill border border-rule'}>
                      <p className={embedded ? 'sr-only' : 'border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted'}>Propias · gestionadas por el motor</p>
                      <div className="divide-y divide-rule">
                        {ownOpen.map((order) => (
                          <OrderRow key={`${order.kind}-${order.id}`} order={order} actionable={actionable}
                            busy={busy} onAction={handleAction} />
                        ))}
                      </div>
                    </div>
                  )}

                  {externalOpen.length > 0 && (
                    <div className={embedded ? '' : 'overflow-hidden rounded-pill border border-rule'}>
                      <p className={embedded ? 'sr-only' : 'border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted'}>
                        Externas · no gestionadas; se conservan
                      </p>
                      <div className="divide-y divide-rule">
                        {externalOpen.map((order) => (
                          <OrderRow key={`${order.kind}-${order.id}`} order={order} actionable={false}
                            busy={busy} onAction={handleAction} />
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              {showHistorySections && (
                <>
                  <div className="overflow-hidden rounded-pill border border-rule">
                    <p className="border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted">
                      {verified ? 'Actividad reciente en Binance' : 'Última actividad conocida'}
                    </p>
                    {history.length === 0 ? (
                      <p className="px-4 py-2.5 text-muted">
                        {verified ? 'Sin órdenes recientes en Binance.' : 'Sin actividad en la última lectura.'}
                      </p>
                    ) : (
                      <div className="divide-y divide-rule">
                        {history.map((order) => (
                          <div key={`${order.kind}-${order.id}`} className="px-4 py-2 space-y-1" data-history-id={`${order.kind}-${order.id}`}>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="measured text-ink">{order.kind === 'algo' ? 'Algo' : 'Orden'} #{order.id}</span>
                              <span className={`chip ${order.owner === 'external' ? 'chip-accent' : ''}`}>
                                {order.owner === 'own' ? `Propia · ${order.role_label}` : 'Externa'}
                              </span>
                              <span className="text-muted">{order.type ?? 'Tipo —'} {order.side ?? ''}</span>
                              <span className={`chip ml-auto ${statusTone(order)}`} title={order.status ?? undefined}>
                                {statusText(order)}
                              </span>
                            </div>
                            <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
                              <span className="measured">{priceText(order)}</span>
                              <span className="measured">{executionText(order)}</span>
                              <span>{dateText(order.updated_at ?? order.created_at)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="overflow-hidden rounded-pill border border-rule">
                    <p className="border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted">
                      Registro de entradas del motor
                    </p>
                    {entries.length === 0 ? (
                      <p className="px-4 py-2.5 text-muted">Sin registros de entrada para {symbol}.</p>
                    ) : (
                      <div className="divide-y divide-rule">
                        {entries.map((entry) => {
                          const meta = (entry.status && ENTRY_STATUS[entry.status])
                            || { label: entry.status ?? 'Estado sin confirmar', tone: 'text-muted' };
                          return (
                            <div key={entry.client_id ?? `${entry.updated_at}-${entry.order_id}`} className="px-4 py-2 space-y-1">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className={`text-xs ${meta.tone}`}>{meta.label}</span>
                                {entry.order_id !== null && (
                                  <span className="measured text-muted">
                                    Orden #{entry.order_id}{entry.order_status ? ` · ${entry.order_status}` : ''}
                                  </span>
                                )}
                              </div>
                              {entry.client_id && <p className="measured break-all text-[11px] text-muted">ID {entry.client_id}</p>}
                              <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
                                {(entry.executed_qty !== null || entry.quantity !== null) && (
                                  <span className="measured">Ejecutado {entry.executed_qty ?? '—'} de {entry.quantity ?? '—'}</span>
                                )}
                                <span>{entry.updated_at ? new Date(entry.updated_at).toLocaleString() : '—'}</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmModal
        isOpen={pending !== null}
        onClose={() => !busy && setPending(null)}
        onConfirm={executePending}
        loading={busy}
        variant={modal?.variant ?? 'danger'}
        title={modal?.title ?? ''}
        description={modal?.description}
        confirmLabel={modal?.confirmLabel ?? 'Confirmar'}
        details={pending ? [
          { label: 'Orden', value: `#${pending.order.id}`, tone: 'cyan' },
          { label: 'Tipo', value: `${pending.order.type ?? '—'} ${pending.order.side ?? ''}`.trim() },
          { label: 'Rol', value: pending.order.role_label },
        ] : undefined}
      />
    </>
  );
}
