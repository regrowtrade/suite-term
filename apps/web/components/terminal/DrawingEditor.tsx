'use client';

import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import { Copy, GripVertical, Lock, LockOpen, Settings2, Trash2, X } from 'lucide-react';
import { makeId, type ChartDrawing } from './ChartDrawingLayer';
import { FIB_LEVELS } from './chartFibonacci';
import { movePosition, positionError, positionStats, roundLevel, type PositionDrawing } from './chartPosition';
import { getNumberLocaleMode, parseUserDecimal } from '@/app/lib/financialFormatters';

const TEMPLATE = 'regrow.chart.fib-template';
const ratios = FIB_LEVELS.map(l => l.ratio);
const palette = ['cool', 'ok', 'bad', 'accent', 'ink', 'muted'];

type Props = {
  editRef: Ref<() => void>;
  drawing: ChartDrawing;
  wallet: number | null;
  tickSize: string | null;
  symbol: string;
  onSave: (drawing: ChartDrawing) => void;
  onCopy: (drawing: ChartDrawing) => void;
  onDelete: () => void;
  onClose: () => void;
  onPrepare?: (drawing: PositionDrawing, risk: number) => void;
};

function Field({label, value, change, onFocus}: {
  label: string; value: number; change: (n: number) => void; onFocus?: () => void;
}) {
  return <label>{label}
    <input type="number" required step="any" defaultValue={Number.isFinite(value) ? value : ''}
      onFocus={onFocus} onChange={e => change(e.target.valueAsNumber)} />
  </label>;
}

function invalid(d: ChartDrawing) {
  if ('entry' in d) return positionError(d);
  if (d.kind === 'hline') return d.price > 0 ? '' : 'Indica un precio positivo.';
  if (![d.p1.price,d.p2.price,d.p1.time,d.p2.time].every(v => Number.isFinite(v) && v>0)) return 'Revisa las coordenadas.';
  if (d.kind === 'channel' && (d.p1.time === d.p2.time || !d.offset || Math.min(d.p1.price,d.p2.price)+d.offset <= 0)) return 'Canal sin anchura o con precios inválidos.';
  if (d.kind === 'fib' && d.ratios?.length === 0) return 'Selecciona al menos un nivel.';
  return '';
}

function duplicate(d: ChartDrawing) {
  const id = makeId(d.kind);
  if ('entry' in d) {
    const offset = Math.max(1, Math.round((d.end-d.start)/3));
    return {...d, id, start:d.start+offset, end:d.end+offset};
  }
  if (d.kind === 'hline') return {...d, id, price:d.price*1.002};
  const offset = d.p1.price*0.002;
  return {...d, id, p1:{...d.p1,price:d.p1.price+offset}, p2:{...d.p2,price:d.p2.price+offset}};
}

