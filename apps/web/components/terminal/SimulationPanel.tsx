'use client';

import { useEffect, useRef, useState } from 'react';
import { FlaskConical, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, SimulationOrder, SimulationTrade } from '@/app/lib/engineClient';
import { Switch } from '@/components/ui/Switch';
import { amount } from './EntrySummary';

const RESET_PHRASE = 'REINICIAR SIMULACION';

const TRADE_REASON: Record<string, string> = {
  TP: 'Take Profit',
  SL: 'Cobertura',
  TRAILING_SL: 'Trailing SL',
  UNLOAD_BE: 'Descarga BE',
  HEDGE_GRID: 'Grilla desmonte',
  HEDGE_SL: 'SL desmonte',
  MANUAL: 'Cierre manual',
};

function orderPrice(order: SimulationOrder): string {
  const parts = [];
  if (order.trigger_price) parts.push(`Gatillo ${order.trigger_price}`);
  if (order.price) parts.push(`Precio ${order.price}`);
  return parts.length ? parts.join(' · ') : 'Precio —';
}

function tradeReason(reason: string): string {
  return TRADE_REASON[reason] ?? reason;
}

export function SimulationPanel() {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const simulation = snapshot?.simulation;
  const sim = simulation || {};
  const cfg = sim.config;
  const [feePctInput, setFeePctInput] = useState(() => (sim.fee_rate ? String(Number(sim.fee_rate) * 100) : '0.05'));
  const [slipBpsInput, setSlipBpsInput] = useState(() => cfg?.slippage_bps ?? '0');
  const [partialPctInput, setPartialPctInput] = useState(() => String(cfg?.partial_fill_pct ?? 100));

  if (!snapshot?.dry_run || !snapshot || simulation === undefined) return null;
  const account = snapshot.account;
  const ctx = snapshot.safety.context;
  const fresh = engineOnline && snapshot.fresh;
  const openOrders = sim.open_orders || [];
  const history = sim.history || [];
  const trades = sim.trades || [];
  const feePct = sim.fee_rate ? Number(sim.fee_rate) * 100 : null;
  const realized = sim.balance != null && sim.initial_balance != null
    ? Number(sim.balance) - Number(sim.initial_balance) : null;

  async function saveConfig(patch: Parameters<typeof engineApi.updateSimConfig>[0]) {
    if (!engineOnline || busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await engineApi.updateSimConfig(patch, ctx);
      await refreshSnapshot();
      setFeedback('Configuración del simulador actualizada.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo actualizar la configuración.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelPending(orderId: number) {
    if (!engineOnline || busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await engineApi.cancelSimOrder(orderId, ctx);
      setFeedback(res.message);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cancelar la orden simulada.');
    } finally {
      setBusy(false);
    }
  }

  async function syncResidual(symbol: string) {
    if (!engineOnline || busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await engineApi.syncSimResidual(symbol, ctx);
      setFeedback(res.message);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reconciliar la cobertura simulada.');
    } finally {
      setBusy(false);
    }
  }

  const residualSymbols = snapshot.positions.filter((p) => p.phase === 'REVIEW' && p.simulated).map((p) => p.symbol);

  return (
    <>
      <section className="console-panel overflow-hidden" aria-label="Cartera simulada">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule bg-paper-2 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center gap-2 text-sm font-medium text-ink">
              <FlaskConical size={15} className="text-accent" aria-hidden="true" /> Simulador
            </h2>
            <span className="chip chip-accent">Cartera virtual · sin órdenes reales</span>
            {cfg?.preset === 'strategy' && <span className="chip chip-ok">Simulación de estrategia</span>}
            {feePct !== null && <span className="chip measured">Comisión {amount(feePct, 3)} % / lado</span>}
            {cfg && Number(cfg.slippage_bps) > 0 && <span className="chip measured">Deslizamiento {cfg.slippage_bps} bps</span>}
            {cfg?.hedge_mode && <span className="chip chip-cool">Hedge Mode virtual</span>}
            {cfg?.pending_limit && <span className="chip chip-cool">LIMIT pendiente</span>}
          </div>
          <button
            type="button"
            className="btn-quiet"
            disabled={!engineOnline}
            onClick={() => setOpen(true)}
          >
            <RotateCcw size={13} aria-hidden="true" /> Reiniciar cartera
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          {feedback && <p role="status" className="text-ok">{feedback}</p>}
          {error && <p role="alert" className="text-bad">{error}</p>}
          {!!sim.stale_symbols?.length ? (
            <p role="alert" className="text-accent">Precios sin verificar: {sim.stale_symbols.join(', ')}. Esperando cotizaciones públicas para valorar la cartera.</p>
          ) : !!sim.awaiting_quotes?.length && (
            <p role="status" className="text-accent">Valoración inicial al precio del plan en {sim.awaiting_quotes.join(', ')}. El cierre requiere una cotización pública.</p>
          )}
          {sim.error && (
            <p role="alert" className="rounded-pill border border-bad bg-bad-soft px-3 py-2 text-bad">
              {sim.error}
            </p>
          )}

          {residualSymbols.length > 0 && (
            <div role="alert" className="rounded-pill border border-accent bg-accent-soft px-3 py-2 space-y-1.5 text-accent">
              <p>Cobertura residual simulada sobredimensionada tras reducción parcial en: <strong className="measured">{residualSymbols.join(', ')}</strong>.</p>
              <div className="flex flex-wrap gap-2">
                {residualSymbols.map((sym) => (
                  <button key={sym} type="button" disabled={busy || !engineOnline} className="btn-quiet min-h-7 px-2 text-[11px]"
                    onClick={() => void syncResidual(sym)}>
                    Ajustar cobertura residual {sym}
                  </button>
                ))}
              </div>
            </div>
          )}

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="console-well px-3 py-2">
              <dt className="text-muted">Patrimonio simulado</dt>
              <dd className="measured mt-1 text-sm text-ink">{fresh ? amount(account?.marginBalance, 2) : '—'} USDT</dd>
            </div>
            <div className="console-well px-3 py-2">
              <dt className="text-muted">Efectivo</dt>
              <dd className="measured mt-1 text-sm text-ink">{fresh ? amount(account?.walletBalance, 2) : '—'} USDT</dd>
            </div>
            <div className="console-well px-3 py-2">
              <dt className="text-muted">Disponible</dt>
              <dd className="measured mt-1 text-sm text-ink">{fresh ? amount(account?.availableBalance, 2) : '—'} USDT</dd>
            </div>
            <div className="console-well px-3 py-2">
              <dt className="text-muted">Realizado neto</dt>
              <dd className={`measured mt-1 text-sm ${realized != null && realized > 0 ? 'text-ok' : realized != null && realized < 0 ? 'text-bad' : 'text-ink'}`}>
                {fresh && realized != null ? `${realized > 0 ? '+' : ''}${amount(realized, 2)}` : '—'} USDT
              </dd>
            </div>
          </dl>

          {/* Configuración de simulación avanzada (6E + Perfil Simulación de estrategia 7E) */}
          {cfg && (
            <details className="rounded-pill border border-rule bg-paper-3 px-3 py-2">
              <summary className="cursor-pointer flex items-center gap-1.5 text-ink-2 font-medium">
                <SlidersHorizontal size={13} className="text-cool" aria-hidden="true" />
                Motor de simulación avanzada (Simulación de estrategia, Hedge Mode, LIMIT pendiente, costes)
              </summary>
              <div className="mt-3 space-y-3">
                <div className="flex flex-wrap items-center gap-2 border-b border-rule pb-2.5">
                  <span className="text-[11px] text-muted">Perfil rápido:</span>
                  <button
                    type="button"
                    disabled={busy || !engineOnline}
                    onClick={() => void saveConfig({ preset: 'strategy' })}
                    className={`min-h-7 px-2.5 rounded-pill border text-[11px] font-medium cursor-pointer ${
                      cfg.preset === 'strategy'
                        ? 'border-ok bg-ok-soft text-ok'
                        : 'border-cool bg-cool-soft text-cool hover:opacity-90'
                    }`}
                  >
                    Simulación de estrategia
                  </button>
                  <button
                    type="button"
                    disabled={busy || !engineOnline}
                    onClick={() => void saveConfig({ preset: 'default' })}
                    className="btn-quiet min-h-7 px-2.5 text-[11px]"
                  >
                    Predeterminado
                  </button>
                  <span className="text-[11px] text-muted">
                    Activa LIMIT pendiente + Hedge Mode 2 patas + cobertura residual + 0,05 % comisión + 5 bps deslizamiento.
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Switch
                    label="LIMIT pendiente hasta cruce"
                    tone="cyan"
                    checked={cfg.pending_limit}
                    disabled={busy || !engineOnline}
                    onChange={(pending_limit) => void saveConfig({ pending_limit })}
                  />
                  <Switch
                    label="Hedge Mode virtual (2 patas)"
                    tone="cyan"
                    checked={cfg.hedge_mode}
                    disabled={busy || !engineOnline}
                    onChange={(hedge_mode) => void saveConfig({ hedge_mode })}
                  />
                  <Switch
                    label="Cobertura residual en parcial"
                    tone="cyan"
                    checked={cfg.preserve_residual_coverage}
                    disabled={busy || !engineOnline}
                    onChange={(preserve_residual_coverage) => void saveConfig({ preserve_residual_coverage })}
                  />
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="text-muted">
                    Comisión (%)
                    <input
                      aria-label="Comisión simulada (%)"
                      className="console-input measured mt-1 w-24 px-2"
                      value={feePctInput}
                      onChange={(e) => setFeePctInput(e.target.value.replace(',', '.'))}
                    />
                  </label>
                  <label className="text-muted">
                    Deslizamiento (bps)
                    <input
                      aria-label="Deslizamiento simulado (bps)"
                      className="console-input measured mt-1 w-24 px-2"
                      value={slipBpsInput}
                      onChange={(e) => setSlipBpsInput(e.target.value.replace(',', '.'))}
                    />
                  </label>
                  <label className="text-muted">
                    Llenado parcial (%)
                    <input
                      aria-label="Llenado parcial por tick (%)"
                      className="console-input measured mt-1 w-24 px-2"
                      value={partialPctInput}
                      onChange={(e) => setPartialPctInput(e.target.value.replace(',', '.'))}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={busy || !engineOnline}
                    className="btn-quiet min-h-8 px-3"
                    onClick={() => void saveConfig({
                      fee_rate: Number(feePctInput) / 100,
                      slippage_bps: Number(slipBpsInput),
                      partial_fill_pct: Number(partialPctInput),
                    })}
                  >
                    Aplicar parámetros
                  </button>
                </div>
                <div className="rounded-chip border border-rule bg-paper-2 px-2.5 py-2 text-[11px] text-muted leading-relaxed space-y-1">
                  <p className="font-medium text-ink-2">Condiciones NO simuladas (aproximación documentada):</p>
                  <p>
                    No modela libro de órdenes L2 ni liquidez real, ni tasas de financiación (funding) reales de Binance, ni liquidación forzosa / ADL del exchange. Evalúa cotizaciones públicas cada ~3 s y permanece 100 % aislada de la cuenta real.
                  </p>
                </div>
              </div>
            </details>
          )}

          <p className="leading-relaxed text-muted">
            Saldo inicial {amount(sim.initial_balance, 2)} USDT · no realizado{' '}
            <span className="measured text-ink-2">{fresh ? amount(account?.unrealizedProfit, 2) : '—'} USDT</span>.
            El disponible descuenta margen para posiciones, entradas LIMIT pendientes, recompras y cobertura.
          </p>

          <div className="overflow-hidden rounded-pill border border-rule">
            <p className="border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted">
              Órdenes simuladas abiertas
            </p>
            {openOrders.length === 0 ? (
              <p className="px-4 py-2.5 text-muted">
                {fresh ? 'Sin órdenes simuladas abiertas.' : 'Sin lectura verificada de la cartera simulada.'}
              </p>
            ) : (
              <div className="divide-y divide-rule">
                {openOrders.map((order) => (
                  <div key={order.id} data-sim-order-id={order.id} className="space-y-1 px-4 py-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="measured text-ink">#{order.id}</span>
                      <span className="measured text-ink">{order.symbol}</span>
                      <span className="chip">{order.role_label}</span>
                      <span className={`chip ${order.side === 'BUY' ? 'chip-ok' : order.side === 'SELL' ? 'chip-bad' : ''}`}>
                        {order.side ?? '—'}
                      </span>
                      {order.role === 'coverage' ? (
                        <span className="chip">{cfg?.hedge_mode ? 'Pata contraria Hedge' : 'Cierre al gatillo'}</span>
                      ) : (
                        order.position_side && <span className="chip measured">{order.position_side}</span>
                      )}
                      <span className="text-muted">{order.type ?? 'Tipo —'}</span>
                      <span className={`chip ml-auto ${order.status === 'PARTIALLY_FILLED' ? 'chip-accent' : 'chip-cool'}`}>
                        {order.status === 'PARTIALLY_FILLED' ? 'Parcial simulada' : order.status === 'NEW' ? 'Simulada abierta' : order.status}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
                      <span className="measured text-ink-2">{orderPrice(order)}</span>
                      <span className="measured">Cantidad {order.quantity ?? '—'}</span>
                      <span className="measured">Ejecutado {order.executed_qty ?? '—'}</span>
                      {order.role === 'entry' && (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') && (
                        <button
                          type="button"
                          disabled={busy || !engineOnline}
                          onClick={() => void cancelPending(order.id)}
                          className="btn-quiet min-h-6 px-2 text-[11px] ml-auto"
                        >
                          Cancelar LIMIT pendiente
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="overflow-hidden rounded-pill border border-rule">
            <p className="border-b border-rule bg-paper-3 px-4 py-1.5 text-[11px] text-muted">
              Operaciones cerradas en la cartera simulada
            </p>
            {trades.length === 0 ? (
              <p className="px-4 py-2.5 text-muted">{fresh ? 'Sin operaciones cerradas en la cartera simulada.' : 'Historial sin confirmar.'}</p>
            ) : (
              <div className="divide-y divide-rule">
                {trades.slice(0, 10).map((trade: SimulationTrade) => {
                  const pnl = Number(trade.net_pnl);
                  return (
                    <div key={trade.id} data-sim-trade-id={trade.id} className="space-y-1 px-4 py-2">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="measured text-ink">{trade.symbol}</span>
                        <span className={`chip ${trade.direction === 'LONG' ? 'chip-ok' : 'chip-bad'}`}>{trade.direction}</span>
                        <span className="chip">{tradeReason(trade.reason)}</span>
                        <span className={`measured ml-auto ${pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-muted'}`}>
                          {pnl > 0 ? '+' : ''}{account ? amount(trade.net_pnl, 4) : '—'} USDT
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
                        <span className="measured">{trade.qty} @ {trade.entry_price} → {trade.exit_price}</span>
                        <span className="measured">Comisiones {amount(trade.fees, 4)} USDT</span>
                        <span>{trade.closed_at ? new Date(trade.closed_at).toLocaleString() : '—'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {history.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted">Historial de órdenes simuladas ({history.length})</summary>
              <div className="mt-2 divide-y divide-rule rounded-pill border border-rule">
                {history.slice(0, 8).map((order) => (
                  <div key={order.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-[11px] text-muted">
                    <span className="measured text-ink-2">#{order.id}</span>
                    <span className="chip">{order.role_label}</span>
                    <span>{order.type ?? '—'} {order.side ?? ''}</span>
                    <span className="measured">{orderPrice(order)}</span>
                    <span className="measured">{order.status}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </section>
      {open && (
        <ResetSimulationDialog
          context={snapshot.safety.context}
          online={engineOnline}
          onClose={() => setOpen(false)}
          onDone={async () => {
            setOpen(false);
            await refreshSnapshot();
          }}
        />
      )}
    </>
  );
}

function ResetSimulationDialog({
  context, online, onClose, onDone,
}: {
  context: string;
  online: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  async function reset() {
    if (running.current || !online || phrase.trim() !== RESET_PHRASE) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await engineApi.resetSimulation(RESET_PHRASE, context);
      if (!response.ok || response.simulation?.balance !== response.simulation?.initial_balance
          || !response.simulation?.balance || response.session?.entries !== 0) {
        throw new Error('Reinicio sin verificar. Comprueba el estado antes de repetir.');
      }
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reiniciar la cartera simulada.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="sim-reset-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="m-auto max-h-[90dvh] w-[min(94vw,460px)] rounded-card border border-rule-2 bg-paper-2 text-sm text-ink backdrop:bg-black/60"
    >
      <div className="sticky top-0 flex items-center justify-between gap-2 border-b border-rule bg-paper-2 p-4">
        <h2 id="sim-reset-title" className="text-base font-medium">Reiniciar cartera simulada</h2>
        <button type="button" className="btn-quiet" aria-label="Cerrar reinicio de simulación" disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="space-y-3 p-4 text-xs">
        <p className="leading-relaxed text-muted">
          Se borrarán las posiciones, órdenes y operaciones de la cartera virtual y el saldo volverá al valor inicial.
          También se iniciará una sesión simulada nueva. No se modifica ninguna cuenta, orden ni configuración de Binance.
          Escribe <strong className="measured text-ink">{RESET_PHRASE}</strong> para confirmar.
        </p>
        {error && <p role="alert" className="text-bad">{error}</p>}
        <label className="block">
          <span className="sr-only">Confirmar reinicio de simulación</span>
          <input
            aria-label="Confirmar reinicio de simulación"
            className="console-input measured w-full p-2"
            autoComplete="off"
            value={phrase}
            onChange={(event) => setPhrase(event.target.value)}
            placeholder={RESET_PHRASE}
          />
        </label>
        <button
          type="button"
          className="btn-danger"
          disabled={busy || !online || phrase.trim() !== RESET_PHRASE}
          onClick={reset}
        >
          {busy ? 'Reiniciando…' : 'Reiniciar cartera simulada'}
        </button>
      </div>
    </dialog>
  );
}
