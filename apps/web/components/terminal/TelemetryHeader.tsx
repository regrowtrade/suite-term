'use client';

import { useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  Menu,
  Wallet,
  Bell,
  Volume2,
  VolumeX,
  Shield,
  ShieldOff,
  Wifi,
  WifiOff,
  AlertTriangle,
  X,
  CheckCheck,
  Radio,
  Search,
  Zap,
} from 'lucide-react';
import { useEngine } from '@/app/hooks/useEngineStream';
import { engineApi } from '@/app/lib/engineClient';
import { Logo } from '@/components/Logo';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

interface TelemetryHeaderProps {
  onOpenMobileMenu: () => void;
  onOpenCommandPalette: () => void;
}

export function TelemetryHeader({ onOpenMobileMenu, onOpenCommandPalette }: TelemetryHeaderProps) {
  const pathname = usePathname();
  const {
    snapshot,
    engineOnline,
    wsConnected,
    notifications,
    unreadCount,
    soundEnabled,
    setSoundEnabled,
    markAllRead,
    refreshSnapshot,
  } = useEngine();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notifFilter, setNotifFilter] = useState<'all' | 'alerts' | 'errors'>('all');
  const [togglingVigilante, setTogglingVigilante] = useState(false);
  const [togglingMode, setTogglingMode] = useState(false);
  const [confirmContext, setConfirmContext] = useState<string | null>(null);
  if (confirmContext && (!engineOnline || !snapshot?.dry_run || snapshot.safety.context !== confirmContext)) {
    setConfirmContext(null);
  }

  const isTerminal = pathname.includes('/terminal');
  const getPageTitle = () => {
    if (pathname.includes('/terminal')) return 'Terminal de futuros';
    if (pathname.includes('/radar')) return 'Market Radar';
    if (pathname.includes('/trades')) return 'Bitácora de operaciones';
    if (pathname.includes('/settings')) return 'Motor y sistema';
    if (pathname.includes('/profile')) return 'Perfil del trader';
    return 'Rendimiento';
  };

  const watchdog = snapshot?.watchdog;
  const binanceOk = engineOnline && watchdog?.status === 'ok';
  const binanceDown = engineOnline && (watchdog?.status === 'down' || watchdog?.status === 'degraded');
  const unrealized = snapshot?.account?.unrealizedProfit;
  const [controlError, setControlError] = useState('');

  async function handleToggleVigilante() {
    if (!snapshot || togglingVigilante) return;
    setTogglingVigilante(true);
    try {
      setControlError('');
      await engineApi.toggleVigilante(!snapshot.vigilante_enabled, snapshot.safety.context);
      await refreshSnapshot();
    } catch (e) {
      setControlError(e instanceof Error ? e.message : 'No se confirmó el cambio.');
    } finally {
      setTogglingVigilante(false);
    }
  }

  async function executeToggleDryRun(nextDryRun: boolean) {
    if (!snapshot || !engineOnline || togglingMode || nextDryRun === snapshot.dry_run ||
        (!nextDryRun && confirmContext !== snapshot.safety.context)) return;
    setTogglingMode(true);
    try {
      setControlError('');
      await engineApi.setDryRun(nextDryRun, snapshot?.safety.context);
      await refreshSnapshot();
    } catch (e) {
      setControlError(e instanceof Error ? e.message : 'No se confirmó el modo.');
    } finally {
      setTogglingMode(false);
      setConfirmContext(null);
    }
  }

  function handleClickDryRun() {
    if (!snapshot || togglingMode) return;
    if (snapshot.dry_run) {
      setConfirmContext(snapshot.safety.context);
    } else {
      executeToggleDryRun(true);
    }
  }

  const filteredNotifications = notifications.filter((n) => {
    if (notifFilter === 'errors') return n.severity === 'error' || n.severity === 'warning';
    if (notifFilter === 'alerts') return n.severity === 'success' || n.severity === 'info';
    return true;
  });

  return (
    <>
      {/* ALERTA DE WATCHDOG (VPN / IP / RED) */}
      {controlError && <p role="alert" className="p-2 text-xs text-bad">{controlError}</p>}
      {binanceDown && watchdog?.reason && (
        <div
          role="alert"
          className="bg-bad-soft border-b border-bad px-4 md:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 text-ink">
            <AlertTriangle size={14} className="text-bad shrink-0" aria-hidden="true" />
            <span className="font-medium">{watchdog.reason}</span>
            {watchdog.hint && <span className="text-ink-2 hidden sm:inline">({watchdog.hint})</span>}
          </div>
          <span className="chip chip-bad">Watchdog activo</span>
        </div>
      )}

      {/* HEADER MÓVIL */}
      <div className="md:hidden sticky top-0 z-[200] bg-paper border-b border-rule px-4 flex justify-between items-center h-14">
        <Logo size="sm" className="max-[380px]:hidden" />
        <Logo size="icon" className="min-[381px]:hidden" />
        <div className="flex items-center gap-1.5">
          {snapshot && <button type="button" disabled={!engineOnline || togglingMode}
            className={`chip min-h-8 ${snapshot.dry_run ? 'chip-accent' : 'chip-bad'}`}
            aria-label="Cambiar modo de ejecución" onClick={handleClickDryRun}>
            {snapshot.dry_run ? 'Simulación' : 'Real'}
          </button>}
          <ThemeToggle className="bg-paper border-transparent" />
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="p-2 text-muted hover:text-ink rounded-pill hover:bg-paper-2 transition-colors cursor-pointer"
            aria-label="Buscar comando"
          >
            <Search size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="relative p-2 text-ink-2 hover:text-ink rounded-pill hover:bg-paper-2 transition-colors cursor-pointer"
            aria-label="Notificaciones"
          >
            <Bell size={17} aria-hidden="true" />
            {unreadCount > 0 && (
              <span className="absolute top-1 right-1 min-w-[16px] h-4 px-1 rounded-chip bg-accent text-accent-ink measured text-[10px] font-medium flex items-center justify-center">
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onOpenMobileMenu}
            className="p-2 text-ink-2 hover:text-ink hover:bg-paper-2 rounded-pill transition-colors cursor-pointer"
            aria-label="Abrir menú"
          >
            <Menu size={19} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* HEADER DESKTOP */}
      <header className="hidden md:flex sticky top-0 z-[200] h-11 bg-paper border-b border-rule px-4 items-center justify-between gap-3">
        {/* Izquierda: Ruta + Comando rápido */}
        <div className="flex items-center gap-3 min-w-0">
          {isTerminal && (
            <button type="button" onClick={onOpenMobileMenu} aria-label="Abrir navegación" className="text-muted hover:text-ink cursor-pointer p-1">
              <Menu size={18} aria-hidden="true" />
            </button>
          )}
          <span className="text-sm font-medium text-ink truncate">{getPageTitle()}</span>

          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="hidden lg:flex items-center gap-2 px-2.5 py-1 rounded-pill bg-paper-3 hover:border-rule-2 border border-rule text-xs text-muted hover:text-ink transition-colors cursor-pointer whitespace-nowrap"
            title="Abrir paleta rápida de pares y acciones (Ctrl+K)"
          >
            <Search size={13} className="text-muted" aria-hidden="true" />
            <span>Ir a par o comando…</span>
            <kbd className="px-1.5 py-0.5 rounded-chip bg-paper-2 border border-rule measured text-[10px] text-ink-2">
              Ctrl&nbsp;K
            </kbd>
          </button>
        </div>

        {/* Derecha: Telemetría del instrumento + Controles del operador */}
        <div className="flex items-center gap-2">
          {/* Bloque unido por 1px rule: Latencia + Balance/uPnL */}
          <div className="hidden lg:flex items-center rounded-pill bg-paper-2 border border-rule divide-x divide-rule text-xs overflow-hidden">
            <div
              role="status"
              className="flex items-center gap-2 px-2.5 py-1"
              title={
                watchdog?.reason ||
                (engineOnline
                  ? 'Conexión verificada con Binance Futures'
                  : 'Inicia el motor Python para conectar con Binance')
              }
            >
              {binanceOk ? (
                <Wifi size={13} className="text-ok" aria-hidden="true" />
              ) : engineOnline ? (
                <Radio size={13} className="text-accent" aria-hidden="true" />
              ) : (
                <WifiOff size={13} className="text-bad" aria-hidden="true" />
              )}
              <span
                className={`measured text-xs ${
                  binanceOk ? 'text-ink' : engineOnline ? 'text-accent' : 'text-bad'
                }`}
              >
                {binanceOk
                  ? watchdog?.latency_ms
                    ? `${Math.round(watchdog.latency_ms)}\u00A0ms`
                    : 'OK'
                  : engineOnline
                    ? 'Sincronizando'
                    : 'Sin conexión'}
              </span>
              {wsConnected && (
                <span className="measured text-[10px] text-cool" title="WebSocket conectado">
                  WS
                </span>
              )}
            </div>

            {!isTerminal && (snapshot?.account && engineOnline && snapshot.fresh && unrealized != null && Number.isFinite(unrealized) ? (
              <div className="hidden xl:flex items-center gap-2 px-2.5 py-1">
                <Wallet size={12} className="text-cool shrink-0" aria-hidden="true" />
                <span className="measured text-ink text-xs" title={snapshot.dry_run ? 'Saldo simulado' : 'Balance Binance Futures'}>
                  ${snapshot.account.walletBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
                <span
                  className={`measured text-xs px-1.5 py-0.5 rounded-chip ${
                    unrealized > 0
                      ? 'bg-ok-soft text-ok'
                      : unrealized < 0
                        ? 'bg-bad-soft text-bad'
                        : 'bg-paper-3 text-muted'
                  }`}
                  title="PnL no realizado en vivo"
                >
                  {unrealized >= 0 ? '+' : ''}${unrealized.toFixed(2)}
                </span>
              </div>
            ) : <span className="px-2 text-muted">Saldo sin confirmar</span>)}
          </div>

          {/* Modo Simulación / Real (Ámbar = operador) */}
          {snapshot && (
            <button
              type="button"
              onClick={handleClickDryRun}
              disabled={togglingMode || !engineOnline}
              className={`px-2.5 py-1 rounded-pill text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                snapshot.dry_run
                  ? 'bg-accent-soft text-accent border-accent'
                  : snapshot.execution_env === 'TESTNET'
                    ? 'bg-cool-soft text-cool border-cool'
                    : 'bg-bad-soft text-bad border-bad'
              }`}
              title={
                snapshot.dry_run
                  ? 'Modo simulación activo. Clic para activar ejecución en Binance'
                  : snapshot.execution_env === 'TESTNET'
                    ? 'Entorno Binance Testnet / Demo activo (aislado de producción). Clic para regresar a simulación'
                    : 'Ejecución real en Binance activa. Clic para regresar a simulación'
              }
            >
              {snapshot.dry_run ? 'SIMULACIÓN' : snapshot.execution_env === 'TESTNET' ? 'TESTNET' : 'REAL'}{!engineOnline && ' (último modo)'}
            </button>
          )}

          {/* Switch Vigilante (Azul frío = instrumento automático) */}
          {engineOnline && snapshot && (
            <button
              type="button"
              onClick={handleToggleVigilante}
              disabled={togglingVigilante}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-pill border text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                snapshot.vigilante_enabled
                  ? 'bg-cool-soft border-cool text-cool'
                  : 'bg-paper-2 border-rule text-muted hover:text-ink hover:border-rule-2'
              }`}
              title="Activar o pausar la protección automática de nuevas entradas"
            >
              {snapshot.vigilante_enabled ? (
                <Shield size={13} aria-hidden="true" />
              ) : (
                <ShieldOff size={13} aria-hidden="true" />
              )}
              <span>Vigilante {snapshot.vigilante_enabled ? 'activo' : 'pausado'}</span>
            </button>
          )}

          {/* Modo claro / oscuro */}
          <ThemeToggle />

          {/* Sonido */}
          <button
            type="button"
            onClick={() => setSoundEnabled(!soundEnabled)}
            className="p-1.5 rounded-pill bg-paper-2 border border-rule text-muted hover:text-ink hover:border-rule-2 transition-colors cursor-pointer"
            title={soundEnabled ? 'Silenciar sonidos de alertas' : 'Activar sonidos de alertas'}
            aria-label={soundEnabled ? 'Silenciar sonidos' : 'Activar sonidos'}
          >
            {soundEnabled ? <Volume2 size={14} aria-hidden="true" /> : <VolumeX size={14} aria-hidden="true" />}
          </button>

          {/* Centro de eventos */}
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="relative p-1.5 rounded-pill bg-paper-2 border border-rule text-ink-2 hover:text-ink hover:border-rule-2 transition-colors cursor-pointer"
            title="Registro de eventos del motor"
            aria-label="Abrir centro de eventos"
          >
            <Bell size={14} aria-hidden="true" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-chip bg-accent text-accent-ink measured text-[10px] font-medium flex items-center justify-center">
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* MODAL CONFIRMACIÓN REAL BINANCE */}
      <ConfirmModal
        isOpen={!!confirmContext}
        onClose={() => setConfirmContext(null)}
        onConfirm={() => executeToggleDryRun(false)}
        loading={togglingMode}
        variant="warning"
        icon={<Zap size={18} aria-hidden="true" />}
        title="¿Activar ejecución real en Binance Futures?"
        description="Las órdenes, protecciones y grillas de desmonte que confirmes se enviarán directamente a tu cuenta real de Binance Futures."
        details={[
          { label: 'Modo actual', value: 'Simulación', tone: 'amber' },
          { label: 'Nuevo modo', value: 'Real Binance', tone: 'amber' },
          {
            label: 'Saldo real',
            value: 'Pendiente de verificación',
          },
        ]}
        confirmLabel="Activar modo real"
        cancelLabel="Seguir en simulación"
      />

      {/* NOTIFICATION DRAWER (Audit Trail style) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-[400] flex justify-end">
          <div
            className="fixed inset-0 bg-paper-3/80"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="relative w-full max-w-md bg-paper border-l border-rule-2 h-full flex flex-col z-10">
            <div className="px-5 py-4 border-b border-rule flex items-center justify-between bg-paper-2">
              <div>
                <h2 className="text-sm font-medium text-ink">Registro de eventos del motor</h2>
                <p className="text-xs text-muted mt-0.5">
                  Ejecuciones, protecciones, coberturas y estado de red
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllRead}
                    className="btn-quiet text-xs px-2.5 min-h-[30px]"
                  >
                    <CheckCheck size={13} aria-hidden="true" /> Leer todo
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="p-1.5 rounded-pill text-muted hover:text-ink hover:bg-paper cursor-pointer transition-colors"
                  aria-label="Cerrar centro de eventos"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="px-5 py-2.5 border-b border-rule bg-paper-3 flex items-center gap-1.5 text-xs">
              {(
                [
                  { id: 'all', label: `Todos (${notifications.length})` },
                  { id: 'alerts', label: 'Ejecuciones' },
                  { id: 'errors', label: 'Advertencias' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setNotifFilter(tab.id)}
                  className={`px-2.5 py-1 rounded-chip font-medium transition-colors cursor-pointer border ${
                    notifFilter === tab.id
                      ? 'bg-cool-soft border-cool text-cool'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-rule">
              {filteredNotifications.length === 0 ? (
                <div className="py-16 text-center text-xs text-muted">
                  Sin eventos registrados en esta categoría.
                </div>
              ) : (
                filteredNotifications.map((n) => {
                  const rowBg =
                    n.severity === 'error'
                      ? 'bg-bad-soft/60'
                      : n.severity === 'success'
                        ? 'bg-ok-soft/40'
                        : 'bg-paper';
                  const chipTone =
                    n.severity === 'error'
                      ? 'chip-bad'
                      : n.severity === 'warning'
                        ? 'chip-accent'
                        : n.severity === 'success'
                          ? 'chip-ok'
                          : 'chip-cool';
                  return (
                    <div key={n.id} className={`px-5 py-3.5 ${rowBg}`}>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={`chip ${chipTone}`}>{n.category}</span>
                          {n.symbol && <span className="measured text-xs text-ink">{n.symbol}</span>}
                        </div>
                        <time className="measured text-[11px] text-cool shrink-0">
                          {new Date(n.created_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
                        </time>
                      </div>
                      <p className="text-xs font-medium text-ink">{n.title}</p>
                      <p className="text-xs text-ink-2 mt-0.5 leading-relaxed">{n.message}</p>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
