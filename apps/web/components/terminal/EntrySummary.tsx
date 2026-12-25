import type { EngineSnapshot, EntryEstimate } from '@/app/lib/engineClient';
import { formatCurrency, formatPercentage, formatPnL, getNumberLocaleMode } from '@/app/lib/financialFormatters';

export function amount(value?: number | string | null, digits = 8) {
  if (value == null || String(value).trim() === '' || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const tag = getNumberLocaleMode() === 'intl' ? 'en-US' : 'es-ES';
  if (n && Math.abs(n) < 10 ** -digits) {
    const needed = Math.min(12, Math.ceil(-Math.log10(Math.abs(n))) + 2);
    return n.toLocaleString(tag, { minimumFractionDigits: needed, maximumFractionDigits: needed });
  }
  return n.toLocaleString(tag, { maximumFractionDigits: digits });
}

export function planIssue(p: EntryEstimate, snapshot: EngineSnapshot) {
  if (!p.valid || !p.summary) return p.errors.join(' ') || 'Plan sin verificar.';
  const { limits, exposure } = snapshot.safety;
  const { gross, margin, risk } = p.summary;
  if (limits.leverage && p.leverage > Number(limits.leverage)) return 'Superas el límite de apalancamiento.';
  if (limits.exposure && Number(gross) > Number(limits.exposure)) return 'El nocional bruto supera el límite por símbolo.';
  if ((limits.trade || limits.aggregate) && risk == null) return 'Los límites de riesgo requieren cobertura.';
  if (limits.trade && Number(risk) > Number(limits.trade)) return 'El riesgo supera el límite por operación.';
  if (limits.aggregate) {
    if (exposure?.open == null) return 'Falta verificar el riesgo abierto para aplicar el límite agregado.';
    if (Number(exposure.open) + Number(risk) > Number(limits.aggregate)) return 'Se supera el riesgo agregado.';
  }
  if (snapshot.session?.blocked?.length) return snapshot.session.blocked[0];
  if (limits.equity_loss != null) {
    const equity = snapshot.safety.equity_loss;
    if (equity?.reason) return equity.reason;
    const liveVerified = !snapshot.dry_run
      && equity?.status === 'verified'
      && equity.adjusted_baseline != null
      && typeof equity.as_of === 'number'
      && Number.isFinite(equity.as_of);
    const simVerified = snapshot.dry_run && equity?.status === 'verified';
    if (!simVerified && !liveVerified) {
      return 'Patrimonio sin verificar. Las entradas están bloqueadas.';
    }
  }
  if ((limits.daily_trades || limits.daily_loss) && snapshot.session?.status !== 'active') {
    return 'La sesión no está confirmada.';
  }
  if (limits.daily_trades && snapshot.session?.entries != null
      && snapshot.session.entries >= Number(limits.daily_trades)) {
    return `Se alcanzó el límite de ${limits.daily_trades} entrada(s) de sesión.`;
  }
  if (!snapshot.account || !Number.isFinite(snapshot.account.availableBalance)) return 'Saldo sin verificar.';
  if (limits.positions && snapshot.positions.filter(pos => pos.long || pos.short).length >= Number(limits.positions))
    return 'Se alcanzó el límite de símbolos con posición.';
  const fee = snapshot.dry_run ? Number(snapshot.simulation?.fee_rate ?? 0) * p.entry_qty * p.entry_price : 0;
  const needed = Number(margin) + fee;
  if (needed > snapshot.account.availableBalance) return 'Margen disponible insuficiente para el plan.';
  if (limits.balance_reserve
      && snapshot.account.availableBalance - needed < Number(limits.balance_reserve)) {
    return 'La reserva mínima de saldo se incumple tras el plan.';
  }
  if (limits.daily_loss && snapshot.session?.loss != null
      && Number(snapshot.session.loss) >= Number(limits.daily_loss)) {
    return 'Pérdida máxima de sesión alcanzada.';
  }
  return '';
}

export function PlanRows({ plan: p, simulated }: { plan: EntryEstimate; simulated?: boolean }) {
  const asset = p.symbol.replace(/USDT$/, '');
  return <>
    <table className="order-levels">
      <caption className="sr-only">Niveles previstos para {p.symbol}</caption>
      <thead><tr><th>Nivel</th><th>Precio</th><th>{asset}</th><th>USDT</th></tr></thead>
      <tbody>
        {p.levels.map((l, i) => <tr key={l.tag}>
          <th scope="row">{i ? `Recompra ${i}` : 'Entrada'}</th>
          <td>{amount(l.price,12)}</td>
          <td><div className="relative">{amount(l.qty,12)}
            <span aria-hidden="true" className="absolute -bottom-1.5 right-0 h-0.5 bg-cool"
              style={{width:`${100 * l.qty / p.total_qty}%`}}/></div></td>
          <td>{amount(l.notional)}</td>
        </tr>)}
      </tbody>
      <tfoot><tr>
        <th scope="row">Promedio</th><td>{amount(p.avg_price)}</td>
        <td>{amount(p.total_qty,12)}</td><td>{amount(p.total_notional)}</td>
      </tr></tfoot>
    </table>
    {p.auto_protect && <div className="grid grid-cols-2 gap-3 border-t border-rule pt-3">
      <div>Gatillo / {p.working_type === 'MARK_PRICE' ? 'Mark' : 'Last'}
        <div className="measured mt-1 text-sm text-accent">{amount(p.trigger_price,12)}</div>
        <span className="text-muted">{simulated ? 'Cierre hasta' : p.direction === 'LONG' ? 'SHORT' : 'LONG'} {amount(p.total_qty,12)} {asset}</span>
      </div>
      <div>TP inicial / 1:1,5
        <div className="measured mt-1 text-sm">{p.clean_tp ? amount(p.clean_tp.price,12) : '—'}</div>
        <span className={p.clean_tp ? 'text-muted' : 'text-accent'}>{p.clean_tp ? 'Sin recompras ejecutadas' : 'Sin TP automático viable'}</span>
      </div>
    </div>}
  </>;
}

export function Totals({ plan: p }: { plan: EntryEstimate }) {
  const risk = p.summary?.risk;
  const target = p.summary?.target;
  const isFixedUsdt = p.risk_unit === 'USDT' || p.risk_usdt != null;
  const rawDiff = p.summary?.rounding_diff != null
    ? Number(p.summary.rounding_diff)
    : risk != null && target != null
      ? Number(risk) - Number(target)
      : null;
  const showDiff = rawDiff != null && Number.isFinite(rawDiff) && Math.abs(rawDiff) > 1e-8;
  const effPct = risk != null && p.balance > 0 ? (Number(risk) * 100) / p.balance : null;
  return <dl className="ticket-totals">
    <div><dt>Margen inicial</dt><dd>{formatCurrency(p.summary?.initial_margin, { digits: 4, unit: 'USDT' })}</dd></div>
    {p.auto_protect && <div><dt>Margen con cobertura</dt><dd>{formatCurrency(p.summary?.margin, { digits: 4, unit: 'USDT' })}</dd></div>}
    <div><dt>Nocional bruto previsto</dt><dd>{formatCurrency(p.summary?.gross, { digits: 4, unit: 'USDT' })}</dd></div>
    <div>
      <dt>
        Objetivo ({isFixedUsdt
          ? `fijo · ${formatPercentage(p.risk_pct, { digits: 2 })}`
          : formatPercentage(p.risk_pct, { digits: 2 })})
      </dt>
      <dd>{formatCurrency(target, { digits: 4, unit: 'USDT' })}</dd>
    </div>
    <div>
      <dt>Riesgo al gatillo</dt>
      <dd className={p.summary?.over_target ? 'text-bad' : 'text-accent'}>
        {risk == null ? 'Sin cobertura' :
          `${formatCurrency(risk, { digits: 4, unit: 'USDT' })} · ${formatPercentage(effPct, { digits: 2 })}`}
      </dd>
    </div>
    {showDiff && (
      <div>
        <dt>Diferencia por redondeo</dt>
        <dd className={rawDiff > 0 ? 'text-bad' : 'text-muted'}>
          {formatPnL(rawDiff, { digits: 4, unit: 'USDT' })}
        </dd>
      </div>
    )}
    {p.auto_protect && p.clean_tp && (
      <div>
        <dt>TP previsto (1:1,5)</dt>
        <dd className="text-ok">{amount(p.clean_tp.price, 12)}</dd>
      </div>
    )}
  </dl>;
}

export function EntrySummary({ plan, snapshot }: { plan: EntryEstimate | null; snapshot: EngineSnapshot | null }) {
  const caps = snapshot?.safety.limits;
  const positions = snapshot?.positions.filter(p => p.long || p.short).length;
  const summary = plan?.summary;
  return <section className="console-panel text-xs" aria-label="Plan de entrada">
    <header className="flex items-center justify-between gap-2 border-b border-rule px-4 py-3">
      <h2 className="text-sm">Plan de entrada</h2>
      {plan ? <span className="text-cool">{plan.direction} / {plan.order_type} / {plan.leverage}×</span> :
        <span className="text-muted">Sin calcular</span>}
    </header>
    {plan && summary ? <div className="space-y-3 px-4 pb-3">
      <div className="grid grid-cols-2 gap-4 pt-3 border-b border-rule pb-3">
        <div>
          <p className="text-muted">Riesgo al gatillo / objetivo</p>
          <p className={`measured mt-1 text-sm ${summary.over_target ? 'text-bad' : 'text-accent'}`}>
            {summary.risk == null ? 'Sin cobertura' : `${amount(summary.risk)} / ${amount(summary.target)} USDT`}
          </p>
          {summary.risk != null && <div className="mt-2 h-1 bg-paper-3" aria-hidden="true">
            <div className={`h-full ${summary.over_target ? 'bg-bad' : 'bg-accent'}`}
              style={{width:`${Math.min(100, Number(summary.risk) / Number(summary.target) * 100)}%`}}/>
          </div>}
        </div>
        <div>
          <p className="text-muted">Margen previsto / disponible</p>
          <p className="measured mt-1 text-sm">{amount(summary.margin,4)} / {amount(snapshot?.account?.availableBalance,2)} USDT</p>
          {snapshot?.account && snapshot.account.availableBalance > 0 && <div className="mt-2 h-1 bg-paper-3" aria-hidden="true">
            <div className="h-full bg-cool" style={{width:`${Math.min(100, Number(summary.margin) / snapshot.account.availableBalance * 100)}%`}}/>
          </div>}
        </div>
      </div>
      <PlanRows plan={plan} simulated={snapshot?.dry_run}/>
      <p className="border-t border-rule pt-3 text-muted">Estimación previa al envío. El margen incluye {plan.auto_protect ? 'ambas patas' : 'solo la entrada'}. Los costes y el deslizamiento pueden cambiar el resultado.</p>
    </div> : <div className="space-y-3 p-4">
      <p className="text-ink-2">Completa la boleta para ver precios, cantidades y nocional por nivel.</p>
      <dl className="ticket-totals">
        <div><dt>Riesgo máximo por operación</dt><dd>{!caps ? '—' : caps.trade ? `${amount(caps.trade)} USDT` : 'Sin límite'}</dd></div>
        <div><dt>Límite agregado</dt><dd>{!caps ? '—' : caps.aggregate ? `${amount(caps.aggregate)} USDT` : 'Sin límite'}</dd></div>
        <div><dt>Símbolos con posición</dt><dd>{snapshot?.fresh ? positions : '—'}{caps?.positions && ` / ${caps.positions}`}</dd></div>
        <div><dt>Apalancamiento máximo</dt><dd>{!caps ? '—' : caps.leverage ? `${caps.leverage}×` : 'Sin límite'}</dd></div>
      </dl>
    </div>}
  </section>;
}
