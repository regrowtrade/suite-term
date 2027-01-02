'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Save,
  Loader2,
  Power,
  AlertTriangle,
  CheckCircle2,
  Search,
  Copy,
  Check,
} from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { useAccount } from '@/app/context/AccountContext';
import { useAuth } from '@/app/hooks/useAuth';
import { engineApi, EngineConfig } from '@/app/lib/engineClient';
import { setBinanceSyncedAccount } from '@/app/actions';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { SettingsModal } from '@/components/SettingsModal';

export default function SettingsPage() {
  const { user } = useAuth();
  const { accounts, selectedAccount } = useAccount();
  const [capitalOpen, setCapitalOpen] = useState(false);
  const { snapshot, engineOnline, logs, refreshSnapshot } = useEngine();

  const hydratedCfgRef = useRef(false);
  const hydratedLinkRef = useRef(false);

  const [riskPct, setRiskPct] = useState('5');
  const [distPct, setDistPct] = useState('3');
  const [numRecompras, setNumRecompras] = useState(2);
  const [workingType, setWorkingType] = useState<'MARK_PRICE' | 'CONTRACT_PRICE'>('MARK_PRICE');
  const [savingCfg, setSavingCfg] = useState(false);
  const [cfgMsg, setCfgMsg] = useState<string | null>(null);

  const [linkedAccId, setLinkedAccId] = useState<number | ''>('');
  const [savingLink, setSavingLink] = useState(false);
  const [linkMsg, setLinkMsg] = useState<string | null>(null);

  const [logFilter, setLogFilter] = useState('');
  const [logLevel, setLogLevel] = useState<'ALL' | 'INFO' | 'WARNING' | 'ERROR'>('ALL');
  const [copiedLogs, setCopiedLogs] = useState(false);

  const [shutdownConfirmOpen, setShutdownConfirmOpen] = useState(false);
  const [shutdownBusy, setShutdownBusy] = useState(false);
  const [shutdownResult, setShutdownResult] = useState<{
    status: string;
    can_force?: boolean;
    errors: string[];
    warnings: string[];
  } | null>(null);

  useEffect(() => {
    if (snapshot?.config && !hydratedCfgRef.current) {
      hydratedCfgRef.current = true;
      queueMicrotask(() => {
        setRiskPct(String(snapshot.config.risk_pct));
        setDistPct(String(snapshot.config.dist_pct));
        setNumRecompras(snapshot.config.num_recompras);
        setWorkingType(snapshot.config.working_type);
      });
    }
    if (!hydratedLinkRef.current) {
      const syncedId = snapshot?.journal_link?.account_id;
      if (syncedId) {
        hydratedLinkRef.current = true;
        queueMicrotask(() => setLinkedAccId(syncedId));
      } else if (selectedAccount) {
        const selectedId = selectedAccount.id;
        hydratedLinkRef.current = true;
        queueMicrotask(() => setLinkedAccId(selectedId));
      }
    }
  }, [snapshot?.config, snapshot?.journal_link, selectedAccount]);

  async function handleSaveConfig() {
    setSavingCfg(true);
    setCfgMsg(null);
    try {
      const payload: EngineConfig = {
        risk_pct: parseFloat(riskPct) || 5,
        dist_pct: parseFloat(distPct) || 3,
        num_recompras: numRecompras,
        working_type: workingType,
      };
      await engineApi.updateConfig(payload, snapshot?.safety.context);
      await refreshSnapshot();
      setCfgMsg('Parámetros por defecto guardados.');
    } catch (e) {
      setCfgMsg(e instanceof Error ? e.message : 'Error guardando configuración');
    } finally {
      setSavingCfg(false);
    }
  }

  async function handleSaveJournalLink() {
    if (!user || !linkedAccId) return;
    setSavingLink(true);
    setLinkMsg(null);
    try {
      await engineApi.updateJournalLink(Number(linkedAccId));
      const dbRes = await setBinanceSyncedAccount(user.id, Number(linkedAccId));
      if (!dbRes.success) throw new Error(dbRes.error || 'No se pudo actualizar Neon');
      await refreshSnapshot();
      setLinkMsg('Cuenta vinculada: los trades de Binance se sincronizarán aquí.');
    } catch (e) {
      setLinkMsg(e instanceof Error ? e.message : 'Error vinculando cuenta');
    } finally {
      setSavingLink(false);
    }
  }

  async function executeSafeShutdown(force = false) {
    setShutdownBusy(true);
    try {
      const res = await engineApi.safeShutdown(force, snapshot?.safety.context);
      setShutdownResult(res);
      await refreshSnapshot();
    } catch (e) {
      setShutdownResult({
        status: 'error',
        errors: [e instanceof Error ? e.message : 'Error ejecutando pausa segura'],
        warnings: [],
      });
    } finally {
      setShutdownBusy(false);
      setShutdownConfirmOpen(false);
    }
  }

  const filteredLogs = logs.filter((l) => {
    if (logLevel === 'ERROR' && l.level !== 'ERROR' && l.level !== 'CRITICAL') return false;
    if (logLevel === 'WARNING' && l.level !== 'WARNING') return false;
    if (logLevel === 'INFO' && l.level !== 'INFO') return false;
    if (!logFilter.trim()) return true;
    const q = logFilter.toLowerCase();
    return l.message.toLowerCase().includes(q) || l.level.toLowerCase().includes(q);
  });

  async function handleCopyLogs() {
    const text = filteredLogs
      .map(
        (l) =>
          `${new Date(l.timestamp).toLocaleTimeString([], { hour12: false })} [${l.level}] ${l.message}`
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLogs(true);
      setTimeout(() => setCopiedLogs(false), 2000);
    } catch {
      // ignore
    }
  }

  return (
    <>
      <div className="space-y-4">
        <div className="console-panel p-5">
          <h1 className="text-2xl font-medium text-ink">Motor y sistema</h1>
          <p className="text-xs text-muted mt-1">
            Parámetros globales del Vigilante, vinculación automática con tu Journal, pausa segura y logs en vivo.
          </p>
        </div>

        {selectedAccount && (
          <div className="console-panel p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium">Capital de {selectedAccount.name}</h2>
              <p className="text-xs text-muted mt-1">Inicial: ${selectedAccount.initialBalance} · Objetivo: {selectedAccount.targetBalance ? `$${selectedAccount.targetBalance}` : 'Sin definir'}</p>
            </div>
            <button className="btn-quiet" onClick={() => setCapitalOpen(true)}>Configurar capital</button>
            {capitalOpen && <SettingsModal key={selectedAccount.id} accountId={selectedAccount.id}
              currentInitialBalance={selectedAccount.initialBalance} target={selectedAccount.targetBalance}
              version={selectedAccount.capitalVersion} onClose={() => setCapitalOpen(false)} />}
          </div>
        )}

        {/* Joined 2-column config panels */}
        <div className="console-panels grid-cols-1 lg:grid-cols-2">
          {/* 1. Defaults */}
          <div className="p-5 space-y-4 text-xs flex flex-col justify-between">
            <div className="space-y-4">
              <h2 className="text-sm font-medium text-ink">
                Parámetros por defecto del Vigilante
              </h2>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="cfg-risk" className="text-muted block mb-1">
                    Riesgo por operación (%)
                  </label>
                  <input
                    id="cfg-risk"
                    type="number"
                    step="any"
                    value={riskPct}
                    onChange={(e) => setRiskPct(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="cfg-dist" className="text-muted block mb-1">
                    Distancia recompras (%)
                  </label>
                  <input
                    id="cfg-dist"
                    type="number"
                    step="any"
                    value={distPct}
                    onChange={(e) => setDistPct(e.target.value)}
                    className="console-input measured w-full px-3 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor="cfg-rebuys" className="text-muted block mb-1">
                    Número de recompras (0 a 2)
                  </label>
                  <select
                    id="cfg-rebuys"
                    value={numRecompras}
                    onChange={(e) => setNumRecompras(parseInt(e.target.value))}
                    className="console-input w-full px-3 py-1.5"
                  >
                    <option value={0}>0 (Sin recompras)</option>
                    <option value={1}>1 Recompra (1x + 1x)</option>
                    <option value={2}>2 Recompras (1x + 1x + 2x)</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="cfg-working" className="text-muted block mb-1">
                    Precio gatillo cobertura
                  </label>
                  <select
                    id="cfg-working"
                    value={workingType}
                    onChange={(e) =>
                      setWorkingType(e.target.value as 'MARK_PRICE' | 'CONTRACT_PRICE')
                    }
                    className="console-input w-full px-3 py-1.5"
                  >
                    <option value="MARK_PRICE">Mark Price</option>
                    <option value="CONTRACT_PRICE">Last Price (Contract)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-3 border-t border-rule">
              <span className="text-ok font-medium">{cfgMsg || ''}</span>
              <button
                type="button"
                disabled={!engineOnline || savingCfg}
                onClick={handleSaveConfig}
                className="btn-primary"
              >
                {savingCfg ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Save size={14} aria-hidden="true" />
                )}
                <span>Guardar configuración</span>
              </button>
            </div>
          </div>

          {/* 2. Journal Sync */}
          <div className="p-5 space-y-4 text-xs flex flex-col justify-between">
            <div className="space-y-3">
              <h2 className="text-sm font-medium text-ink">
                Sincronización automática con Journal
              </h2>
              <p className="text-muted leading-relaxed">
                Define la cuenta contable de Neon PostgreSQL donde el motor registrará aperturas, recompras, coberturas y cierres de Binance Futures.
              </p>
              <div>
                <label htmlFor="cfg-account" className="text-muted block mb-1">
                  Cuenta destino
                </label>
                <select
                  id="cfg-account"
                  value={linkedAccId}
                  onChange={(e) => setLinkedAccId(Number(e.target.value))}
                  className="console-input w-full px-3 py-2"
                >
                  {accounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} (#{acc.id}) Base ${Number(acc.initialBalance).toLocaleString()}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-3 border-t border-rule">
              <span className="text-ok font-medium">{linkMsg || ''}</span>
              <button
                type="button"
                disabled={savingLink || !linkedAccId}
                onClick={handleSaveJournalLink}
                className="btn-quiet"
              >
                {savingLink ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={14} className="text-cool" aria-hidden="true" />
                )}
                <span>Vincular cuenta</span>
              </button>
            </div>
          </div>
        </div>

        {/* 3. Pausa Segura */}
        <div className="console-panel p-5 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-medium text-ink">
                Pausa segura de grillas de desmonte
              </h2>
              <p className="text-muted mt-1">
                Cancela órdenes pendientes de grillas tras verificar que los Stop Loss y Take Profit activos sigan protegidos en Binance.
              </p>
            </div>
            <button
              type="button"
              disabled={!engineOnline || shutdownBusy}
              onClick={() => setShutdownConfirmOpen(true)}
              className="btn-danger"
            >
              {shutdownBusy ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Power size={14} aria-hidden="true" />
              )}
              <span>Ejecutar pausa segura</span>
            </button>
          </div>

          {shutdownResult && (
            <div className="console-well p-3.5 space-y-2">
              <p className="font-medium text-ink">Estado: {shutdownResult.status}</p>
              {shutdownResult.errors.map((e, i) => (
                <p key={i} className="text-bad flex items-center gap-1.5">
                  <AlertTriangle size={12} aria-hidden="true" /> {e}
                </p>
              ))}
              {shutdownResult.warnings.map((w, i) => (
                <p key={i} className="text-accent">
                  {w}
                </p>
              ))}
              {shutdownResult.can_force && (
                <button
                  type="button"
                  onClick={() => executeSafeShutdown(true)}
                  className="btn-danger"
                >
                  Forzar pausa asumiendo advertencias
                </button>
              )}
            </div>
          )}
        </div>

        {/* 4. Logs en Vivo */}
        <div className="console-panel overflow-hidden">
          <div className="px-4 py-3 border-b border-rule flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-medium text-ink">Logs del motor en tiempo real</h2>
              <span className="chip measured">{filteredLogs.length}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 bg-paper-3 p-1 rounded-pill border border-rule text-xs">
                {(['ALL', 'INFO', 'WARNING', 'ERROR'] as const).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setLogLevel(lvl)}
                    className={`px-2 py-0.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                      logLevel === lvl
                        ? lvl === 'ERROR'
                          ? 'bg-bad-soft border-bad text-bad'
                          : lvl === 'WARNING'
                            ? 'bg-accent-soft border-accent text-accent'
                            : 'bg-cool-soft border-cool text-cool'
                        : 'border-transparent text-muted hover:text-ink'
                    }`}
                  >
                    {lvl === 'ALL' ? 'Todos' : lvl}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search
                  size={13}
                  aria-hidden="true"
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
                />
                <input
                  type="text"
                  aria-label="Filtrar logs"
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value)}
                  placeholder="Filtrar logs..."
                  className="console-input pl-8 pr-3 py-1 w-48"
                />
              </div>

              <button
                type="button"
                onClick={handleCopyLogs}
                disabled={filteredLogs.length === 0}
                className="btn-quiet min-h-[32px] px-2.5 text-xs"
              >
                {copiedLogs ? (
                  <>
                    <Check size={12} className="text-ok" aria-hidden="true" /> Copiado
                  </>
                ) : (
                  <>
                    <Copy size={12} aria-hidden="true" /> Copiar
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="bg-paper-3 p-4 measured text-xs h-[320px] overflow-y-auto space-y-1">
            {filteredLogs.length === 0 ? (
              <p className="text-muted">Sin logs que coincidan con el filtro.</p>
            ) : (
              filteredLogs.map((l, idx) => {
                const levelTone =
                  l.level === 'ERROR' || l.level === 'CRITICAL'
                    ? 'text-bad'
                    : l.level === 'WARNING'
                      ? 'text-accent'
                      : 'text-cool';
                const rowTone =
                  l.level === 'ERROR' || l.level === 'CRITICAL'
                    ? 'row-bad'
                    : 'hover:bg-paper-2';
                return (
                  <div
                    key={idx}
                    className={`flex gap-3 leading-relaxed px-2 py-0.5 rounded-chip ${rowTone}`}
                  >
                    <time className="text-muted shrink-0">
                      {new Date(l.timestamp).toLocaleTimeString([], { hour12: false })}
                    </time>
                    <span className={`shrink-0 ${levelTone}`}>[{l.level}]</span>
                    <span className="text-ink-2 break-words">{l.message}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={shutdownConfirmOpen}
        onClose={() => setShutdownConfirmOpen(false)}
        onConfirm={() => executeSafeShutdown(false)}
        loading={shutdownBusy}
        variant="danger"
        title="¿Ejecutar pausa segura de grillas?"
        description="Se cancelarán las órdenes pendientes de grillas de desmonte. Las posiciones abiertas y los Stop Loss / Take Profit ya colocados permanecerán activos en Binance."
        confirmLabel="Ejecutar pausa segura"
      />
    </>
  );
}
