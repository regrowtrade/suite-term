'use client';

import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import {
  Zap,
  ExternalLink,
  Sliders,
  Save,
  Loader2,
  Terminal,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
} from 'recharts';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi, RadarConfig } from '@/app/lib/engineClient';
import { Switch } from '@/components/ui/Switch';

function formatHumanVol(num: number) {
  if (num >= 1e9) return `$${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `$${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `$${(num / 1e3).toFixed(1)}K`;
  return `$${num.toFixed(0)}`;
}

export default function RadarPage() {
  const { snapshot, engineOnline, radarAlerts, vetStats, refreshRadar } = useEngine();

  const [filter, setFilter] = useState<'ALL' | 'PUMP' | 'DUMP' | 'FAST'>('ALL');
  const [showConfig, setShowConfig] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const hydratedRef = useRef(false);
  const [enabled, setEnabled] = useState(true);
  const [var30m, setVar30m] = useState('5');
  const [var30mLow, setVar30mLow] = useState('7');
  const [var2m, setVar2m] = useState('2');
  const [minVolM, setMinVolM] = useState('100');
  const [topSimbolos, setTopSimbolos] = useState('80');

  useEffect(() => {
    refreshRadar();
  }, [refreshRadar]);

  useEffect(() => {
    const rc = snapshot?.radar_config;
    if (!rc || hydratedRef.current) return;
    hydratedRef.current = true;
    queueMicrotask(() => {
      setEnabled(rc.enabled);
      setVar30m(String(rc.variacion_30m));
      setVar30mLow(String(rc.variacion_30m_lowvol));
      setVar2m(String(rc.variacion_fast_2m));
      setMinVolM(String(Math.round(rc.min_quote_vol / 1_000_000)));
      setTopSimbolos(String(rc.top_simbolos));
    });
  }, [snapshot?.radar_config]);

  const filteredAlerts = radarAlerts.filter((a) => {
    if (filter === 'PUMP') return a.alert_type.includes('PUMP');
    if (filter === 'DUMP') return a.alert_type.includes('DUMP');
    if (filter === 'FAST') return a.alert_type.includes('FAST');
    return true;
  });

  async function handleSaveConfig() {
    setSaving(true);
    setSavedMsg(null);
    try {
      const payload: Partial<RadarConfig> = {
        enabled,
        variacion_30m: parseFloat(var30m) || 5,
        variacion_30m_lowvol: parseFloat(var30mLow) || 7,
        variacion_fast_2m: parseFloat(var2m) || 2,
        min_quote_vol: (parseFloat(minVolM) || 100) * 1_000_000,
        top_simbolos: parseInt(topSimbolos) || 80,
      };
      await engineApi.updateRadarConfig(payload);
      await refreshRadar();
      setSavedMsg('Umbrales del Radar actualizados en vivo.');
    } catch (e) {
      setSavedMsg(e instanceof Error ? e.message : 'Error guardando configuración');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="console-panel p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-medium text-ink">Market Radar</h1>
            <span
              role="status"
              className={`chip ${engineOnline && enabled ? 'chip-ok' : ''}`}
            >
              {engineOnline && enabled ? `Escaneando Top ${topSimbolos}` : 'Pausado'}
            </span>
          </div>
          <p className="text-xs text-muted">
            Detección en tiempo real de impulsos (30m y 2m) y distribución de volatilidad por franjas horarias VET.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowConfig(!showConfig)}
          className="btn-quiet self-start md:self-auto"
        >
          <Sliders size={14} className="text-cool" aria-hidden="true" />
          <span>{showConfig ? 'Ocultar umbrales' : 'Configurar umbrales'}</span>
        </button>
      </div>

      {/* Configuración de umbrales */}
      {showConfig && (
        <div className="console-panel p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium text-ink">Parámetros del escáner</h2>
            <Switch
              checked={enabled}
              onChange={setEnabled}
              label="Escáner habilitado"
              tone="cyan"
              size="md"
            />
          </div>

          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div>
              <label htmlFor="radar-30m" className="text-muted block mb-1">
                Var 30m alto vol (%)
              </label>
              <input
                id="radar-30m"
                type="number"
                step="any"
                value={var30m}
                onChange={(e) => setVar30m(e.target.value)}
                className="console-input measured w-full px-3 py-1.5"
              />
            </div>
            <div>
              <label htmlFor="radar-30m-low" className="text-muted block mb-1">
                Var 30m bajo vol (%)
              </label>
              <input
                id="radar-30m-low"
                type="number"
                step="any"
                value={var30mLow}
                onChange={(e) => setVar30mLow(e.target.value)}
                className="console-input measured w-full px-3 py-1.5"
              />
            </div>
            <div>
              <label htmlFor="radar-2m" className="text-muted block mb-1">
                Fast move 2m (%)
              </label>
              <input
                id="radar-2m"
                type="number"
                step="any"
                value={var2m}
                onChange={(e) => setVar2m(e.target.value)}
                className="console-input measured w-full px-3 py-1.5"
              />
            </div>
            <div>
              <label htmlFor="radar-top" className="text-muted block mb-1">
                Top símbolos
              </label>
              <input
                id="radar-top"
                type="number"
                min={10}
                max={150}
                value={topSimbolos}
                onChange={(e) => setTopSimbolos(e.target.value)}
                className="console-input measured w-full px-3 py-1.5"
              />
            </div>
            <div>
              <label htmlFor="radar-vol" className="text-muted block mb-1">
                Vol alto (M USDT)
              </label>
              <input
                id="radar-vol"
                type="number"
                step="any"
                value={minVolM}
                onChange={(e) => setMinVolM(e.target.value)}
                className="console-input measured w-full px-3 py-1.5"
              />
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-rule">
            <span className="text-ok font-medium">{savedMsg || ''}</span>
            <button
              type="button"
              disabled={saving || !engineOnline}
              onClick={handleSaveConfig}
              className="btn-primary"
            >
              {saving ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Save size={14} aria-hidden="true" />
              )}
              <span>Guardar cambios</span>
            </button>
          </div>
        </div>
      )}

      {/* Grid Principal (Panel unido 7:5) */}
      <div className="console-panels grid-cols-1 lg:grid-cols-12 items-start">
        {/* Feed de Alertas */}
        <div className="lg:col-span-7 flex flex-col">
          <div className="px-4 py-3 border-b border-rule flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-medium text-ink">Señales detectadas</h2>
              <span className="chip measured">{filteredAlerts.length}</span>
            </div>
            <div className="flex items-center gap-1 bg-paper-3 p-1 rounded-pill border border-rule text-xs">
              {(['ALL', 'PUMP', 'DUMP', 'FAST'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFilter(f)}
                  className={`px-2.5 py-0.5 rounded-chip font-medium border transition-colors cursor-pointer ${
                    filter === f
                      ? 'bg-cool-soft border-cool text-cool'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  {f === 'ALL' ? 'Todas' : f === 'FAST' ? 'Fast 2m' : f === 'PUMP' ? 'Pump' : 'Dump'}
                </button>
              ))}
            </div>
          </div>

          <div className="divide-y divide-rule max-h-[580px] overflow-y-auto">
            {filteredAlerts.length === 0 ? (
              <div className="p-12 text-center text-xs text-muted">
                {engineOnline
                  ? 'Esperando movimientos fuertes de volatilidad en el Top de Binance Futures.'
                  : 'Conecta el motor Python para activar el escáner de volatilidad.'}
              </div>
            ) : (
              filteredAlerts.map((a) => {
                const isPump = a.alert_type.includes('PUMP');
                const isFast = a.alert_type.includes('FAST');
                const magnitude = Math.min(100, Math.abs(a.var_30m ?? a.var_2m ?? 0) * 6);
                return (
                  <div
                    key={a.id}
                    className={`px-4 py-3.5 transition-colors flex flex-wrap items-center justify-between gap-3 ${
                      isPump ? 'row-ok' : 'row-bad'
                    } hover:bg-paper`}
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="measured text-sm text-ink">{a.symbol}</span>
                        <span className={`chip ${isPump ? 'chip-ok' : 'chip-bad'}`}>
                          {a.alert_type.replace(/_/g, ' ')}
                        </span>
                        {isFast && (
                          <span className="chip chip-accent">
                            <Zap size={10} aria-hidden="true" /> Fast 2m
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                        <span>
                          30m{' '}
                          <strong className={`measured font-normal ${isPump ? 'text-ok' : 'text-bad'}`}>
                            {a.var_30m !== null ? `${a.var_30m > 0 ? '+' : ''}${a.var_30m}%` : '—'}
                          </strong>
                        </span>
                        <span>
                          2m{' '}
                          <strong className="measured font-normal text-ink">
                            {a.var_2m !== null ? `${a.var_2m > 0 ? '+' : ''}${a.var_2m}%` : '—'}
                          </strong>
                        </span>
                        <span>
                          Vol 24h{' '}
                          <strong className="measured font-normal text-ink-2">
                            {formatHumanVol(a.quote_volume)}
                          </strong>
                        </span>
                        <span className="measured text-ink">@ {a.price}</span>
                      </div>

                      <div className="h-1 w-32 bg-paper-3 overflow-hidden">
                        <div
                          className={`h-full ${isPump ? 'bg-ok' : 'bg-bad'}`}
                          style={{ width: `${Math.max(12, magnitude)}%` }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <time className="measured text-xs text-cool">
                        {new Date(a.created_at).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </time>
                      <Link
                        href={`/terminal?symbol=${a.symbol}`}
                        className="btn-quiet min-h-[30px] px-2.5 text-xs"
                      >
                        <Terminal size={12} className="text-cool" aria-hidden="true" /> Operar
                      </Link>
                      <a
                        href={`https://www.binance.com/en/futures/${a.symbol}`}
                        target="_blank"
                        rel="noreferrer"
                        className="p-1.5 rounded-pill border border-rule bg-paper-3 text-muted hover:text-ink transition-colors"
                        title="Abrir en Binance"
                        aria-label={`Abrir ${a.symbol} en Binance`}
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                      </a>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Estadísticas por Franja Horaria VET */}
        <div className="lg:col-span-5 p-5 space-y-4">
          <div>
            <h2 className="text-sm font-medium text-ink">Volatilidad por franja VET (4h)</h2>
            <p className="text-xs text-muted mt-0.5">
              {vetStats
                ? `Franja actual ${vetStats.current_bucket}, total hoy ${vetStats.total}`
                : 'Horario America/Caracas'}
            </p>
          </div>

          <div className="h-[300px] w-full">
            {vetStats && vetStats.buckets.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={vetStats.buckets}
                  margin={{ top: 10, right: 10, left: -20, bottom: 20 }}
                >
                  <XAxis
                    dataKey="slot"
                    tick={{ fill: 'var(--color-muted)', fontSize: 10 }}
                    tickFormatter={(v: string) => v.split(' - ')[0].replace(':00 ', '')}
                    axisLine={{ stroke: 'var(--color-rule)' }}
                    tickLine={false}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fill: 'var(--color-muted)', fontSize: 11 }}
                    axisLine={{ stroke: 'var(--color-rule)' }}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'var(--color-paper-3)' }}
                    contentStyle={{
                      backgroundColor: 'var(--color-paper-2)',
                      border: '1px solid var(--color-rule-2)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: 'var(--color-ink)',
                    }}
                  />
                  <Bar dataKey="count" name="Alertas" radius={[3, 3, 0, 0]}>
                    {vetStats.buckets.map((entry) => (
                      <Cell
                        key={entry.slot}
                        fill={
                          entry.slot === vetStats.current_bucket
                            ? 'var(--color-accent)'
                            : 'var(--color-cool)'
                        }
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-muted border border-dashed border-rule rounded-pill">
                Sin estadísticas horarias aún.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