export function DrawingEditor({drawing, editRef, wallet, tickSize, symbol, onSave, onCopy, onDelete, onClose, onPrepare}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft,setDraft] = useState(drawing);
  const [revision,setRevision] = useState(0);
  const [stopRevision,setStopRevision] = useState(0);
  const [riskText,setRiskText] = useState('');
  const [fixed,setFixed] = useState(false);
  const sizingStop = useRef<number | null>(null);
  const [ratio,setRatio] = useState('');
  const [notice,setNotice] = useState('');
  const [custom,setCustom] = useState<number[]>([]);
  const position = 'entry' in draft ? draft : null;
  const capital = position?.capital ?? wallet;
  const stats = position && positionStats(position,wallet);
  const parsedRisk = parseUserDecimal(riskText);
  const error = position && !parsedRisk.ok ? parsedRisk.reason : invalid(draft);
  const tooHigh = !!(stats && wallet != null && stats.risk > wallet * 0.5);
  const formatInput = (value: number) => value.toLocaleString(getNumberLocaleMode()==='es'?'es-ES':'en-US',{useGrouping:false,maximumFractionDigits:8});
  function changeRisk(text:string, inUsdt:boolean) {
    if (!position) return;
    setRiskText(text);
    setFixed(inUsdt);
    const parsed = parseUserDecimal(text);
    const value = parsed.ok ? parsed.value : NaN;
    setDraft({...position, riskUsdt:inUsdt ? value : undefined, riskPct:inUsdt ? 1 : value});
  }
  const levels = draft.ratios ?? ratios;
  const grip = useRef<{ x: number; y: number } | null>(null);
  const setLevels = (values:number[]) => setDraft({...draft,ratios:[...new Set(values)].sort((a,b)=>a-b)});
  const show = () => {
    if (drawing.locked || dialog.current?.open) return;
    setDraft(drawing);
    if ('entry' in drawing) {
      setFixed(drawing.riskUsdt != null);
      setRiskText(formatInput(drawing.riskUsdt ?? drawing.riskPct));
    }
    setNotice('');
    setRevision(v => v+1);
    dialog.current?.showModal();
  };
  useImperativeHandle(editRef,()=>show);
  const commit = (prepare:boolean) => {
    if (error) return;
    if (prepare && (!position || !stats || !onPrepare || (position.mode==='coverage' && tooHigh))) return;
    onSave(draft);
    dialog.current?.close();
    if (prepare && position && stats) onPrepare?.(position, stats.risk);
  };
  function template(save:boolean) {
    try {
      if (save) {
        localStorage.setItem(TEMPLATE,JSON.stringify({levels,reverse:!!draft.reverse,right:!!draft.right,bands:draft.bands}));
        setNotice('Plantilla guardada en este navegador.');
      } else {
        const data = JSON.parse(localStorage.getItem(TEMPLATE) ?? 'null');
        if (!Array.isArray(data?.levels) || !data.levels.length || !data.levels.every(Number.isFinite)) throw Error();
        setDraft({...draft,ratios:data.levels,reverse:!!data.reverse,right:!!data.right,bands:data.bands !== false});
        setNotice('Plantilla cargada.');
      }
    } catch { setNotice('No se pudo acceder a la plantilla.'); }
  }
  return <>
    <div className="drawing-selection" role="toolbar" aria-label="Editar dibujo">
      <span className="drawing-grip" title="Arrastrar barra de edición"
        onPointerDown={e => {
          const box = e.currentTarget.parentElement!.getBoundingClientRect();
          grip.current = { x: e.clientX - box.left, y: e.clientY - box.top };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onLostPointerCapture={() => { grip.current = null; }}
        onPointerMove={e => {
          if (!grip.current) return;
          const bar = e.currentTarget.parentElement!;
          const box = bar.parentElement!.getBoundingClientRect();
          bar.style.left = `clamp(0px, ${e.clientX - box.left - grip.current.x}px, 100% - ${bar.offsetWidth}px)`;
          bar.style.top = `clamp(0px, ${e.clientY - box.top - grip.current.y}px, 100% - ${bar.offsetHeight}px)`;
          bar.style.transform = 'none';
        }}><GripVertical size={16}/></span>
      {drawing.kind !== 'long' && drawing.kind !== 'short' && <select aria-label="Grosor de línea" disabled={drawing.locked}
        value={drawing.width ?? 1} onChange={e => onSave({...drawing, width:Number(e.target.value)})}>
        {[1,2,3,4].map(n => <option key={n} value={n}>{n} px</option>)}
      </select>}
      <button type="button" disabled={drawing.locked} onClick={show} aria-label="Configurar dibujo" title="Configurar dibujo">
        <Settings2 size={15}/>{'entry' in drawing && `Editar riesgo · ${drawing.riskUsdt != null ? `${drawing.riskUsdt} USDT` : `${drawing.riskPct}%`}`}
      </button>
      <button type="button" aria-label={drawing.locked ? 'Desbloquear' : 'Bloquear'} onClick={()=>onSave({...drawing,locked:!drawing.locked})}>
        {drawing.locked ? <Lock size={15}/> : <LockOpen size={15}/>}
      </button>
      <button type="button" aria-label="Duplicar" onClick={()=>onCopy(duplicate(drawing))}><Copy size={14}/></button>
      <button type="button" disabled={drawing.locked} aria-label="Borrar" onClick={onDelete}><Trash2 size={14}/></button>
      <button type="button" aria-label="Deseleccionar" onClick={onClose}><X size={15}/></button>
    </div>
    <dialog className="drawing-settings" ref={dialog} aria-label="Propiedades del dibujo">
      <form key={revision} onSubmit={e=>{e.preventDefault();commit(false);}}>
        <header><h3>{position ? `${position.kind === 'long'?'Long':'Short'} / ${symbol}` : `Dibujo / ${symbol}`}</h3>
          <button type="button" aria-label="Cerrar propiedades" onClick={()=>dialog.current?.close()}><X size={16}/></button>
        </header>
        {position && <>
          <div className="ticket-options">
            <button type="button" aria-pressed={position.mode==='stop'} onClick={()=>setDraft({...position,mode:'stop',
              distance:position.distance > 0 && position.distance <= 50 ? position.distance : 1})}>Stop loss</button>
            <button type="button" aria-pressed={position.mode==='coverage'} onClick={()=>{
              setDraft({...position,mode:'coverage',stop:position.initialStop ?? position.stop,initialStop:undefined});
              setStopRevision(n=>n+1);
            }}>Cobertura reGrow</button>
          </div>
          <section className="drawing-risk">
            <label htmlFor="drawing-risk-value">¿Cuánto quieres arriesgar?</label>
            <div className="drawing-grid">
              <input id="drawing-risk-value" inputMode="decimal" autoComplete="off" required
                value={riskText} onFocus={e=>e.target.select()} onChange={e=>changeRisk(e.target.value,fixed)}/>
              <div className="ticket-options">
                <button type="button" aria-pressed={fixed} onClick={()=>{
                  if (!fixed) changeRisk(stats ? formatInput(stats.risk) : '',true);
                }}>USDT</button>
                <button type="button" aria-pressed={!fixed} onClick={()=>{
                  if (fixed) changeRisk(stats && capital ? formatInput(stats.risk*100/capital) : '',false);
                }}>%</button>
              </div>
            </div>
            <div className="drawing-levels">
              {(fixed ? [5,10,25,50,100] : [0.5,1,2,3,5]).map(value=>
                <button type="button" key={value} onClick={()=>changeRisk(formatInput(value),fixed)}>
                  {value}{fixed?' USDT':'%'}
                </button>)}
            </div>
            {stats && <strong className="measured">{formatInput(stats.risk)} USDT
              {capital ? ` · ${(stats.risk*100/capital).toFixed(2)} %` : ''} · Cant. {Number(stats.qty.toPrecision(7))}</strong>}
            {error && <p role="alert" className="text-bad">{error}</p>}
            {tooHigh && position.mode==='coverage' && <p className="text-bad">El riesgo supera el 50 % del saldo de la cuenta.</p>}
          </section>
          <div className="drawing-grid">
            <Field label="Entrada" value={position.entry} change={entry=>setDraft(movePosition(position,{entry}))}/>
            <Field key={stopRevision} label={position.mode==='stop'?'Stop loss':'Gatillo'} value={position.stop}
              onFocus={()=>{sizingStop.current=position.initialStop ?? position.stop;}}
              change={stop=>setDraft(movePosition({...position,stop:sizingStop.current ?? position.stop},{stop}))}/>
            <Field label="Objetivo gráfico" value={position.target} change={target=>setDraft({...position,target})}/>
            <Field label="Apalancamiento ×" value={position.leverage} change={leverage=>setDraft({...position,leverage})}/>
            <label>Capital USDT
              <input type="number" min="0" step="any" placeholder={wallet ? String(wallet) : 'Manual'}
                defaultValue={position.capital} onChange={e=>setDraft({...position,capital:e.target.value===''?undefined:e.target.valueAsNumber})}/>
            </label>
            {position.mode==='stop' && <button type="button" disabled={!!error} onClick={()=>{
              setDraft(movePosition(position,{stop:position.initialStop ?? position.entry}));
              setStopRevision(n=>n+1);
            }}>{position.initialStop != null ? 'Restaurar SL inicial' : 'SL a entrada (BE)'}</button>}
            {position.mode==='coverage' && <>
              <label>Recompras
                <select value={position.rebuys} onChange={e=>setDraft({...position,rebuys:Number(e.target.value)})}>
                  {[0,1,2].map(n=><option key={n}>{n}</option>)}
                </select>
              </label>
              <Field label="Distancia %" value={position.distance} change={distance=>setDraft({...position,distance})}/>
            </>}
          </div>
          {position.initialStop != null && stats && <p className="text-ok">SL inicial {position.initialStop} · Cantidad conservada. PnL bruto al stop: {stats.stopPnl.toFixed(2)} USDT.</p>}
          <p>{position.capital == null ? wallet ? 'Capital de la billetera verificada.' : 'Billetera sin verificar.' : 'Capital manual.'} El riesgo se transfiere como importe fijo en USDT.</p>
          {!onPrepare && <p className="text-accent">Espera la verificación de la cuenta para pasar a la boleta.</p>}
          {stats ? <dl className="drawing-grid">
            {[
              ['Cantidad inicial',Number(stats.qty.toPrecision(7))],['Riesgo / beneficio en USDT',`1 : ${stats.rr.toFixed(2)}`],
              ['Nominal inicial',stats.notional.toFixed(2)],['Margen inicial',stats.margin.toFixed(2)],
              ['Riesgo inicial',stats.risk.toFixed(2)],['Ganancia sin recompras',stats.reward.toFixed(2)],
              ...(stats.levels.length ? [['Cantidad total',Number(stats.totalQty.toPrecision(7))],['Margen total',stats.totalMargin.toFixed(2)],
                ['Precio medio',roundLevel(stats.avg,tickSize)],['Distancias de precio',`1 : ${stats.priceRatio.toFixed(2)}`],
                ...stats.levels.map((price,i)=>[`Recompra ${i+1}`,roundLevel(price,tickSize)])] : []),
            ].map(([label,value])=><div key={label}><dt>{label}</dt><dd className="measured">{value}</dd></div>)}
          </dl> : !error && <p className="text-accent">Indica capital y riesgo para calcular el tamaño.</p>}
          <p>Importes en USDT antes de comisiones, deslizamiento y redondeos.
            {!!stats?.levels.length && ' El ratio compara el riesgo con todas las recompras y la ganancia si el precio llega directo a la meta.'}</p>
          {stats && capital != null && stats.totalMargin > capital &&
            <p className="text-accent">El margen estimado supera el capital indicado.</p>}
          <p className="text-accent">{position.mode==='stop'
            ? 'Solo simulación. La boleta mostrará el stop y el objetivo sin habilitar el envío.'
            : `El gatillo abre una cobertura, no cierra la posición. El objetivo dibujado es visual. ${stats && !stats.cleanTarget ? 'Sin TP automático válido.' : `El motor calcula su TP a 1:1,5 en precio${stats?.cleanTarget ? ` (${roundLevel(stats.cleanTarget,tickSize)})` : ''}.`} Revisa el plan antes de confirmar.`}</p>
        </>}
        {draft.kind==='hline' && <Field label="Precio" value={draft.price} change={price=>setDraft({...draft,price})}/>}
        {'p1' in draft && <div className="drawing-grid">
          {(['p1','p2'] as const).map((point,index)=><div key={point}>
            <Field label={`Precio ${index+1}`} value={draft[point].price} change={price=>setDraft({...draft,[point]:{...draft[point],price}})}/>
            <label>Fecha local {index+1}<input type="datetime-local" step="1" required
              defaultValue={Number.isFinite(draft[point].time) ? new Date((draft[point].time-new Date(draft[point].time*1000).getTimezoneOffset()*60)*1000).toISOString().slice(0,19) : ''}
              onChange={e=>setDraft({...draft,[point]:{...draft[point],time:Date.parse(e.target.value)/1000}})}/></label>
          </div>)}
          {draft.kind==='channel' && <Field label="Desplazamiento" value={draft.offset} change={offset=>setDraft({...draft,offset})}/>}
          {(['left','right'] as const).map(dir=><label key={dir}><input type="checkbox" checked={!!draft[dir]}
            onChange={e=>setDraft({...draft,[dir]:e.target.checked})}/> Extender {dir==='left'?'izquierda':'derecha'}</label>)}
        </div>}
        {draft.kind==='fib' && <>
          <label><input type="checkbox" checked={!!draft.reverse} onChange={e=>setDraft({...draft,reverse:e.target.checked})}/> Invertir Fibonacci</label>
          <label><input type="checkbox" checked={draft.bands !== false} onChange={e=>setDraft({...draft,bands:e.target.checked})}/> Colorear zonas entre niveles</label>
          <div className="drawing-levels">
            {[...new Set([...ratios,0.705,...custom,...levels])].sort((a,b)=>a-b).map(n=><button key={n} type="button" aria-pressed={levels.includes(n)}
              onClick={()=>setLevels(levels.includes(n)?levels.filter(v=>v!==n):[...levels,n])}>{n}</button>)}
          </div>
          <div className="drawing-grid">
            <input aria-label="Nuevo nivel" placeholder="Ej. 0.65" value={ratio} onChange={e=>setRatio(e.target.value)}/>
            <button type="button" onClick={()=>{
              const n=Number(ratio.replace(',','.'));
              if (!ratio.trim() || !Number.isFinite(n)) return;
              setCustom([...custom,n]); setLevels([...levels,n]); setRatio('');
            }}>Añadir nivel</button>
            <button type="button" disabled={!!error} onClick={()=>template(true)}>Guardar plantilla</button>
            <button type="button" onClick={()=>template(false)}>Cargar plantilla</button>
          </div>
          {notice && <p role="status">{notice}</p>}
        </>}
        <div className="drawing-levels">
          <button type="button" onClick={()=>setDraft({...draft,color:undefined})}>Automático</button>
          {palette.map((tone,i)=><button type="button" key={tone} aria-label={['Azul','Verde','Rojo','Ámbar','Texto','Gris'][i]}
            aria-pressed={draft.color===`var(--color-${tone})`} onClick={()=>setDraft({...draft,color:`var(--color-${tone})`})}>
              <span style={{display:'block',width:15,height:15,background:`var(--color-${tone})`}}/>
            </button>)}
        </div>
        <div className="drawing-grid">
          <label>Grosor<select value={draft.width ?? 1} onChange={e=>setDraft({...draft,width:Number(e.target.value)})}>
            {[1,2,3,4].map(n=><option key={n} value={n}>{n} px</option>)}</select></label>
          <label>Trazo<select value={draft.dash ?? ''} onChange={e=>setDraft({...draft,dash:e.target.value})}>
            <option value="">Continuo</option><option value="6 4">Discontinuo</option><option value="2 3">Puntos</option></select></label>
        </div>
        {draft.kind!=='hline' && draft.kind!=='trendline' && <label>Opacidad
          <input type="range" min="0" max="1" step="0.01" value={draft.opacity ?? (draft.kind==='fib'?0.95:position?0.21:0.12)}
            onChange={e=>setDraft({...draft,opacity:Number(e.target.value)})}/></label>}
        {!position && error && <p role="alert" className="text-bad">{error}</p>}
        <footer>
          <button type="submit" className="btn-quiet" disabled={!!error}>Guardar dibujo</button>
          {position && <button type="button" className="btn-primary" disabled={!stats || !onPrepare || !!error || (position.mode==='coverage' && tooHigh)}
            onClick={()=>commit(true)}>{position.mode==='stop'?'Simular en boleta':'Preparar orden'}</button>}
        </footer>
      </form>
    </dialog>
  </>;
}
