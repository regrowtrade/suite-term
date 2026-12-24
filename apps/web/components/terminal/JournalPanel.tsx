'use client';

import { useState } from 'react';
import { BookOpen } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';

const CATEGORY_LABEL: Record<string, string> = {
  ENTRY: 'Entrada', PROTECTION: 'Protección', HEDGE: 'Desmonte', TP: 'TP',
  SAFETY: 'Seguridad', RISK: 'Riesgo', SESSION: 'Sesión', SIMULATION: 'Simulador', SYSTEM: 'Sistema',
};

function categoryLabel(category: string): string {
  return CATEGORY_LABEL[category] ?? category;
}

function severityTone(severity: string): string {
  if (severity === 'error') return 'chip-bad';
  if (severity === 'warning') return 'chip-accent';
  if (severity === 'success') return 'chip-ok';
  return 'chip-cool';
}

export function JournalPanel() {
  const { snapshot, engineOnline } = useEngine();
  const [expanded, setExpanded] = useState(false);
  if (snapshot?.journal === undefined) return null;
  const entries = snapshot?.journal || [];
  const visible = expanded ? entries : entries.slice(0, 8);

  return (
    <section className="console-panel overflow-hidden" aria-label="Diario de operaciones">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule bg-paper-2 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 text-sm font-medium text-ink">
            <BookOpen size={15} className="text-cool" aria-hidden="true" /> Diario de operaciones
          </h2>
          <span className={`chip ${snapshot?.dry_run ? 'chip-accent' : ''}`}>
            {snapshot?.dry_run ? 'Simulación' : 'Real'} · local
          </span>
          <span className="measured text-xs text-muted">{entries.length} registro(s)</span>
        </div>
        {entries.length > 8 && (
          <button type="button" className="btn-quiet" onClick={() => setExpanded((value) => !value)}>
            {expanded ? 'Ver menos' : `Ver todo (${entries.length})`}
          </button>
        )}
      </div>
      {entries.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted">
          {engineOnline
            ? 'Sin movimientos registrados en esta cuenta y modo.'
            : 'Motor desconectado. El diario muestra la última información disponible.'}
        </p>
      ) : (
        <ol className="divide-y divide-rule text-xs">
          {visible.map((entry) => (
            <li key={entry.id} className="space-y-1 px-4 py-2.5" data-journal-id={entry.id}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-muted">
                  {entry.created_at ? new Date(entry.created_at).toLocaleString() : '—'}
                </span>
                <span className="chip">{categoryLabel(entry.category)}</span>
                <span className={`chip ${severityTone(entry.severity)}`}>{entry.severity}</span>
                {entry.symbol && <span className="measured text-cool">{entry.symbol}</span>}
                <span className="font-medium text-ink">{entry.title}</span>
              </div>
              {entry.detail && <p className="leading-relaxed text-muted break-words">{entry.detail}</p>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
