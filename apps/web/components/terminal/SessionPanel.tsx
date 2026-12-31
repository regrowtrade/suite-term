'use client';

import { useEffect, useRef, useState } from 'react';
import { CalendarClock, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, EngineSnapshot, SessionStatus } from '@/app/lib/engineClient';
import { amount } from './EntrySummary';

const RESET_PHRASE = 'NUEVA SESION';

function pnlTone(value: string | null): string {
  if (value == null) return '';
  const numeric = Number(value);
  return numeric > 0 ? 'text-ok' : numeric < 0 ? 'text-bad' : '';
}

export function SessionAlertsBanner() {
  const { snapshot, engineOnline } = useEngine();
  const session = snapshot?.session;
  if (!snapshot || !session) return null;
  const fresh = engineOnline && snapshot.fresh;
  const active = fresh && session.status === 'active';
  const blocked = active ? session.blocked : [];
  if (session.status !== 'corrupt' && fresh && blocked.length === 0) return null;
  return (
    <div className="space-y-1 text-xs">
      {session.status === 'corrupt' && (
        <p role="alert" className="text-bad">{session.error || 'El estado de sesión no se puede leer.'}</p>
      )}
      {!fresh && session.status !== 'corrupt' && (
        <p role="alert" className="text-accent">
          Saldo de sesión sin verificar. Las entradas quedan bloqueadas hasta confirmar los datos.
        </p>
      )}
      {blocked.map((reason) => (
        <p key={reason} role="alert" className="text-accent">{reason}</p>
      ))}
    </div>
  );
}

