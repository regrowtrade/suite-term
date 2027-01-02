'use client';

import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { saveCapital, type getStats } from '@/app/actions';
import { balanceBefore, localDay, validUSD } from '@/app/lib/capital';

export type DashboardStats = NonNullable<Awaited<ReturnType<typeof getStats>>['data']>;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (value: number) => usd.format(value);
export const percent = (value: number | null) =>
  value === null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;

type Props = { stats: DashboardStats; onSaved: () => void };

export function MovementDialog({ stats, onSaved, onClose, name }: Props & { onClose: () => void; name: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [type, setType] = useState<'withdraw' | 'deposit'>('withdraw');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [opened] = useState(() => new Date());
  const [date, setDate] = useState(() => `${localDay(+opened)}T${opened.toTimeString().slice(0, 8)}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const at = new Date(date).getTime();
  // With second precision, include all trades already settled in that second.
  const instant = Math.min(at + 999, +opened);
  const before = balanceBefore(stats.events, +stats.initialBalance, instant + 1);
  const delta = (type === 'withdraw' ? -1 : 1) * Number(amount);
  const valid = validUSD(amount) && Number(amount) > 0 && Number.isFinite(at) && at <= +opened;
  const overdraft = valid && before + delta < -0.00000001 && type === 'withdraw';

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !valid || overdraft) return;
    setBusy(true);
    try {
      const result = await saveCapital(stats.accountId, stats.version, { type, amount, note, at: instant });
      if (result.error) setError(result.error);
      else { onClose(); onSaved(); }
    } catch {
      setError('Verifica el historial antes de reintentar.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="movement-title" onCancel={e => busy ? e.preventDefault() : onClose()}
      className="m-auto w-[min(94vw,440px)] bg-paper-2 text-ink border border-rule-2 backdrop:bg-black/65">
      <form onSubmit={submit} className="space-y-4 p-5 text-xs">
        <div className="flex justify-between gap-3">
          <div>
            <h2 id="movement-title" className="text-base font-medium">Movimientos de capital</h2>
            <p className="mt-1 text-muted">{name} · Saldo actual {money(+stats.currentBalance)}</p>
          </div>
          <button type="button" disabled={busy} onClick={onClose} aria-label="Cerrar"><X size={16} /></button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {(['deposit', 'withdraw'] as const).map(value => (
            <button key={value} type="button" aria-pressed={value === type}
              className={type === value ? 'btn-primary' : 'btn-quiet'}
              onClick={() => { setType(value); setError(''); }}>{value === 'deposit' ? 'Depósito' : 'Retiro'}</button>
          ))}
        </div>
        <label className="block">Monto (USD)
          <input className="console-input measured w-full p-2 mt-1 text-base" type="number" step="0.01"
            min="0.01" max="999999999999.99" required value={amount} placeholder="0.00"
            onChange={e => setAmount(e.target.value)} />
        </label>
        <label className="block">Fecha y hora local
          <input type="datetime-local" step="1" required className="console-input measured w-full p-2 mt-1"
            value={date} onChange={e => setDate(e.target.value)} />
        </label>
        <label className="block">Nota (opcional)
          <input className="console-input w-full p-2 mt-1" maxLength={240} value={note} onChange={e => setNote(e.target.value)} />
        </label>
        <div className="border-y border-rule py-3 space-y-2 measured" aria-live="polite">
          <p className="flex justify-between">Saldo previo al movimiento <span>{date ? money(before) : '—'}</span></p>
          <p className="flex justify-between">Saldo posterior <span>{valid ? money(before + delta) : '—'}</span></p>
          <p className="flex justify-between text-cool">Nuevo saldo actual <span>{valid ? money(+stats.currentBalance + delta) : '—'}</span></p>
        </div>
        <p className="text-muted">Solo registra el movimiento en el diario. No transfiere fondos en Binance.</p>
        {(overdraft || at > +opened || error) && <p role="alert" className="text-bad">
          {overdraft ? 'Saldo insuficiente en esa fecha.' : at > +opened ? 'Selecciona una fecha anterior a la apertura del formulario.' : error}
        </p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-quiet" disabled={busy} onClick={onClose}>Cancelar</button>
          <button type="submit" disabled={busy || !valid || overdraft} className="btn-primary">
            {busy ? 'Guardando…' : type === 'withdraw' ? 'Registrar retiro' : 'Registrar depósito'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function CapitalHistory({ stats, onSaved }: Props) {
  const [filter, setFilter] = useState('all');
  const [month, setMonth] = useState('');
  const [limit, setLimit] = useState(10);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const balances = new Map(stats.events.filter(e => e.kind === 'cash').map(e => [e.id, e.balance]));
  const entries = stats.movements.filter(m => (!month || localDay(+m.occurredAt).startsWith(month)) &&
    (filter === 'all' || (filter === 'deposit' ? +m.amount > 0 : +m.amount < 0)));

  async function cancel(id: number, amount: string) {
    if (busy || !window.confirm(`¿Anular el movimiento de ${money(+amount)}? Se recalcularán los saldos desde esa fecha y se conservará el registro.`)) return;
    setBusy(true);
    setError('');
    try {
      const result = await saveCapital(stats.accountId, stats.version, { type: 'void', id });
      if (result.error) setError(result.error);
      else onSaved();
    } catch {
      setError('Verifica el historial antes de reintentar.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="console-panel text-xs">
      <div className="p-5 flex flex-wrap justify-between gap-3 items-center">
        <div>
          <h2 className="text-base font-medium">Historial de capital</h2>
          <p className="text-muted mt-1">Apertura {money(+stats.initialBalance)} · Cuenta #{stats.accountId} · Hora local</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select className="console-input p-2" aria-label="Tipo de movimiento" value={filter}
            onChange={e => { setFilter(e.target.value); setLimit(10); }}>
            <option value="all">Todos los tipos</option><option value="withdraw">Retiros</option><option value="deposit">Depósitos</option>
          </select>
          <input type="month" aria-label="Mes del movimiento" value={month} className="console-input p-2"
            onChange={e => { setMonth(e.target.value); setLimit(10); }} />
          {month && <button className="btn-quiet" onClick={() => setMonth('')}>Todos los meses</button>}
        </div>
      </div>
      {error && <p role="alert" className="px-5 pb-3 text-bad">{error}</p>}
      {!entries.length ? <p className="px-5 pb-5 text-muted">Sin movimientos para esta selección.</p> :
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-left">
            <thead className="text-muted bg-paper-3"><tr>
              {['Fecha', 'Tipo', 'Monto', 'Saldo posterior', 'Nota', 'Registro'].map(label =>
                <th className="px-5 py-3 font-medium" key={label}>{label}</th>)}
            </tr></thead>
            <tbody>{entries.slice(0, limit).map(m => (
              <tr key={m.id} className={`border-t border-rule ${m.voidedAt ? 'text-muted' : ''}`}>
                <td className="px-5 py-3 measured">{m.occurredAt.toLocaleString('es')}</td>
                <td className="px-5">{+m.amount > 0 ? 'Depósito' : 'Retiro'}</td>
                <td className="px-5 measured">{money(+m.amount)}</td>
                <td className="px-5 measured">{balances.has(m.id) ? money(balances.get(m.id)!) : '—'}</td>
                <td className="px-5 max-w-60 whitespace-normal break-words">{m.note || '—'}</td>
                <td className="px-5"><details>
                  <summary className="cursor-pointer">{m.voidedAt ? 'Anulado' : 'Ver detalle'}</summary>
                  <p className="my-2">Creado: {m.createdAt.toLocaleString('es')}</p>
                  {m.voidedAt ? <p>Anulado: {m.voidedAt.toLocaleString('es')}</p> :
                    <button className="btn-quiet" disabled={busy} onClick={() => void cancel(m.id, m.amount)}>Anular movimiento</button>}
                </details></td>
              </tr>
            ))}</tbody>
          </table>
          {entries.length > limit && <button className="btn-quiet m-3" onClick={() => setLimit(limit + 10)}>Ver más</button>}
        </div>}
    </section>
  );
}
