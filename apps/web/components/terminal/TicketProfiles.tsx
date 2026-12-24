'use client';

import { useEffect, useRef, useState } from 'react';
import { Bookmark, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, type EntryPreferences, type EntryProfile, type EntryProfiles } from '@/app/lib/engineClient';

type Props = {
  current: EntryPreferences | null;
  apply: (profile: EntryProfile) => void;
};

function matches(a: EntryPreferences, b: EntryPreferences) {
  return (Object.keys(a) as (keyof EntryPreferences)[]).every(key => a[key] === b[key]);
}

export function TicketProfiles({ current, apply }: Props) {
  const { snapshot, engineOnline } = useEngine();
  const [editing, setEditing] = useState<EntryProfiles | null>(null);
  const profiles = snapshot?.profiles;
  const matching = current && profiles?.items.find(item => matches(current, item));
  return <>
    <button type="button" className="inline-flex h-8 min-w-0 items-center gap-1.5 text-cool cursor-pointer disabled:text-muted"
      disabled={!profiles || !engineOnline} aria-label="Perfiles de operación"
      onClick={() => profiles && setEditing(profiles)}>
      <Bookmark size={14} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{profiles ? matching?.name ?? 'Perfiles' : 'Perfiles sin verificar'}</span>
    </button>
    {editing && <Editor current={current} apply={apply} initial={editing} close={() => setEditing(null)} />}
  </>;
}

function Editor({ current, apply, initial, close }: Props & { initial: EntryProfiles; close: () => void }) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<EntryProfile | null>(null);
  const [mode, setMode] = useState<'replace' | 'delete' | null>(null);
  const [error, setError] = useState('');
  const stale = !engineOnline || snapshot?.profiles?.revision !== initial.revision;
  const clean = name.trim().replace(/\s+/g, ' ');
  const duplicate = initial.items.some(p => p.name.toLowerCase() === clean.toLowerCase() &&
    (mode !== 'replace' || p.id !== selected?.id));
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  async function save() {
    if (pending.current || stale || !snapshot) return;
    let items: EntryProfile[];
    if (mode === 'delete' && selected) {
      items = initial.items.filter(p => p.id !== selected.id);
    } else {
      if (!current || !clean || duplicate) return;
      if (!selected && !crypto.randomUUID) {
        setError('Se requiere una conexión segura para crear un perfil.');
        return;
      }
      const item = { ...current, name: clean, id: selected?.id ?? crypto.randomUUID() };
      items = selected ? initial.items.map(p => p.id === selected.id ? item : p) : [...initial.items, item];
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const saved = await engineApi.saveProfiles({revision:initial.revision, items}, snapshot.safety.context);
      if (saved.revision !== initial.revision + 1) throw Error('Guardado sin confirmar.');
      await refreshSnapshot();
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se confirmó el cambio.');
      await refreshSnapshot();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <dialog ref={ref} onCancel={e => { e.preventDefault(); if (!pending.current) close(); }}
    className="ticket-dialog" aria-labelledby="profiles-title">
    <header>
      <div><h2 id="profiles-title">Perfiles de operación</h2>
        <p className="mt-1 text-muted">{snapshot?.safety.account}</p></div>
      <button className="btn-quiet" aria-label="Cerrar perfiles" disabled={busy} onClick={close}><X size={16}/></button>
    </header>
    <div className="space-y-3 p-4">
      <p className="text-ink-2">Al aplicar un perfil se activa la protección. Conservas el par y la dirección. Revisa los precios y el margen antes de continuar.</p>
      {stale && <p role="alert" className="text-accent">Lista sin verificar. Cierra y vuelve a abrir los perfiles.</p>}
      {error && <p role="alert" className="text-bad">{error}</p>}
      <fieldset disabled={busy || stale} className="min-w-0 space-y-3">
        {!mode && initial.items.map(p => <div key={p.id} className="space-y-1 border-t border-rule pt-3">
          <h3 className="text-sm break-words">{p.name}</h3>
          <Description prefs={p}/>
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn-quiet" onClick={() => { apply(p); close(); }}>Aplicar</button>
            <button className="console-link cursor-pointer disabled:opacity-50" disabled={!current}
              onClick={() => { setSelected(p); setName(p.name); setMode('replace'); }}>Actualizar</button>
            <button className="ml-auto cursor-pointer text-bad" onClick={() => { setSelected(p); setMode('delete'); }}>Eliminar</button>
          </div>
        </div>)}
        <div className="space-y-3 border-t border-rule pt-3">
          {mode === 'delete' ? <p>¿Eliminar «{selected?.name}» de esta cuenta? Las posiciones y órdenes se conservarán.</p> :
            <>
              <h3 className="text-sm">{mode === 'replace' ? `Sustituir «${selected?.name}»` : 'Guardar la configuración actual'}</h3>
              {current ? <>
                <Description prefs={current}/>
                <label className="block">Nombre del perfil
                  <input className="console-input mt-1 w-full px-3" maxLength={32} value={name} onChange={e => setName(e.target.value)} />
                </label>
                {duplicate && <p className="text-accent">Ya existe un perfil con ese nombre.</p>}
              </> : <p className="text-accent">Activa la protección y completa riesgo, distancia y apalancamiento en la boleta para guardar.</p>}
            </>}
          <div className="flex flex-wrap gap-2">
            {mode && <button className="btn-quiet" onClick={() => { setMode(null); setName(''); setSelected(null); }}>Atrás</button>}
            {mode === 'delete' ? <button className="btn-danger" onClick={save}>Confirmar eliminación</button> :
              current && <button className="btn-primary" disabled={!clean || duplicate || (!mode && initial.items.length >= 20)}
                onClick={save}>{mode ? 'Confirmar cambios' : 'Guardar perfil'}</button>}
            {busy && <span role="status">Guardando…</span>}
          </div>
          <p className="text-muted">{initial.items.length} de 20 perfiles. Se guardan en el motor para esta cuenta y modo.</p>
        </div>
      </fieldset>
    </div>
  </dialog>;
}

function Description({ prefs: p }: { prefs: EntryPreferences }) {
  return <p className="text-muted leading-relaxed">{p.order_type === 'LIMIT' ? 'Límite' : 'Mercado'} por {p.sizing_mode === 'by_trigger' ? 'gatillo' : 'margen'},
    {' '}riesgo {p.risk_pct} %, {p.leverage}×, {p.num_recompras} recompras{p.num_recompras ? ` al ${p.dist_pct} %` : ''}.
    {' '}{p.working_type === 'MARK_PRICE' ? 'Mark Price' : 'Last Price'}{p.trailing && ', trailing asistido'}{p.unload && ', descarga en equilibrio'}.</p>;
}
