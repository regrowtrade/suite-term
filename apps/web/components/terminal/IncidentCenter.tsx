'use client';

import { useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, Info, ShieldAlert, X } from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { manualStopStatus } from '@/app/lib/engineClient';
import { useSafetyAlerts } from './SafetyCenter';
import { formatDuration, formatTimestamp, useNumberLocale } from '@/app/lib/financialFormatters';

export type IncidentSeverity = 'CRITICAL' | 'HIGH' | 'INFO';

export interface OperationalIncident {
  id: string;
  severity: IncidentSeverity;
  symbol: string | null;
  shortTag: string;
  title: string;
  description: string;
  consequence: string;
  recommendation: string;
  statusLabel: string;
  createdAtMs: number | null;
  actionLabel?: string;
  onAction?: () => void;
}

interface IncidentCenterProps {
  clock: number;
  reviewError: string | null;
  onOpenSafety: () => void;
  onConfirmEntryReview: (entry: { client_id: string; symbol: string; context: string }) => void;
  onSelectSymbol?: (symbol: string) => void;
  onOpenSessionTab?: () => void;
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  INFO: 2,
};

const SEVERITY_META: Record<IncidentSeverity, { label: string; chip: string; border: string }> = {
  CRITICAL: { label: 'CRÍTICA', chip: 'chip-bad', border: 'border-bad bg-bad-soft/40' },
  HIGH: { label: 'ALTA', chip: 'chip-accent', border: 'border-accent bg-accent-soft/40' },
  INFO: { label: 'INFO', chip: 'chip-cool', border: 'border-rule bg-paper-3' },
};

