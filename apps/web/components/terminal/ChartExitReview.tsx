'use client';

import { useEffect, useRef, useState } from 'react';
import { engineApi, type ExitMove, type ExitPreview } from '@/app/lib/engineClient';
import { formatPnL, formatPrice, parseUserDecimal, useNumberLocale } from '@/app/lib/financialFormatters';
import { roundLevel } from './chartPosition';

export type ExitLevel = Omit<ExitMove, 'price'> & {
  context: string;
  entry: number;
  account: string;
  quantity: number;
};

export function ChartExitReview({level, proposed, tick, current, close, refresh}: {
  level: ExitLevel; proposed: number; tick: string; current: boolean;
  close: () => void; refresh: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [locale] = useNumberLocale();
  const input = (value:number) => value.toLocaleString(locale==='es'?'es-ES':'en-US',{useGrouping:false,maximumFractionDigits:14});
  const [text,setText] = useState(()=>input(proposed));
  const [plan,setPlan] = useState<ExitPreview | null>(null);
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const [finished,setFinished] = useState(false);
  const [expired,setExpired] = useState(false);
  const [approved,setApproved] = useState(false);
  const {context, entry, account, quantity, ...order} = level;
  const stop = order.role.endsWith('sl');
  const hedge = order.role.startsWith('hedge');
  const parsed = parseUserDecimal(text,locale);
  const price = parsed.ok ? roundLevel(parsed.value,tick) : 0;
  const sign = order.direction==='LONG'?1:-1;
  const error = !current ? 'Orden sin verificar o modificada. Cierra y vuelve a seleccionarla.'
    : !parsed.ok || price<=0 ? 'Indica un precio positivo.'
    : price!==parsed.value ? `El paso de precio es ${tick}.`
    : price===Number(order.previous) ? 'Elige otro precio.'
    : stop && (price-Number(order.previous))*sign<=0 ? 'Solo se puede ajustar el SL para reducir riesgo.' : '';
  useEffect(()=>{
    const element=dialog.current!;
    element.showModal();
    return ()=>element.close();
  },[]);
  useEffect(()=>{
    if (!plan) return;
    const timer=window.setTimeout(()=>setExpired(true),Math.max(0,plan.expires_at-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[plan]);
  function change(value:string) {
    setText(value);
    setPlan(null);
    setMessage('');
    setExpired(false);
    setApproved(false);
  }
  async function submit() {
    if (pending.current || finished || error) return;
    const execute=plan && !expired && Date.now()<plan.expires_at;
    const request = {...order,price:String(price)};
    pending.current=true;
    setBusy(true);
    setMessage('');
    try {
      if (!execute || !plan) {
        const review=await engineApi.previewExit(request,context);
        if (!review.plan_id || !(review.expires_at>Date.now()) || review.order_id!==order.order_id ||
            review.symbol!==order.symbol || review.role!==order.role || review.direction!==order.direction ||
            review.dry_run!==order.dry_run || Number(review.previous)!==Number(order.previous) ||
            Number(review.price)!==price || Number(review.quantity)!==quantity || Number(review.entry)!==entry ||
            !Number.isFinite(Number(review.pnl))) throw Error('Propuesta sin verificar. Actualiza la orden.');
        setPlan(review);
        setExpired(false);
      } else {
        if (!order.dry_run && !approved) return;
        const result=await engineApi.executeExit({...request,plan_id:plan.plan_id},context);
        if (!result.ok || result.symbol!==order.symbol || Number(result.price)!==price ||
            result.dry_run!==order.dry_run || !result.order_id) throw Error('Cambio sin confirmar. Verifica las órdenes.');
        setMessage(`Cambio confirmado · Orden #${result.order_id} a ${input(price)}.`);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'No se confirmó el cambio. Revisa tus órdenes.');
    } finally {
      pending.current=false;
      setBusy(false);
      if (execute) { setFinished(true); refresh(); }
    }
  }
  return <dialog ref={dialog} className="drawing-settings" aria-label="Modificar salida"
    onCancel={event=>{event.preventDefault();if(!busy) close();}}>
    <form onSubmit={e=>e.preventDefault()}>
      <header><h3>Mover {stop?'SL':'TP'} · {order.symbol} {order.direction}</h3></header>
      <p className={order.dry_run?'text-cool':'text-accent'}>{order.dry_run?'Simulación':'Binance'} · {account} · #{order.order_id}</p>
      <div className="drawing-grid">
        <label>Precio actual de la orden<input readOnly value={input(Number(order.previous))}/></label>
        <label>Nuevo precio<input inputMode="decimal" value={text} disabled={busy || finished} onChange={e=>change(e.target.value)}/></label>
      </div>
      {stop && !finished && <button type="button" className="btn-quiet" disabled={busy} onClick={()=>change(input(roundLevel(entry,tick)))}>
        Mover a entrada · {formatPrice(entry,{tickSize:tick,mode:locale})}</button>}
      {plan && <dl className="drawing-grid">
        <div><dt>Cantidad</dt><dd>{plan.quantity}</dd></div>
        <div><dt>PnL bruto de esta pata</dt><dd>{formatPnL(Number(plan.pnl),{unit:'USDT',mode:locale,digits:4})}</dd></div>
      </dl>}
      <p>{stop ? 'El SL puede ejecutarse a otro precio. La entrada no incluye comisiones ni deslizamiento.'
        : hedge ? 'El próximo llenado de la grilla puede recalcular el TP.'
        : 'El TP pasará a manual. Dejará de usar la relación automática 1:1,5.'}</p>
      {hedge && stop && <p className="text-accent">El SL del desmonte inicia el cierre de ambas patas. El PnL mostrado solo corresponde a {order.direction}.
        {!order.dry_run && ' Se verificará el nuevo stop antes de retirar el anterior. Si Binance rechaza el reemplazo, comprueba el stop original.'}</p>}
      {stop && !hedge && <p>El TP simulado conservará su precio actual.</p>}
      {!finished && (error || expired) && <p role="alert" className="text-accent">{error || 'La propuesta caducó. Vuelve a revisar.'}</p>}
      {plan && !expired && !finished && !order.dry_run && <label>
        <input type="checkbox" checked={approved} disabled={busy} onChange={e=>setApproved(e.target.checked)}/>
        {' '}Revisé el precio y la cantidad de la orden en Binance.
      </label>}
      {message && <p role="status">{message}</p>}
      <footer>
        <button type="button" className="btn-quiet" disabled={busy} onClick={close}>{finished?'Cerrar':'Cancelar'}</button>
        {!finished && <button type="button" className="btn-primary" disabled={!!error || busy || (!!plan && !expired && !approved && !order.dry_run)} onClick={submit}>
          {busy?'Verificando…':plan && !expired ? order.dry_run?'Confirmar simulación':'Confirmar en Binance':'Revisar cambio'}
        </button>}
      </footer>
    </form>
  </dialog>;
}
