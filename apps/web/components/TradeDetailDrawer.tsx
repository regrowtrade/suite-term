'use client';

import { useEffect, useState } from 'react';
import { X, Save, Loader2, Bot } from 'lucide-react';
import { getTradeEvents, updateTradeJournalMeta } from '@/app/actions';

interface TradeEventRow {
  id: number;
  eventType: string;
  price: string | null;
  qty: string | null;
  details: string | null;
  createdAt: string | Date;
}

interface TradeDrawerItem {
  id: number;
  symbol: string;
  type: string;
  source?: string | null;
  entryDate: string | Date;
  pnl?: string | number | null;
  rebuyCount?: number | null;
  commission?: string | number | null;
  strategy?: string | null;
  notes?: string | null;
  tags?: string | null;
}

interface TradeDetailDrawerProps {
  trade: TradeDrawerItem | null;
  onClose: () => void;
  onSaved: () => void;
}

const STRATEGIES = [
  'Hedge / Cobertura',
  'Price Action',
  'Smart Money / ICT',
  'Breakout',
  'Trend Following',
  'Reversal',
  'Scalping',
  'News / Fundamental',
  'Algorithmic',
];

export function TradeDetailDrawer({ trade, onClose, onSaved }: TradeDetailDrawerProps) {
  if (!trade) return null;
  return <TradeDetailDrawerInner key={trade.id} trade={trade} onClose={onClose} onSaved={onSaved} />;
}

function TradeDetailDrawerInner({
  trade,
  onClose,
  onSaved,
}: {
  trade: TradeDrawerItem;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [events, setEvents] = useState<TradeEventRow[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(true);

  const [strategy, setStrategy] = useState(trade.strategy || '');
  const [notes, setNotes] = useState(trade.notes || '');
  const [tags, setTags] = useState(trade.tags || '');
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    let active = true;
    getTradeEvents(trade.id)
      .then((res) => {
        if (!active) return;
        if (res.success && res.data) setEvents(res.data as TradeEventRow[]);
        else setEvents([]);
      })
      .finally(() => {
        if (active) setLoadingEvents(false);
      });
    return () => {
      active = false;
    };
  }, [trade.id]);

  async function handleSaveMeta() {
    setSaving(true);
    setSavedOk(false);
    const res = await updateTradeJournalMeta(trade.id, {
      strategy: strategy || null,
      notes: notes || null,
      tags: tags || null,
    });
    setSaving(false);
    if (res.success) {
      setSavedOk(true);
      onSaved();
    }
  }

  return (
    <div className="fixed inset-0 z-[400] flex justify-end">
      <div className="fixed inset-0 bg-paper-3/80" onClick={onClose} />
      <aside className="relative z-10 w-full max-w-lg bg-paper border-l border-rule-2 h-full flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-rule bg-paper-2 flex items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="measured text-base text-ink">{trade.symbol}</span>
              <span className={`chip ${trade.type === 'LONG' ? 'chip-ok' : 'chip-bad'}`}>
                {trade.type}
              </span>
              {trade.source === 'BINANCE_BOT' && (
                <span className="chip chip-cool">
                  <Bot size={11} aria-hidden="true" /> Auto-sync
                </span>
              )}
            </div>
            <p className="measured text-xs text-muted mt-1">
              Entrada {new Date(trade.entryDate).toLocaleString()}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar detalle"
            className="p-1.5 rounded-pill text-muted hover:text-ink hover:bg-paper transition-colors cursor-pointer"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {/* Métricas en panel unido */}
          <div className="console-panels grid-cols-2">
            <div className="p-3.5">
              <span className="text-xs text-muted block">PnL neto</span>
              <span
                className={`measured text-lg block mt-1 ${
                  Number(trade.pnl || 0) > 0
                    ? 'text-ok'
                    : Number(trade.pnl || 0) < 0
                      ? 'text-bad'
                      : 'text-ink-2'
                }`}
              >
                {trade.pnl !== null && trade.pnl !== undefined
                  ? `${Number(trade.pnl) >= 0 ? '+' : ''}$${Number(trade.pnl).toFixed(2)}`
                  : 'En curso'}
              </span>
            </div>
            <div className="p-3.5">
              <span className="text-xs text-muted block">Recompras y comisiones</span>
              <span className="measured text-base text-ink block mt-1">
                {trade.rebuyCount || 0} rec /{' '}
                {trade.commission ? `$${Number(trade.commission).toFixed(2)}` : '$0.00'}
              </span>
            </div>
          </div>

          {/* Audit Trail de Eventos */}
          <div className="space-y-2.5">
            <h3 className="text-sm font-medium text-ink">Historial de ejecución</h3>
            {loadingEvents ? (
              <div className="py-4 flex items-center gap-2 text-muted">
                <Loader2 size={14} className="animate-spin text-cool" aria-hidden="true" />
                <span>Cargando eventos…</span>
              </div>
            ) : events.length === 0 ? (
              <div className="p-3.5 rounded-pill bg-paper-2 border border-rule text-muted">
                Sin eventos automáticos registrados para esta operación.
              </div>
            ) : (
              <div className="border-l border-rule-2 ml-1.5 pl-4 space-y-3">
                {events.map((ev) => (
                  <div key={ev.id} className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="measured text-accent">{ev.eventType}</span>
                      <time className="measured text-xs text-cool">
                        {new Date(ev.createdAt).toLocaleTimeString()}
                      </time>
                    </div>
                    {(ev.price || ev.qty) && (
                      <p className="measured text-ink-2">
                        {ev.qty ? `Cant. ${ev.qty}` : ''} {ev.price ? `@ ${ev.price}` : ''}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Notas, Estrategia y Tags */}
          <div className="space-y-3 pt-4 border-t border-rule">
            <h3 className="text-sm font-medium text-ink">Revisión y notas del trader</h3>

            <div>
              <label htmlFor="drawer-strategy" className="text-muted block mb-1">
                Estrategia
              </label>
              <select
                id="drawer-strategy"
                value={strategy}
                onChange={(e) => setStrategy(e.target.value)}
                className="console-input w-full px-3 py-2"
              >
                <option value="">Sin estrategia</option>
                {STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="drawer-tags" className="text-muted block mb-1">
                Etiquetas (separadas por coma)
              </label>
              <input
                id="drawer-tags"
                type="text"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="Setup A+, Tendencia, Noticias"
                className="console-input w-full px-3 py-2"
              />
            </div>

            <div>
              <label htmlFor="drawer-notes" className="text-muted block mb-1">
                Notas y aprendizaje
              </label>
              <textarea
                id="drawer-notes"
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Qué salió bien y qué ajustar en la próxima entrada."
                className="console-input w-full p-3 resize-none leading-relaxed"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-ok font-medium">{savedOk ? 'Guardado en Neon.' : ''}</span>
              <button
                type="button"
                disabled={saving}
                onClick={handleSaveMeta}
                className="btn-primary"
              >
                {saving ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Save size={14} aria-hidden="true" />
                )}
                <span>Guardar revisión</span>
              </button>
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}
