'use client';

import { useEffect, useRef, useState } from 'react';
import { Copy, RotateCcw, Settings, Star, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import {
  engineApi,
  normalizeProfileRisk,
  type EntryPreferences,
  type EntryProfile,
  type EntryProfiles,
} from '@/app/lib/engineClient';
import { formatCurrency, formatPercentage } from '@/app/lib/financialFormatters';

type Props = {
  current: EntryPreferences | null;
  appliedProfileId: string | null;
  apply: (profile: EntryProfile) => void;
};

export function preferencesMatch(a: EntryPreferences, b: EntryPreferences) {
  const ra = normalizeProfileRisk(a);
  const rb = normalizeProfileRisk(b);
  return (
    a.order_type === b.order_type
    && a.sizing_mode === b.sizing_mode
    && ra.risk_unit === rb.risk_unit
    && Math.abs(ra.risk_value - rb.risk_value) < 1e-9
    && a.dist_pct === b.dist_pct
    && a.num_recompras === b.num_recompras
    && a.leverage === b.leverage
    && a.working_type === b.working_type
    && a.trailing === b.trailing
    && a.unload === b.unload
  );
}

function serializeProfile(p: EntryProfile): EntryProfile {
  const { risk_unit, risk_value } = normalizeProfileRisk(p);
  return {
    id: p.id,
    name: p.name,
    order_type: p.order_type,
    sizing_mode: p.sizing_mode,
    risk_unit,
    risk_value,
    risk_pct: risk_unit === 'PERCENT' ? risk_value : null,
    dist_pct: p.dist_pct,
    num_recompras: p.num_recompras,
    leverage: p.leverage,
    working_type: p.working_type,
    trailing: p.trailing,
    unload: p.unload,
  };
}

export function TicketProfiles({ current, appliedProfileId, apply }: Props) {
  const { snapshot, engineOnline } = useEngine();
  const [editing, setEditing] = useState<EntryProfiles | null>(null);
  const profiles = snapshot?.profiles;
  const activeProfile = appliedProfileId
    ? profiles?.items.find((item) => item.id === appliedProfileId) ?? null
    : null;
  const matching = current && profiles?.items.find((item) => preferencesMatch(current, item));
  const modified = Boolean(activeProfile && current && !preferencesMatch(current, activeProfile));

  return (
    <div className="flex flex-wrap items-center gap-1 min-w-0">
      {profiles && profiles.items.length > 0 && (
        <select
          aria-label="Seleccionar perfil rápido"
          disabled={!engineOnline}
          value={activeProfile?.id ?? matching?.id ?? ''}
          onChange={(e) => {
            const found = profiles.items.find((item) => item.id === e.target.value);
            if (found) apply(found);
          }}
          className="console-input h-7 max-w-[140px] px-1.5 text-[11px]"
        >
          <option value="">Sin perfil</option>
          {profiles.items.map((item) => (
            <option key={item.id} value={item.id}>
              {profiles.default_id === item.id ? '★ ' : ''}{item.name}
            </option>
          ))}
        </select>
      )}
      {modified && activeProfile && (
        <>
          <span className="chip chip-accent">Modificado</span>
          <button
            type="button"
            onClick={() => apply(activeProfile)}
            className="btn-quiet min-h-7 px-1.5 text-[11px]"
            title={`Restaurar valores de «${activeProfile.name}»`}
          >
            <RotateCcw size={11} aria-hidden="true" /> Restaurar
          </button>
        </>
      )}
      <button
        type="button"
        className="inline-flex h-7 w-7 items-center justify-center rounded-pill border border-rule bg-paper-3 text-cool hover:border-rule-2 cursor-pointer disabled:text-muted disabled:opacity-60"
        disabled={!profiles || !engineOnline}
        aria-label="Perfiles de operación"
        title={profiles ? 'Gestionar perfiles de operación' : 'Perfiles sin verificar'}
        onClick={() => profiles && setEditing(profiles)}
      >
        <Settings size={13} aria-hidden="true" />
      </button>
      {editing && <Editor current={current} appliedProfileId={appliedProfileId} apply={apply} initial={editing} close={() => setEditing(null)} />}
    </div>
  );
}

function Editor({ current, apply, initial, close }: Props & { initial: EntryProfiles; close: () => void }) {
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<EntryProfile | null>(null);
  const [mode, setMode] = useState<'replace' | 'duplicate' | 'delete' | null>(null);
  const [error, setError] = useState('');
  const stale = !engineOnline || snapshot?.profiles?.revision !== initial.revision;
  const clean = name.trim().replace(/\s+/g, ' ');
  const duplicate = initial.items.some((p) =>
    p.name.toLowerCase() === clean.toLowerCase() && (mode !== 'replace' || p.id !== selected?.id)
  );

  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  async function persist(items: EntryProfile[], defaultId: string | null | undefined) {
    if (pending.current || stale || !snapshot) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const nextDefault = defaultId && items.some((i) => i.id === defaultId) ? defaultId : null;
      const saved = await engineApi.saveProfiles(
        { revision: initial.revision, items: items.map(serializeProfile), default_id: nextDefault },
        snapshot.safety.context,
      );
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

  async function save() {
    if (mode === 'delete' && selected) {
      await persist(initial.items.filter((p) => p.id !== selected.id), initial.default_id);
      return;
    }
    if (mode === 'duplicate' && selected) {
      if (!clean || duplicate) return;
      if (!crypto.randomUUID) {
        setError('Se requiere una conexión segura para duplicar un perfil.');
        return;
      }
      const copy: EntryProfile = { ...selected, id: crypto.randomUUID(), name: clean };
      await persist([...initial.items, copy], initial.default_id);
      return;
    }
    if (!current || !clean || duplicate) return;
    if (!selected && !crypto.randomUUID) {
      setError('Se requiere una conexión segura para crear un perfil.');
      return;
    }
    const item: EntryProfile = { ...current, name: clean, id: selected?.id ?? crypto.randomUUID() };
    const items = selected
      ? initial.items.map((p) => (p.id === selected.id ? item : p))
      : [...initial.items, item];
    await persist(items, initial.default_id);
  }

  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!pending.current) close();
      }}
      className="ticket-dialog"
      aria-labelledby="profiles-title"
    >
      <header>
        <div>
          <h2 id="profiles-title">Perfiles de operación</h2>
          <p className="mt-1 text-muted">{snapshot?.safety.account}</p>
        </div>
        <button className="btn-quiet" aria-label="Cerrar perfiles" disabled={busy} onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="space-y-3 p-4">
        <p className="text-ink-2">
          Al aplicar un perfil se activa la protección. Conservas el par y la dirección. Revisa los precios y el margen antes de continuar.
        </p>
        {stale && <p role="alert" className="text-accent">Lista sin verificar. Cierra y vuelve a abrir los perfiles.</p>}
        {error && <p role="alert" className="text-bad">{error}</p>}
        <fieldset disabled={busy || stale} className="min-w-0 space-y-3">
          {!mode && initial.items.map((p) => {
            const isDefault = initial.default_id === p.id;
            return (
              <div key={p.id} className="space-y-1.5 border-t border-rule pt-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm break-words">{p.name}</h3>
                  {isDefault && <span className="chip chip-accent">Predeterminado</span>}
                </div>
                <Description prefs={p} />
                <div className="flex flex-wrap items-center gap-2.5 text-xs">
                  <button type="button" className="btn-quiet min-h-7 px-2.5" onClick={() => { apply(p); close(); }}>
                    Aplicar
                  </button>
                  <button
                    type="button"
                    className="console-link cursor-pointer inline-flex items-center gap-1"
                    onClick={() => void persist(initial.items, isDefault ? null : p.id)}
                  >
                    <Star size={12} fill={isDefault ? 'currentColor' : 'none'} aria-hidden="true" />
                    {isDefault ? 'Quitar pred.' : 'Predeterminado'}
                  </button>
                  <button
                    type="button"
                    className="console-link cursor-pointer disabled:opacity-50"
                    disabled={!current}
                    onClick={() => {
                      setSelected(p);
                      setName(p.name);
                      setMode('replace');
                    }}
                  >
                    Actualizar
                  </button>
                  <button
                    type="button"
                    className="console-link cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
                    disabled={initial.items.length >= 20}
                    onClick={() => {
                      setSelected(p);
                      setName(`${p.name} copia`.slice(0, 32));
                      setMode('duplicate');
                    }}
                  >
                    <Copy size={11} aria-hidden="true" /> Duplicar
                  </button>
                  <button
                    type="button"
                    className="ml-auto cursor-pointer text-bad"
                    onClick={() => {
                      setSelected(p);
                      setMode('delete');
                    }}
                  >
                    Eliminar
                  </button>
                </div>
              </div>
            );
          })}
          <div className="space-y-3 border-t border-rule pt-3">
            {mode === 'delete' ? (
              <p>¿Eliminar «{selected?.name}» de esta cuenta? Las posiciones y órdenes se conservarán.</p>
            ) : mode === 'duplicate' && selected ? (
              <>
                <h3 className="text-sm">Duplicar «{selected.name}»</h3>
                <Description prefs={selected} />
                <label className="block">
                  Nombre de la copia
                  <input className="console-input mt-1 w-full px-3" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                {duplicate && <p className="text-accent">Ya existe un perfil con ese nombre.</p>}
              </>
            ) : (
              <>
                <h3 className="text-sm">{mode === 'replace' ? `Sustituir «${selected?.name}»` : 'Guardar la configuración actual'}</h3>
                {current ? (
                  <>
                    <Description prefs={current} />
                    <label className="block">
                      Nombre del perfil
                      <input className="console-input mt-1 w-full px-3" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} />
                    </label>
                    {duplicate && <p className="text-accent">Ya existe un perfil con ese nombre.</p>}
                  </>
                ) : (
                  <p className="text-accent">Activa la protección y completa riesgo, distancia y apalancamiento en la boleta para guardar.</p>
                )}
              </>
            )}
            <div className="flex flex-wrap gap-2">
              {mode && (
                <button type="button" className="btn-quiet" onClick={() => { setMode(null); setName(''); setSelected(null); }}>
                  Atrás
                </button>
              )}
              {mode === 'delete' ? (
                <button type="button" className="btn-danger" onClick={save}>Confirmar eliminación</button>
              ) : mode === 'duplicate' ? (
                <button type="button" className="btn-primary" disabled={!clean || duplicate || initial.items.length >= 20} onClick={save}>
                  Guardar copia
                </button>
              ) : (
                current && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!clean || duplicate || (!mode && initial.items.length >= 20)}
                    onClick={save}
                  >
                    {mode ? 'Confirmar cambios' : 'Guardar perfil'}
                  </button>
                )
              )}
              {busy && <span role="status">Guardando…</span>}
            </div>
            <p className="text-muted">{initial.items.length} de 20 perfiles. Se guardan en el motor para esta cuenta y modo.</p>
          </div>
        </fieldset>
      </div>
    </dialog>
  );
}

function Description({ prefs: p }: { prefs: EntryPreferences }) {
  const { risk_unit, risk_value } = normalizeProfileRisk(p);
  const riskLabel = risk_unit === 'USDT'
    ? `riesgo fijo ${formatCurrency(risk_value, { digits: 2, unit: 'USDT' })}`
    : `riesgo ${formatPercentage(risk_value, { digits: 2 })}`;
  return (
    <p className="text-muted leading-relaxed">
      {p.order_type === 'LIMIT' ? 'Límite' : 'Mercado'} por {p.sizing_mode === 'by_trigger' ? 'gatillo' : p.sizing_mode === 'by_size' ? 'margen' : 'tamaño'},
      {' '}{riskLabel}, {p.leverage}×, {p.num_recompras} recompras{p.num_recompras ? ` al ${formatPercentage(p.dist_pct, { digits: 2 })}` : ''}.
      {' '}{p.working_type === 'MARK_PRICE' ? 'Mark Price' : 'Last Price'}{p.trailing && ', trailing asistido'}{p.unload && ', descarga en equilibrio'}.
    </p>
  );
}