export function IncidentCenter({
  clock,
  reviewError,
  onOpenSafety,
  onConfirmEntryReview,
  onSelectSymbol,
  onOpenSessionTab,
}: IncidentCenterProps) {
  const { snapshot, engineOnline } = useEngine();
  const [localeMode] = useNumberLocale();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const safetyAlerts = useSafetyAlerts(clock);

  const incidents = useMemo<OperationalIncident[]>(() => {
    const list: OperationalIncident[] = [];
    const seen = new Set<string>();
    const push = (item: OperationalIncident) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      list.push(item);
    };

    const hasOpenPositions = Boolean(snapshot?.positions.some((p) => p.long || p.short));
    const safety = snapshot?.safety;
    const session = snapshot?.session;
    const now = clock || 0;

    // 1. Desconexión / datos sin verificar (CRÍTICA si hay exposición abierta o motor caído)
    if (!safetyAlerts.fresh) {
      push({
        id: 'stale-snapshot',
        severity: !engineOnline || hasOpenPositions ? 'CRITICAL' : 'HIGH',
        symbol: null,
        shortTag: !engineOnline ? 'Motor desconectado' : 'Datos sin verificar',
        title: !engineOnline ? 'Pérdida de conexión con el motor' : 'Datos sin verificar',
        description: !engineOnline
          ? 'No hay comunicación activa con el motor local. La información mostrada puede estar desactualizada.'
          : 'La última lectura confirmada excedió el umbral de frescura. Entradas bloqueadas.',
        consequence: 'Nuevas entradas y automatizaciones quedan bloqueadas hasta confirmar una lectura reciente.',
        recommendation: snapshot?.dry_run
          ? 'Verifica el proceso del motor y la cartera simulada.'
          : 'Comprueba tus posiciones y órdenes directamente en Binance Futures.',
        statusLabel: safetyAlerts.age != null ? `Sin confirmar (${formatDuration(safetyAlerts.age)})` : 'Sin conexión',
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Abrir Emergencia',
        onAction: onOpenSafety,
      });
    }

    // 2. Cobertura residual pendiente en Binance (CRÍTICA)
    if (safetyAlerts.residualSymbols.length > 0) {
      for (const sym of safetyAlerts.residualSymbols) {
        push({
          id: `residual-${sym}`,
          severity: 'CRITICAL',
          symbol: sym,
          shortTag: `${sym.replace(/USDT$/, '')} Cobertura residual`,
          title: `Cobertura residual pendiente de verificación en Binance: ${sym}.`,
          description: `La cobertura observada o registrada tras una reducción en ${sym} requiere verificación manual en Binance.`,
          consequence: 'La protección no se considera verificada y no se reactivan recompras ni trailing automáticamente.',
          recommendation: 'Abre el asistente residual, compara remanente vs orden condicional en Binance y reconcilia.',
          statusLabel: 'Revisión manual (REVIEW)',
          createdAtMs: snapshot?.as_of ?? now,
          actionLabel: 'Abrir asistente residual',
          onAction: onOpenSafety,
        });
      }
    }

    // 3. Posiciones abiertas sin protección confirmada (CRÍTICA)
    if (safetyAlerts.fresh && snapshot) {
      for (const pos of snapshot.positions) {
        if (pos.phase === 'UNPROTECTED' && (pos.long || pos.short)) {
          if (manualStopStatus(pos)==='full') continue;
          push({
            id: `unprotected-${pos.symbol}`,
            severity: 'CRITICAL',
            symbol: pos.symbol,
            shortTag: `${pos.symbol.replace(/USDT$/, '')} Sin proteger`,
            title: `${pos.symbol}: exposición sin protección confirmada`,
            description: 'Existe una posición abierta sin orden condicional de cobertura confirmada en el motor.',
            consequence: 'La pérdida no está acotada automáticamente por cobertura.',
            recommendation: 'Protege la posición desde la boleta o revísala en Binance.',
            statusLabel: 'Sin proteger',
            createdAtMs: snapshot.as_of ?? now,
            actionLabel: `Ver ${pos.symbol}`,
            onAction: () => onSelectSymbol?.(pos.symbol),
          });
        }
      }
    }

    // 4. Entradas pendientes / resultado incierto (CRÍTICA en REVIEW)
    for (const entry of snapshot?.pending_entries ?? []) {
      const isReview = entry.status === 'REVIEW';
      push({
        id: `pending-entry-${entry.client_id}`,
        severity: isReview ? 'CRITICAL' : 'HIGH',
        symbol: entry.symbol,
        shortTag: `${entry.symbol.replace(/USDT$/, '')} ${isReview ? 'Revisión' : 'Pendiente'}`,
        title: `${entry.symbol}: ${isReview ? 'revisión manual requerida en Binance' : 'entrada pendiente de confirmación'}`,
        description: `Operación con resultado pendiente de verificación (ID: ${entry.client_id}).`,
        consequence: 'Bloquea nuevas entradas para evitar envíos duplicados mientras el estado sea incierto.',
        recommendation: 'Comprueba la orden y la posición en Binance; confirma revisión solo cuando esté resuelta.',
        statusLabel: entry.status,
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: isReview && snapshot ? 'Confirmar revisión' : 'Abrir Emergencia',
        onAction: isReview && snapshot
          ? () => onConfirmEntryReview({ ...entry, context: snapshot.safety.context })
          : onOpenSafety,
      });
    }

    // 5. Ejecuciones parciales o aceptadas en curso (ALTA / INFO)
    for (const entry of snapshot?.working_entries ?? []) {
      const partial = entry.status !== 'NEW';
      push({
        id: `working-entry-${entry.client_id}`,
        severity: partial ? 'HIGH' : 'INFO',
        symbol: entry.symbol,
        shortTag: `${entry.symbol.replace(/USDT$/, '')} ${partial ? 'Parcial' : 'Activa'}`,
        title: `${entry.symbol}: ${partial ? 'Ejecución parcial' : 'Entrada aceptada'}`,
        description: `Ejecutado ${entry.executed} de ${entry.quantity}. Para cancelar el saldo pendiente, abre Emergencia.`,
        consequence: 'El símbolo permanece ocupado hasta completar o cancelar el saldo pendiente.',
        recommendation: 'Supervisa el llenado en Abiertas o cancela el remanente desde Emergencia.',
        statusLabel: entry.status,
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Abrir Emergencia',
        onAction: onOpenSafety,
      });
    }

    // 6. Otras acciones de seguridad en REVIEW/PARTIAL/EXECUTING
    if (safetyAlerts.reviews > 0 && safetyAlerts.residualSymbols.length === 0) {
      push({
        id: 'safety-reviews',
        severity: 'HIGH',
        symbol: null,
        shortTag: `${safetyAlerts.reviews} revisión(es)`,
        title: `${safetyAlerts.reviews} acciones pendientes de revisión`,
        description: 'Existen acciones de cierre o reconciliación pendientes de confirmación final.',
        consequence: 'Las nuevas entradas permanecen bloqueadas hasta reconciliar.',
        recommendation: 'Abre Emergencia y límites para revisar el resultado y reconciliar.',
        statusLabel: 'Pendiente',
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Revisar en Emergencia',
        onAction: onOpenSafety,
      });
    }

    // 7. Sesión corrupta o bloqueada (límites diarios / equity)
    if (session?.status === 'corrupt') {
      push({
        id: 'session-corrupt',
        severity: 'CRITICAL',
        symbol: null,
        shortTag: 'Sesión ilegible',
        title: 'Estado de sesión ilegible',
        description: session.error || 'El estado de sesión no se puede leer.',
        consequence: 'Entradas bloqueadas por seguridad.',
        recommendation: 'Revisa los controles de sesión antes de operar.',
        statusLabel: 'Ilegible',
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Ver sesión',
        onAction: onOpenSessionTab,
      });
    } else if (safetyAlerts.fresh && session?.status === 'active' && session.blocked.length > 0) {
      for (const reason of session.blocked) {
        push({
          id: `session-block-${reason}`,
          severity: 'HIGH',
          symbol: null,
          shortTag: 'Límite alcanzado',
          title: reason,
          description: reason,
          consequence: 'Nuevas entradas y rearmes bloqueados; cierres y protección siguen disponibles.',
          recommendation: 'Revisa límites en Emergencia o inicia una nueva sesión solo tras auditar pérdidas.',
          statusLabel: 'Bloqueo activo',
          createdAtMs: snapshot?.as_of ?? now,
          actionLabel: 'Ver límites',
          onAction: onOpenSafety,
        });
      }
    }

    // 8. Pausas explícitas
    if (safety?.entries) {
      push({
        id: 'pause-entries',
        severity: 'HIGH',
        symbol: null,
        shortTag: 'Entradas pausadas',
        title: 'Nuevas entradas pausadas.',
        description: 'El operador pausó el envío de nuevas entradas. Las órdenes existentes se conservan.',
        consequence: 'No se autorizan nuevas entradas.',
        recommendation: 'Reanuda entradas desde Emergencia cuando decidas volver a operar.',
        statusLabel: 'Pausado',
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Gestionar pausa',
        onAction: onOpenSafety,
      });
    }
    if (safety?.automation) {
      push({
        id: 'pause-automation',
        severity: 'HIGH',
        symbol: null,
        shortTag: 'Auto pausada',
        title: 'Vigilante, trailing, descarga y rearme en pausa.',
        description: 'Las automatizaciones compatibles están suspendidas manualmente.',
        consequence: 'No se ejecutan rearmes ni descargas automáticas; las órdenes ya creadas en Binance siguen vigentes.',
        recommendation: 'Reanuda automatizaciones desde Emergencia tras revisar posiciones.',
        statusLabel: 'Pausado',
        createdAtMs: snapshot?.as_of ?? now,
        actionLabel: 'Gestionar pausa',
        onAction: onOpenSafety,
      });
    }

    if (reviewError) {
      push({
        id: `review-err-${reviewError}`,
        severity: 'HIGH',
        symbol: null,
        shortTag: 'Error revisión',
        title: reviewError,
        description: reviewError,
        consequence: 'La confirmación de revisión no se completó.',
        recommendation: 'Reintenta tras comprobar la conexión y el estado en Binance.',
        statusLabel: 'Error',
        createdAtMs: now,
        actionLabel: 'Abrir Emergencia',
        onAction: onOpenSafety,
      });
    }

    return list.sort((a, b) => {
      const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (rankDiff !== 0) return rankDiff;
      return (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0);
    });
  }, [
    snapshot,
    engineOnline,
    clock,
    safetyAlerts.fresh,
    safetyAlerts.age,
    safetyAlerts.residualSymbols,
    safetyAlerts.reviews,
    reviewError,
    onOpenSafety,
    onConfirmEntryReview,
    onSelectSymbol,
    onOpenSessionTab,
  ]);

  if (incidents.length === 0) return null;

  const top = incidents[0];
  const criticalCount = incidents.filter((i) => i.severity === 'CRITICAL').length;
  const barTone = criticalCount > 0 ? 'border-bad bg-bad-soft/35' : 'border-accent bg-accent-soft/35';
  const accountLabel = snapshot
    ? snapshot.dry_run
      ? 'Simulación · Cartera virtual'
      : `Real · ${snapshot.safety.account}`
    : 'Cuenta sin verificar';

  return (
    <>
      {/* Barra compacta priorizada (1 sola línea; nunca oculta desconexión ni incidencias críticas) */}
      <div
        role="alert"
        aria-label="Centro de incidencias operativas"
        data-testid="incident-center-bar"
        className={`incident-bar border-b px-3 py-1 flex items-center justify-between gap-2 text-[11px] shrink-0 ${barTone}`}
      >
        <div className="flex items-center gap-2 min-w-0 overflow-x-auto">
          <span className={`inline-flex items-center gap-1 font-medium shrink-0 ${criticalCount > 0 ? 'text-bad' : 'text-accent'}`}>
            {criticalCount > 0
              ? <ShieldAlert size={13} aria-hidden="true" />
              : <AlertTriangle size={13} aria-hidden="true" />}
            <span>
              {incidents.length} {incidents.length === 1 ? 'incidencia' : 'incidencias'}
            </span>
          </span>

          <span className="h-3 w-px bg-rule-2 shrink-0" aria-hidden="true" />

          {/* Prioridad #1 siempre legible directamente en la barra */}
          <span className="text-ink truncate max-w-[44vw]" title={top.description}>
            {top.title}
          </span>

          {/* Etiquetas rápidas de las siguientes incidencias */}
          {incidents.slice(1, 3).map((item) => (
            <span
              key={item.id}
              className={`hidden md:inline-flex chip shrink-0 ${SEVERITY_META[item.severity].chip}`}
              title={item.title}
            >
              {item.shortTag}
            </span>
          ))}
          {incidents.length > 3 && (
            <span className="hidden lg:inline text-muted shrink-0">+{incidents.length - 3}</span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {top.onAction && top.actionLabel && (
            <button
              type="button"
              onClick={top.onAction}
              className="btn-quiet min-h-6 px-2 text-[11px]"
            >
              {top.actionLabel}
            </button>
          )}
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-expanded={drawerOpen}
            className="inline-flex items-center gap-0.5 min-h-6 px-2 rounded-pill border border-rule-2 bg-paper-2 text-ink hover:border-cool cursor-pointer text-[11px]"
          >
            <span>Ver detalles</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Panel lateral de incidencias (cerrarlo jamás elimina bloqueos ni resuelve incidencias) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-[410] flex justify-end">
          <div className="fixed inset-0 bg-paper-3/75" onClick={() => setDrawerOpen(false)} />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Detalle de incidencias operativas"
            className="relative z-10 w-full max-w-md h-full bg-paper border-l border-rule-2 flex flex-col"
          >
            <div className="px-4 py-3 border-b border-rule bg-paper-2 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-medium text-ink">
                  Centro de incidencias ({incidents.length})
                </h2>
                <p className="text-[11px] text-muted mt-0.5">{accountLabel}</p>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Cerrar panel de incidencias"
                className="btn-quiet min-h-7 px-2"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <div className="px-4 py-2 border-b border-rule bg-paper-3 text-[11px] text-muted">
              Ordenadas por severidad y antigüedad. Cerrar este panel no levanta bloqueos ni marca incidencias como resueltas.
            </div>

            <div className="flex-1 overflow-y-auto terminal-scroll p-3 space-y-2.5 text-xs">
              {incidents.map((inc) => {
                const meta = SEVERITY_META[inc.severity];
                const elapsedSec = inc.createdAtMs && clock ? Math.max(0, Math.floor((clock - inc.createdAtMs) / 1000)) : null;
                return (
                  <article key={inc.id} className={`rounded-card border p-3 space-y-2 ${meta.border}`}>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <span className={`chip ${meta.chip}`}>{meta.label}</span>
                        {inc.symbol && <span className="measured font-medium text-ink">{inc.symbol}</span>}
                        <span className="chip">{inc.statusLabel}</span>
                      </div>
                      <span className="measured text-[10px] text-muted">
                        {formatTimestamp(inc.createdAtMs, { mode: localeMode })}
                        {elapsedSec != null ? ` · hace ${formatDuration(elapsedSec)}` : ''}
                      </span>
                    </div>

                    <p className="font-medium text-ink leading-snug">{inc.title}</p>
                    <p className="text-ink-2 leading-relaxed">{inc.description}</p>

                    <div className="space-y-1 border-t border-rule pt-2 text-[11px]">
                      <p className="text-muted">
                        <strong className="font-medium text-ink-2">Consecuencia:</strong> {inc.consequence}
                      </p>
                      <p className="text-muted">
                        <strong className="font-medium text-ink-2">Acción recomendada:</strong> {inc.recommendation}
                      </p>
                    </div>

                    {inc.onAction && inc.actionLabel && (
                      <div className="pt-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setDrawerOpen(false);
                            inc.onAction?.();
                          }}
                          className="btn-quiet min-h-7 px-2.5 text-xs"
                        >
                          {inc.severity === 'INFO' ? <Info size={12} aria-hidden="true" /> : <ShieldAlert size={12} aria-hidden="true" />}
                          {inc.actionLabel}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
