'use client';

import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, type ManualLevel, type ManualOrder, type ManualPlan, type ManualRequest, type PositionGroup } from '@/app/lib/engineClient';
import { formatLeverage, formatPnL, formatPrice, formatQuantity, parseUserDecimal, useNumberLocale } from '@/app/lib/financialFormatters';

export type ManualSelection = {
  position: PositionGroup;
  context: string;
  dry: boolean;
  order?: ManualOrder;
  price?: number;
};

type Role = ManualOrder['role'];
type Field = {unit: ManualLevel['unit']; text: string};
const roles: Role[] = ['tp','sl'];

function expired(plan:ManualPlan) {
  return !Number.isFinite(plan.expires_at) || plan.expires_at<=Date.now();
}

export function ManualExits({selection, close, refresh, strategy, chart}: {
  selection: ManualSelection;
  close: () => void;
  refresh: () => void;
  strategy: () => void;
  chart: () => void;
}) {
  const {snapshot,engineOnline} = useEngine();
  const {position,context,dry,order,price} = selection;
  const {symbol} = position;
  const leg = (position.long ?? position.short)!;
  const current = snapshot?.positions.find(p=>p.symbol===symbol);
  const latest = current?.long ?? current?.short;
  const orders = position.manual_exits ?? [];
  const managed = !!(position.protection || position.tp || position.hedge || position.phase==='REVIEW');
  const valid = engineOnline && snapshot?.fresh && snapshot.safety.context===context && snapshot.dry_run===dry &&
    !snapshot.safety.automation && current && !(current.short && current.long) && latest?.side===leg.side &&
    latest.entryPrice===leg.entryPrice && latest.amount===leg.amount && current.phase===position.phase &&
    JSON.stringify(current.manual_exits ?? [])===JSON.stringify(orders);
  const [mode] = useNumberLocale();
  const fmt = (n: number|string|null|undefined)=>formatPrice(n,{mode,maxDigits:12});
  const input = (n:number)=>n.toLocaleString(mode==='es'?'es-ES':'en-US',{useGrouping:false,maximumFractionDigits:14});
  const [edit,setEdit] = useState(order);
  const [cancel,setCancel] = useState(false);
  const [percent,setPercent] = useState<ManualRequest['percent']>(100);
  const [working,setWorking] = useState<ManualOrder['working_type']>(order?.working_type ?? (dry?'CONTRACT_PRICE':'MARK_PRICE'));
  const [fields,setFields] = useState<Record<Role,Field>>({
    tp:{unit:'price',text:order?.role==='tp'?input(price ?? Number(order.price)):''},
    sl:{unit:'price',text:order?.role==='sl'?input(price ?? Number(order.price)):''},
  });
  const [review,setReview] = useState<{plan: ManualPlan; request: ManualRequest} | null>(null);
  const [approved,setApproved] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [done,setDone] = useState(false);
  const pending = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const available = roles.filter(role=>edit ? edit.role===role : !orders.some(o=>o.role===role));
  const canCreate = !managed && available.length>0;
  const editable = canCreate || cancel;
  useEffect(()=>{
    const element = dialog.current!;
    element.showModal();
    return ()=>element.close();
  },[]);
  useEffect(()=>{
    if (!review || busy || done) return;
    const timer = window.setTimeout(()=>{
      setReview(null);
      setApproved(false);
      setError('La propuesta caducó. Revisa los precios de nuevo.');
    },Math.max(0,review.plan.expires_at-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[review,busy,done]);

  function select(target?:ManualOrder, remove=false) {
    setEdit(target);
    setCancel(remove);
    setError('');
    if (target) setWorking(target.working_type);
    setFields({
      tp:{unit:'price',text:target?.role==='tp'?input(Number(target.price)):''},
      sl:{unit:'price',text:target?.role==='sl'?input(Number(target.price)):''},
    });
  }
  function update(role:Role,unit:Field['unit'],text='') {
    setError('');
    setFields(prev=>({...prev,[role]:{unit,text}}));
  }
  async function submit() {
    if (pending.current || !valid || done || !editable) return;
    if (review && !dry && !approved) return;
    if (review && expired(review.plan)) {
      setReview(null);
      setApproved(false);
      setError('La propuesta caducó. Vuelve a revisar.');
      return;
    }
    pending.current=true;
    setBusy(true);
    setError('');
    try {
      if (review) {
        const result = await engineApi.executeManual({...review.request,plan_id:review.plan.plan_id},context);
        if (!result.ok || result.symbol!==symbol || result.dry_run!==dry) throw Error('No se confirmó el cambio. Revisa las órdenes.');
        return;
      }
      const request:ManualRequest = {symbol,direction:leg.side,dry_run:dry,percent,working_type:working};
      for (const role of available) {
        const {unit,text} = fields[role];
        if (cancel || unit==='be' || unit==='fees') {
          request[role]={unit:cancel?'cancel':unit,order_id:edit?.id};
        } else if (text.trim()) {
          const parsed = parseUserDecimal(text,mode);
          if (!parsed.ok || parsed.value<=0) throw Error(`Revisa el valor de ${role.toUpperCase()}.`);
          request[role]={unit,value:parsed.canonical,order_id:edit?.id};
        }
      }
      if (!request.sl && !request.tp) throw Error('Introduce al menos un TP o SL.');
      const plan = await engineApi.previewManual(request,context);
      if (!plan.plan_id || expired(plan) || plan.symbol!==symbol || plan.direction!==leg.side ||
          plan.dry_run!==dry || Number(plan.entry)!==leg.entryPrice || Number(plan.size)!==Math.abs(leg.amount) ||
          plan.changes.length!==roles.filter(role=>request[role]).length ||
          !roles.every(role=>!request[role] || plan.changes.some(c=>c.role===role && c.id===(edit?.id??null) &&
            c.action===(cancel?'cancel':edit?'replace':'create') && Number(c.price)>0 && Number(c.quantity)>0 &&
            (cancel || (c.working_type===working && Number(c.quantity)<=Math.abs(leg.amount) && Number.isFinite(Number(c.pnl)))))))
        throw Error('La propuesta y la posición no coinciden. Actualiza la terminal.');
      setReview({plan,request});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo verificar la salida.');
    } finally {
      pending.current=false;
      setBusy(false);
      if (review) { setDone(true); refresh(); }
    }
  }
  return <dialog ref={dialog} aria-label="TP / SL manual" className="drawing-settings manual-exits"
    onCancel={e=>{e.preventDefault();if(!busy) close();}}>
    <form onSubmit={e=>e.preventDefault()}>
      <header>
        <h3>TP / SL · {symbol} <span className={leg.side==='LONG'?'text-ok':'text-bad'}>{leg.side}</span> {formatLeverage(position.leverage)}</h3>
        <button type="button" aria-label="Cerrar editor" disabled={busy} onClick={close}><X size={17}/></button>
      </header>
      <p className={dry?'text-cool':'text-accent'}>{dry?'Simulación':`Binance · ${snapshot?.safety.account}`}</p>
      <dl className="flex justify-between gap-2 flex-wrap">
        <div><dt>Entrada</dt><dd>{fmt(leg.entryPrice)}</dd></div>
        <div><dt>{dry?'Último':'Mark'}</dt><dd>{fmt(current?.markPrice)}</dd></div>
        <div><dt>Tamaño</dt><dd>{formatQuantity(leg.amount,{mode})}</dd></div>
      </dl>
      {managed && !review && <>
        <p className="text-accent">La estrategia gestiona este par. Un cierre independiente podría dejar recompras o una cobertura activas.</p>
        {position.protection && <p>Gatillo {fmt(position.protection.trigger_price)} · Recompras {position.protection.recompra_order_ids.length}</p>}
        {position.tp && <p>TP {position.tp.take_profit}% · {position.tp.confirmed?'Confirmado':'Por verificar'}</p>}
        <div className="flex gap-2">
          <button type="button" className="btn-quiet" onClick={chart}>Ver niveles en gráfico</button>
          {!dry && <button type="button" className="btn-quiet" onClick={strategy}>Gestionar Auto-TP</button>}
        </div>
      </>}
      {!review && <fieldset disabled={busy} className="grid gap-3 min-w-0">
        {orders.map(o=><div className="flex items-center gap-2 flex-wrap" key={o.id}>
          <span className={o.role==='tp'?'text-ok':'text-bad'}>{o.role.toUpperCase()} {fmt(o.price)}</span>
          <span className="mr-auto">{formatQuantity(o.quantity,{mode})} · {o.working_type==='MARK_PRICE'?'Mark':'Último'}</span>
          {!managed && <button type="button" className="text-cool" onClick={()=>select(o)}>Editar</button>}
          <button type="button" className="text-bad" onClick={()=>select(o,true)}>Quitar</button>
        </div>)}
        {edit && <p className="flex justify-between gap-1 flex-wrap">
          {cancel?'Cancelar':'Editar'} {edit.role.toUpperCase()} · #{edit.id}
          <button type="button" className="text-cool" onClick={()=>select()}>Volver</button>
        </p>}
        {canCreate && !cancel && <>
          {!edit && <div>
            <p>Cantidad a cerrar por orden</p>
            <div className="manual-sizes">{([25,50,75,100] as const).map(n=>
              <button key={n} type="button" aria-pressed={percent===n} onClick={()=>setPercent(n)}>{n}%</button>)}</div>
          </div>}
          {available.map(role=>{
            const {unit,text}=fields[role];
            const stop=role==='sl';
            const label=stop?'Stop loss':'Take profit';
            const be=unit==='be'||unit==='fees';
            const parsed=parseUserDecimal(text,mode);
            const size=edit?Math.min(Number(edit.quantity),Math.abs(leg.amount)):Math.abs(leg.amount)*percent/100;
            const sign=leg.side==='LONG'?1:-1;
            const pnl=parsed.ok && parsed.value>0 ? unit==='price' ? (parsed.value-leg.entryPrice)*sign*size :
              (stop?-1:1)*(unit==='pct'?leg.entryPrice*size*parsed.value/100:parsed.value) : null;
            return <div key={role}>
              <div className="flex justify-between gap-1">
                <strong className={stop?'text-bad':'text-ok'}>{label}</strong>
                {pnl!=null && <span>≈ {formatPnL(pnl,{unit:'USDT',mode,digits:5})}</span>}
              </div>
              <div className="manual-inputs">
                <input aria-label={label} inputMode="decimal" value={unit==='fees'?'Calcular al revisar':be?input(leg.entryPrice):text} readOnly={be}
                  placeholder={unit==='price'?'Precio de activación':stop?'Pérdida máxima estimada':'Ganancia objetivo'}
                  onChange={e=>update(role,unit,e.target.value)}/>
                <select aria-label={`Unidad de ${label}`} value={be?'price':unit}
                  onChange={e=>update(role,e.target.value as Field['unit'])}>
                  <option value="price">Precio</option><option value="pct">%</option><option value="usdt">USDT</option>
                </select>
              </div>
              {stop && <div className="manual-sizes">
                <button type="button" aria-pressed={unit==='be'} onClick={()=>update(role,unit==='be'?'price':'be')}>Break Even</button>
                <button type="button" aria-pressed={unit==='fees'} onClick={()=>update(role,unit==='fees'?'price':'fees')}>BE + comisiones</button>
                {be && <button type="button" onClick={()=>update(role,'price')}>Limpiar</button>}
              </div>}
              {unit==='fees' && <p>Al revisar se estiman dos comisiones taker sobre la entrada y la salida.</p>}
            </div>;
          })}
          {!dry && <label>Activación
            <select value={working} onChange={e=>setWorking(e.target.value as ManualOrder['working_type'])}>
              <option value="MARK_PRICE">Mark Price</option><option value="CONTRACT_PRICE">Último precio</option>
            </select>
          </label>}
          <p>El % mide distancia desde la entrada. Usa precio para un SL en ganancia.</p>
        </>}
      </fieldset>}
      {review && review.plan.changes.map(c=><div key={c.role} className="manual-summary">
        <strong>{cancel?'Cancelar':edit?'Modificar':'Crear'} {c.role.toUpperCase()} · {c.working_type==='MARK_PRICE'?'Mark':'Último'}</strong>
        <p>{formatQuantity(c.quantity,{mode})} @ {fmt(c.price)}</p>
        {edit && Number(edit.quantity)>Number(c.quantity) && <p className="text-accent">Se reduce la cantidad al tamaño restante.</p>}
        {!cancel && <span>Estimación bruta {formatPnL(c.pnl,{mode,digits:6,unit:'USDT'})}</span>}
      </div>)}
      {editable && !done && <p>{cancel?'Se retirará únicamente la orden seleccionada.':
        'Salidas a mercado independientes. Si una cierra solo parte de la posición, la otra sigue activa. El precio final puede variar.'}</p>}
      {review && !dry && review.plan.changes.length===2 && !done && <p className="text-accent">Primero se envía el SL. Si falla el TP, el SL puede quedar activo. Verifica ambas órdenes.</p>}
      {review && !done && !dry && <label><input type="checkbox" checked={approved} disabled={busy} onChange={e=>setApproved(e.target.checked)}/> Revisé el par, el precio y la cantidad en Binance.</label>}
      {done && !error && <p role="status" className="text-ok">Cambio confirmado.</p>}
      {(error || (!done && !valid)) && <p role="alert" className="text-accent">{error || 'Posición sin verificar, modificada o en pausa. Vuelve a abrir el editor.'}</p>}
      <footer>
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
          if (!review || done) close(); else {setReview(null);setApproved(false);}
        }}>{review && !done?'Volver':'Cerrar'}</button>
        {editable && !done && <button type="button" className={cancel?'btn-danger':'btn-primary'}
          disabled={busy || !valid || (!!review && !dry && !approved)} onClick={()=>void submit()}>
          {busy?'Verificando…':review ? dry?'Confirmar simulación':'Confirmar en Binance':cancel?'Revisar cancelación':'Revisar TP / SL'}
        </button>}
      </footer>
    </form>
  </dialog>;
}
