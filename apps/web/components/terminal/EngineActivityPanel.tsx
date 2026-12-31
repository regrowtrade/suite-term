'use client';

import { useState } from 'react';
import { Activity, TerminalSquare } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';

export function EngineActivityPanel() {
  const { snapshot, engineOnline, wsConnected, notifications, logs } = useEngine();
  const [section, setSection] = useState<'events' | 'logs' | 'reads'>('events');
  const reads = snapshot?.display_reads;

  return (
    <section className="space-y-2.5 text-xs" aria-label="Actividad del motor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <Activity size={14} className="text-cool" aria-hidden="true" />
            Actividad del motor
          </span>
          <span className={`chip ${engineOnline ? 'chip-ok' : 'chip-bad'}`}>
            {engineOnline ? 'Motor en línea' : 'Sin conexión'}
          </span>
          <span className={`chip ${wsConnected ? 'chip-cool' : ''}`}>
            {wsConnected ? 'WS activo' : 'WS inactivo'}
          </span>
          {snapshot?.watchdog && (
            <span className={`chip ${snapshot.watchdog.status === 'ok' ? 'chip-ok' : 'chip-accent'}`}>
              Watchdog: {snapshot.watchdog.status}
              {snapshot.watchdog.latency_ms != null ? ` (${Math.round(snapshot.watchdog.latency_ms)} ms)` : ''}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 rounded-pill border border-rule bg-paper-3 p-0.5" role="group" aria-label="Vista de actividad">
          <button
            type="button"
            aria-pressed={section === 'events'}
            onClick={() => setSection('events')}
            className={`px-2 py-1 rounded-chip text-[11px] font-medium cursor-pointer ${
              section === 'events' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Eventos ({notifications.length})
          </button>
          <button
            type="button"
            aria-pressed={section === 'logs'}
            onClick={() => setSection('logs')}
            className={`px-2 py-1 rounded-chip text-[11px] font-medium cursor-pointer ${
              section === 'logs' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Logs ({logs.length})
          </button>
          <button
            type="button"
            aria-pressed={section === 'reads'}
            onClick={() => setSection('reads')}
            className={`px-2 py-1 rounded-chip text-[11px] font-medium cursor-pointer ${
              section === 'reads' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Diagnóstico de lecturas
          </button>
        </div>
      </div>

      {section === 'events' && (
        notifications.length === 0 ? (
          <p className="text-muted">Sin eventos recientes registrados por el motor.</p>
        ) : (
          <ol className="divide-y divide-rule rounded-pill border border-rule bg-paper-3">
            {notifications.slice(0, 20).map((item) => (
              <li key={item.id} className="px-3 py-2 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`chip ${
                    item.severity === 'error' ? 'chip-bad'
                      : item.severity === 'warning' ? 'chip-accent'
                      : item.severity === 'success' ? 'chip-ok'
                      : 'chip-cool'
                  }`}>{item.category}</span>
                  {item.symbol && <span className="measured text-ink">{item.symbol}</span>}
                  <span className="font-medium text-ink">{item.title}</span>
                  <time className="measured ml-auto text-[11px] text-muted">
                    {item.created_at ? new Date(item.created_at).toLocaleTimeString() : '—'}
                  </time>
                </div>
                {item.message && <p className="text-muted leading-snug">{item.message}</p>}
              </li>
            ))}
          </ol>
        )
      )}

      {section === 'logs' && (
        logs.length === 0 ? (
          <p className="text-muted">Sin entradas en el búfer de logs del motor.</p>
        ) : (
          <div className="rounded-pill border border-rule bg-paper-3 divide-y divide-rule">
            {logs.slice(-40).reverse().map((entry, idx) => (
              <div key={`${entry.timestamp}-${idx}`} className="px-3 py-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <TerminalSquare size={11} className="text-muted shrink-0" aria-hidden="true" />
                <span className="measured text-[11px] text-muted">{entry.timestamp}</span>
                <span className={`chip ${entry.level === 'ERROR' ? 'chip-bad' : entry.level === 'WARNING' ? 'chip-accent' : ''}`}>
                  {entry.level}
                </span>
                <span className="measured text-[11px] text-ink-2 break-all">{entry.message}</span>
              </div>
            ))}
          </div>
        )
      )}

      {section === 'reads' && (
        reads ? (
          <div className="space-y-2">
            <div className="grid gap-2 sm:grid-cols-2">
              {(['quotes', 'orders'] as const).map((key) => {
                const item = reads[key];
                return (
                  <div key={key} className="console-well px-3 py-2">
                    <p className="text-xs text-ink font-medium">
                      {key === 'quotes' ? 'Cotizaciones' : 'Órdenes'} · {item.loads} {item.loads === 1 ? 'consulta' : 'consultas'}
                    </p>
                    <p className="measured mt-1 text-ink-2">
                      {item.hits} en caché · {item.joined} agrupadas · {item.pending} en curso · {item.failures} fallidas
                    </p>
                  </div>
                );
              })}
            </div>
            <p className="text-muted">
              Contadores acumulados del motor desde el arranque. Las verificaciones de autorización, cierre y reconciliación usan lecturas frescas independientes.
            </p>
          </div>
        ) : (
          <p className="text-muted">Sin telemetría de lecturas disponible.</p>
        )
      )}
    </section>
  );
}
