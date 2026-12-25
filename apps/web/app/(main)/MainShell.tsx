'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';
import { Sidebar } from '@/components/Sidebar';
import { AccountProvider } from '@/app/context/AccountContext';
import { EngineProvider, useEngine } from '@/app/hooks/useEngineStream';
import { OnboardingModal } from '@/components/OnboardingModal';
import { TelemetryHeader } from '@/components/terminal/TelemetryHeader';
import { CommandPalette } from '@/components/ui/CommandPalette';
import { X, CheckCircle2, AlertTriangle, Info, ShieldAlert } from 'lucide-react';

function LiveToasts() {
  const { toasts, dismissToast } = useEngine();
  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-[500] flex flex-col gap-2 w-[350px] max-w-[calc(100vw-2rem)]">
      {toasts.map((t) => {
        const meta =
          t.severity === 'error'
            ? {
                border: 'border-bad bg-bad-soft',
                icon: <ShieldAlert size={15} className="text-bad shrink-0 mt-0.5" aria-hidden="true" />,
              }
            : t.severity === 'warning'
              ? {
                  border: 'border-accent bg-accent-soft',
                  icon: <AlertTriangle size={15} className="text-accent shrink-0 mt-0.5" aria-hidden="true" />,
                }
              : t.severity === 'success'
                ? {
                    border: 'border-ok bg-ok-soft',
                    icon: <CheckCircle2 size={15} className="text-ok shrink-0 mt-0.5" aria-hidden="true" />,
                  }
                : {
                    border: 'border-cool bg-cool-soft',
                    icon: <Info size={15} className="text-cool shrink-0 mt-0.5" aria-hidden="true" />,
                  };

        return (
          <div
            key={t.id}
            role="status"
            className={`px-3.5 py-3 rounded-pill border flex items-start justify-between gap-2.5 ${meta.border}`}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              {meta.icon}
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-ink-2">{t.category}</span>
                  {t.symbol && <span className="measured text-xs text-ink">{t.symbol}</span>}
                </div>
                <p className="text-xs font-medium text-ink mt-0.5">{t.title}</p>
                <p className="text-xs text-ink-2 mt-0.5 leading-snug">{t.message}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              className="p-1 text-muted hover:text-ink rounded-chip cursor-pointer shrink-0 transition-colors"
              aria-label="Cerrar aviso"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

const SIDEBAR_STORAGE_KEY = 'regrow.sidebar.collapsed';
const TERMINAL_SIDEBAR_STORAGE_KEY = 'regrow.terminal.sidebar.collapsed';
const sidebarListeners = new Set<() => void>();

function subscribeSidebar(listener: () => void) {
  sidebarListeners.add(listener);
  return () => {
    sidebarListeners.delete(listener);
  };
}

function getSidebarSnapshot() {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function getTerminalSidebarSnapshot() {
  try {
    const val = window.localStorage.getItem(TERMINAL_SIDEBAR_STORAGE_KEY);
    // En /terminal usar rail fino de iconos (60px, estilo Finandy) por defecto salvo expansión explícita.
    return val === null ? true : val === '1';
  } catch {
    return true;
  }
}

export default function MainShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isTerminal = pathname === '/terminal';
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const globalCollapsed = useSyncExternalStore(
    subscribeSidebar,
    getSidebarSnapshot,
    () => false
  );
  const terminalCollapsed = useSyncExternalStore(
    subscribeSidebar,
    getTerminalSidebarSnapshot,
    () => true
  );
  const sidebarCollapsed = isTerminal ? terminalCollapsed : globalCollapsed;
  const [cmdOpen, setCmdOpen] = useState(false);

  const handleCloseSidebar = useCallback(() => {
    setIsSidebarOpen(false);
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.repeat || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ||
          (e.target instanceof HTMLElement && e.target.closest('input,textarea,select,[contenteditable="true"]'))) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((prev) => !prev);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggleSidebarCollapse = () => {
    const next = !sidebarCollapsed;
    try {
      window.localStorage.setItem(
        isTerminal ? TERMINAL_SIDEBAR_STORAGE_KEY : SIDEBAR_STORAGE_KEY,
        next ? '1' : '0'
      );
    } catch {
      // ignore
    }
    sidebarListeners.forEach((fn) => fn());
  };

  return (
    <AccountProvider>
      <EngineProvider>
        <div className={`bg-paper text-ink flex flex-col md:flex-row relative ${isTerminal ? 'min-h-dvh terminal-shell-root' : 'min-h-screen'}`}>
          <OnboardingModal />
          <Sidebar
            isOpen={isSidebarOpen}
            onClose={handleCloseSidebar}
            collapsed={sidebarCollapsed}
            onToggleCollapse={toggleSidebarCollapse}
          />

          <div
            className={`flex-1 min-w-0 w-full flex flex-col ${isTerminal ? 'min-h-dvh terminal-shell-col' : 'min-h-screen'} ${
              sidebarCollapsed
                ? 'md:w-[calc(100%-60px)] md:ml-[60px]'
                : 'md:w-[calc(100%-16rem)] md:ml-64'
            }`}
          >
            <TelemetryHeader
              onOpenMobileMenu={() => setIsSidebarOpen(true)}
              onOpenCommandPalette={() => setCmdOpen(true)}
            />

            <main className={isTerminal
              ? 'flex-1 min-w-0 min-h-0 p-0 overflow-x-clip terminal-shell-main'
              : 'flex-1 min-w-0 p-4 md:p-6 overflow-y-auto overflow-x-clip'}
            >
              {isTerminal ? children : (
                <div className="max-w-[1520px] mx-auto min-w-0 pb-12">
                  {children}
                </div>
              )}
            </main>
          </div>

          <CommandPalette isOpen={cmdOpen} onClose={() => setCmdOpen(false)} />
          <LiveToasts />
        </div>
      </EngineProvider>
    </AccountProvider>
  );
}