export function SessionPanel({ compact = false, pill = false }: { compact?: boolean; pill?: boolean } = {}) {
  const { snapshot, engineOnline } = useEngine();
  const [open, setOpen] = useState(false);
  const session = snapshot?.session;
  if (!snapshot || !session) return null;
  const fresh = engineOnline && snapshot.fresh;
  const active = fresh && session.status === 'active';
  const blocked = active ? session.blocked : [];
  const limits = snapshot.safety.limits;
  const sessionLimitsConfigured = limits.daily_loss != null || limits.daily_trades != null || limits.equity_loss != null;

  if (pill) {
    const toneClass = session.status === 'corrupt' || blocked.length > 0
      ? 'border-bad bg-bad-soft text-bad'
      : active
        ? sessionLimitsConfigured
          ? 'border-ok bg-ok-soft text-ok'
          : 'border-rule bg-paper-3 text-ink-2 hover:border-rule-2 hover:text-ink'
        : 'border-accent bg-accent-soft text-accent';
    const shortStatus = session.status === 'corrupt'
      ? 'Sesión ilegible'
      : blocked.length > 0
        ? `${blocked.length} bloq.`
        : active
          ? limits.daily_trades
            ? `${session.entries ?? 0}/${limits.daily_trades}`
            : sessionLimitsConfigured
              ? 'OK'
              : 'Sin límites'
          : 'Sin verif.';
    return (
      <>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Controles de sesión"
          title={`Sesión UTC ${session.date ?? '—'} · Variación ${active && session.pnl != null ? `${session.pnl} USDT` : '—'} · Entradas ${active && session.entries != null ? session.entries : '—'}`}
          className={`inline-flex items-center gap-1.5 min-h-7 px-2 rounded-pill border text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap ${toneClass}`}
        >
          <CalendarClock size={12} aria-hidden="true" />
          <span className="hidden xl:inline">Sesión</span>
          <span className="measured">{shortStatus}</span>
        </button>
        {open && (
          <SessionDialog
            key={snapshot.safety.context}
            snapshot={snapshot}
            session={session}
            online={engineOnline}
            dismiss={() => setOpen(false)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <section className={compact ? 'border-b border-rule bg-paper-2 px-3 py-1.5 text-xs shrink-0' : 'console-panel px-3 py-2 text-xs'} aria-label="Sesión de operación">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className={`chip ${snapshot.dry_run ? 'chip-accent' : 'chip-bad'}`}>
            {snapshot.dry_run ? 'Sesión simulada' : 'Sesión real'}
          </span>
          <span className="text-muted">
            Jornada UTC <span className="measured text-ink-2">{session.date ?? '—'}</span>
          </span>
          <span className="text-muted">
            Variación de billetera{' '}
            <b className={`measured font-normal ${active ? pnlTone(session.pnl) : ''}`}>
              {active && session.pnl != null
                ? `${Number(session.pnl) > 0 ? '+' : ''}${amount(session.pnl, 2)} USDT` : '—'}
            </b>
          </span>
          <span className="text-muted">
            Entradas{' '}
            <b className="measured font-normal text-ink">
              {active && session.entries != null ? session.entries : '—'}
            </b>
            {limits.daily_trades ? ` / ${limits.daily_trades}` : ''}
          </span>
          <span className="text-muted">
            Pérdida{' '}
            <b className="measured font-normal text-ink">
              {active && session.loss != null ? `${amount(session.loss, 2)} USDT` : '—'}
            </b>
            {limits.daily_loss ? ` / ${amount(limits.daily_loss, 2)} USDT` : ''}
          </span>
          {session.status === 'corrupt' ? (
            <span className="chip chip-bad">Sesión ilegible</span>
          ) : blocked.length > 0 ? (
            <span className="chip chip-bad">{blocked.length} restricción(es) de sesión</span>
          ) : active ? (
            sessionLimitsConfigured ? (
              <span className="chip chip-ok">Límites de sesión sin alcanzar</span>
            ) : (
              <span className="chip chip-accent">Sin límites de sesión</span>
            )
          ) : (
            <span className="chip chip-accent">Saldo sin verificar</span>
          )}
          <button type="button" className="btn-quiet ml-auto" onClick={() => setOpen(true)}>
            <CalendarClock size={14} aria-hidden="true" /> Controles de sesión
          </button>
        </div>
        {session.status === 'corrupt' && (
          <p role="alert" className="pt-1.5 text-bad">{session.error || 'El estado de sesión no se puede leer.'}</p>
        )}
        {!fresh && session.status !== 'corrupt' && (
          <p role="alert" className="pt-1.5 text-accent">
            Saldo de sesión sin verificar. Las entradas quedan bloqueadas hasta confirmar los datos.
          </p>
        )}
        {blocked.map((reason) => (
          <p key={reason} role="alert" className="pt-1.5 text-accent">{reason}</p>
        ))}
      </section>
      {open && (
        <SessionDialog
          key={snapshot.safety.context}
          snapshot={snapshot}
          session={session}
          online={engineOnline}
          dismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}

function SessionDialog({
  snapshot, session, online, dismiss,
}: {
  snapshot: EngineSnapshot;
  session: SessionStatus;
  online: boolean;
  dismiss: () => void;
}) {
  const { refreshSnapshot } = useEngine();
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [phrase, setPhrase] = useState('');
  const ctx = snapshot.safety.context;
  const safety = snapshot.safety;
  const fresh = online && snapshot.fresh;

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  async function execute(label: string, action: () => Promise<unknown>) {
    if (running.current || !online) return;
    running.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo completar la acción de sesión.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const toggleEntries = () => execute('Actualizando pausa', async () => {
    await engineApi.pause('entries', !safety.entries, ctx);
    setMessage(safety.entries ? 'Entradas reanudadas.' : 'Entradas pausadas. Las posiciones y protecciones existentes se conservan.');
  });

  const reset = () => execute('Iniciando sesión', async () => {
    await engineApi.resetSession(RESET_PHRASE, ctx);
    setPhrase('');
    setMessage('Nueva sesión iniciada. Línea base y contador de entradas reiniciados.');
  });

  return (
    <dialog
      ref={dialog}
      aria-labelledby="session-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!running.current) dismiss();
      }}
      className="m-auto max-h-[90dvh] w-[min(94vw,560px)] rounded-card border border-rule-2 bg-paper-2 text-sm text-ink backdrop:bg-black/60"
    >
      <div className="sticky top-0 z-[1] flex items-center justify-between gap-2 border-b border-rule bg-paper-2 p-4">
        <div>
          <h2 id="session-title" className="text-base font-medium">Sesión y controles</h2>
          <p className="mt-1 text-xs text-accent">
            {snapshot.dry_run ? 'SIMULACIÓN' : 'REAL'} / {safety.account} · jornada UTC {session.date ?? '—'}
          </p>
        </div>
        <button
          type="button"
          className="btn-quiet"
          aria-label="Cerrar sesión y controles"
          disabled={busy}
          onClick={dismiss}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="space-y-4 p-4 text-xs">
        {!online && <p role="alert" className="text-accent">Motor desconectado. No se pueden confirmar ni modificar controles de sesión.</p>}
        {busy && <p role="status" className="text-cool">Actualizando sesión…</p>}
        {error && <p role="alert" className="text-bad">{error}</p>}
        {message && <p role="status" className="text-ok">{message}</p>}
        <fieldset disabled={busy || !online} className="min-w-0 space-y-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
            <div><dt className="text-muted">Saldo base de la sesión</dt>
              <dd className="measured text-ink">{fresh && session.baseline_wallet != null ? `${amount(session.baseline_wallet, 4)} USDT` : '—'}</dd></div>
            <div><dt className="text-muted">Saldo actual de billetera</dt>
              <dd className="measured text-ink">{fresh && session.current_wallet != null ? `${amount(session.current_wallet, 4)} USDT` : '—'}</dd></div>
            <div><dt className="text-muted">Variación de billetera de sesión</dt>
              <dd className={`measured ${fresh ? pnlTone(session.pnl) : ''}`}>
                {fresh && session.pnl != null
                  ? `${Number(session.pnl) > 0 ? '+' : ''}${amount(session.pnl, 4)} USDT` : '—'}
              </dd></div>
            <div><dt className="text-muted">Pérdida desde el inicio</dt>
              <dd className="measured text-ink">{fresh && session.loss != null ? `${amount(session.loss, 4)} USDT` : '—'}</dd></div>
            <div><dt className="text-muted">Entradas confirmadas</dt>
              <dd className="measured text-ink">
                {fresh && session.entries != null ? session.entries : '—'}
                {safety.limits.daily_trades ? ` / ${safety.limits.daily_trades}` : ' / sin límite'}
              </dd></div>
            <div><dt className="text-muted">Pérdida máxima permitida</dt>
              <dd className="measured text-ink">
                {safety.limits.daily_loss ? `${amount(safety.limits.daily_loss, 2)} USDT` : 'Sin límite'}
              </dd></div>
            <div><dt className="text-muted">Reserva mínima de saldo</dt>
              <dd className="measured text-ink">
                {safety.limits.balance_reserve ? `${amount(safety.limits.balance_reserve, 2)} USDT` : 'Sin límite'}
              </dd></div>
          </dl>
          <p className="leading-relaxed text-muted">
            La variación de billetera no es el PnL realizado: incluye movimientos externos,
            comisiones y financiación ya aplicados, y excluye el PnL flotante. La línea base se
            fija al primer uso de la jornada UTC o al reiniciar la sesión.
          </p>
          <p className="leading-relaxed text-muted">
            Los límites avanzados se editan en <strong className="font-medium text-ink-2">Emergencia y límites</strong>{' '}
            → <strong className="font-medium text-ink-2">Límites de entrada y sesión</strong>.
          </p>
          {session.status === 'corrupt' && (
            <p role="alert" className="text-bad">
              El estado de sesión está ilegible. No se sobrescribe automáticamente; una nueva sesión explícita con la frase de confirmación lo reemplazará.
            </p>
          )}
          {session.blocked.length > 0 && (
            <div className="space-y-1 border-y border-rule py-3 text-accent">
              {session.blocked.map((reason) => <p key={reason}>{reason}</p>)}
              <p className="text-muted">Los cierres y reducciones no se bloquean. Puedes reiniciar una sesión nueva de forma explícita.</p>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 border-b border-rule pb-3">
            <button type="button" className="btn-quiet" onClick={toggleEntries}>
              {safety.entries ? 'Reanudar entradas' : 'Pausar entradas'}
            </button>
            <p className="min-w-[12rem] flex-1 text-muted">
              {safety.entries
                ? 'Las nuevas entradas y recompras están pausadas.'
                : 'Pausar entradas conserva posiciones, protecciones y cierres.'}
            </p>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm text-ink">Iniciar nueva sesión</h3>
            <p className="leading-relaxed text-muted">
              Cambia la línea base de saldo al saldo actual confirmado y reinicia el contador de entradas.
              No borra límites, posiciones, órdenes ni el diario. Escribe <strong className="measured text-ink">{RESET_PHRASE}</strong> para confirmar.
            </p>
            <label className="block">
              <span className="sr-only">Confirmar nueva sesión</span>
              <input
                aria-label="Confirmar nueva sesión"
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
              disabled={phrase.trim() !== RESET_PHRASE || !fresh}
              onClick={reset}
            >
              Iniciar nueva sesión
            </button>
            {!fresh && <p className="text-accent">Necesitas el saldo confirmado para fijar una nueva línea base.</p>}
          </div>
        </fieldset>
      </div>
    </dialog>
  );
}
