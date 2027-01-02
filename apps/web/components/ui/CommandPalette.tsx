'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Search,
  Terminal,
  Radar,
  LayoutDashboard,
  ListOrdered,
  Sliders,
  User,
  Wallet,
  Shield,
  ShieldOff,
  CornerDownLeft,
  Activity,
  Sun,
  Moon,
} from 'lucide-react';
import { useAccount } from '@/app/context/AccountContext';
import { useEngine } from '@/app/hooks/useEngineStream';
import { useThemeMode } from '@/app/hooks/useThemeMode';
import { engineApi } from '@/app/lib/engineClient';

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
}

interface PaletteItem {
  id: string;
  group: 'Navegación' | 'Mercados' | 'Cuentas Journal' | 'Motor';
  label: string;
  sublabel?: string;
  keywords?: string;
  icon: React.ReactNode;
  badge?: string;
  badgeTone?: 'cool' | 'accent' | 'ok';
  onSelect: () => void;
}

const POPULAR_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'BNBUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
];

export function CommandPalette({ isOpen, onClose }: CommandPaletteProps) {
  if (!isOpen) return null;
  return <CommandPaletteInner onClose={onClose} />;
}

function CommandPaletteInner({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { accounts, selectedAccount, switchAccount } = useAccount();
  const { snapshot, engineOnline, refreshSnapshot } = useEngine();
  const { mode, toggleMode } = useThemeMode();

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        id: 'nav-terminal',
        group: 'Navegación',
        label: 'Terminal en vivo',
        sublabel: 'Gráfico de velas, escalera de precios y boleta de órdenes',
        keywords: 'terminal live chart order binance',
        icon: <Terminal size={15} className="text-cool" aria-hidden="true" />,
        onSelect: () => router.push('/terminal'),
      },
      {
        id: 'nav-radar',
        group: 'Navegación',
        label: 'Market Radar',
        sublabel: 'Escáner de volatilidad 30m / 2m y franjas VET',
        keywords: 'radar pump dump volatilidad',
        icon: <Radar size={15} className="text-cool" aria-hidden="true" />,
        onSelect: () => router.push('/radar'),
      },
      {
        id: 'nav-dashboard',
        group: 'Navegación',
        label: 'Rendimiento',
        sublabel: 'Curva de capital, win rate y analítica Hedge',
        keywords: 'dashboard pnl stats equity rendimiento',
        icon: <LayoutDashboard size={15} className="text-ink-2" aria-hidden="true" />,
        onSelect: () => router.push('/dashboard'),
      },
      {
        id: 'nav-trades',
        group: 'Navegación',
        label: 'Bitácora de operaciones',
        sublabel: 'Registro cronológico, filtros y exportación',
        keywords: 'trades bitacora journal historial csv excel',
        icon: <ListOrdered size={15} className="text-ink-2" aria-hidden="true" />,
        onSelect: () => router.push('/trades'),
      },
      {
        id: 'nav-settings',
        group: 'Navegación',
        label: 'Motor y sistema',
        sublabel: 'Parámetros por defecto, logs en vivo y pausa segura',
        keywords: 'settings motor config logs apagado',
        icon: <Sliders size={15} className="text-ink-2" aria-hidden="true" />,
        onSelect: () => router.push('/settings'),
      },
      {
        id: 'nav-profile',
        group: 'Navegación',
        label: 'Perfil del trader',
        sublabel: 'Estilo operativo, ubicación y notas personales',
        keywords: 'profile perfil usuario bio',
        icon: <User size={15} className="text-ink-2" aria-hidden="true" />,
        onSelect: () => router.push('/profile'),
      },
      {
        id: 'pref-theme',
        group: 'Navegación',
        label: mode === 'dark' ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro',
        sublabel: mode === 'dark' ? 'Alternar tema Console paper' : 'Alternar tema Console graphite',
        keywords: 'tema theme dark light oscuro claro modo apariencia',
        icon:
          mode === 'dark' ? (
            <Sun size={15} className="text-accent" aria-hidden="true" />
          ) : (
            <Moon size={15} className="text-cool" aria-hidden="true" />
          ),
        badge: mode === 'dark' ? 'Light' : 'Dark',
        badgeTone: 'accent',
        onSelect: () => toggleMode(),
      },
    ];

    if (engineOnline && snapshot) {
      list.push({
        id: 'engine-vigilante',
        group: 'Motor',
        label: snapshot.vigilante_enabled
          ? 'Pausar Vigilante automático'
          : 'Activar Vigilante automático',
        sublabel: snapshot.vigilante_enabled
          ? 'Protección activa en nuevas entradas'
          : 'Protección pausada',
        keywords: 'vigilante proteccion toggle on off',
        icon: snapshot.vigilante_enabled ? (
          <ShieldOff size={15} className="text-accent" aria-hidden="true" />
        ) : (
          <Shield size={15} className="text-cool" aria-hidden="true" />
        ),
        badge: snapshot.vigilante_enabled ? 'Activo' : 'Pausado',
        badgeTone: snapshot.vigilante_enabled ? 'cool' : 'accent',
        onSelect: async () => {
          await engineApi.toggleVigilante(!snapshot.vigilante_enabled, snapshot.safety.context);
          await refreshSnapshot();
        },
      });
    }

    const openSymbols = new Set((snapshot?.positions || []).map((p) => p.symbol));
    const allSymbols = Array.from(new Set([...openSymbols, ...POPULAR_SYMBOLS]));
    for (const sym of allSymbols) {
      const isOpenPos = openSymbols.has(sym);
      list.push({
        id: `sym-${sym}`,
        group: 'Mercados',
        label: sym,
        sublabel: isOpenPos ? 'Posición abierta en Binance Futures' : 'Abrir par en la terminal',
        keywords: `mercado par ${sym} ${sym.replace('USDT', '')}`,
        icon: <Activity size={14} className={isOpenPos ? 'text-ok' : 'text-cool'} aria-hidden="true" />,
        badge: isOpenPos ? 'Abierta' : 'Futures',
        badgeTone: isOpenPos ? 'ok' : 'cool',
        onSelect: () => router.push(`/terminal?symbol=${sym}`),
      });
    }

    for (const acc of accounts) {
      const isCurrent = selectedAccount?.id === acc.id;
      list.push({
        id: `acc-${acc.id}`,
        group: 'Cuentas Journal',
        label: acc.name,
        sublabel: `Capital inicial $${Number(acc.initialBalance).toLocaleString()}`,
        keywords: `cuenta account journal ${acc.name}`,
        icon: <Wallet size={14} className={isCurrent ? 'text-accent' : 'text-muted'} aria-hidden="true" />,
        badge: isCurrent ? 'Activa' : undefined,
        badgeTone: 'accent',
        onSelect: () => switchAccount(acc.id),
      });
    }

    return list;
  }, [accounts, selectedAccount, snapshot, engineOnline, router, switchAccount, refreshSnapshot, mode, toggleMode]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 12);

    const matched = items.filter((item) => {
      const hay = `${item.label} ${item.sublabel || ''} ${item.keywords || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const cleanTicker = query.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (cleanTicker.length >= 2 && cleanTicker.length <= 12) {
      const normalized = cleanTicker.endsWith('USDT') ? cleanTicker : `${cleanTicker}USDT`;
      if (!matched.some((m) => m.id === `sym-${normalized}`)) {
        matched.unshift({
          id: `custom-sym-${normalized}`,
          group: 'Mercados',
          label: normalized,
          sublabel: 'Abrir directamente en la terminal',
          icon: <Terminal size={15} className="text-accent" aria-hidden="true" />,
          badge: 'Abrir',
          badgeTone: 'accent',
          onSelect: () => router.push(`/terminal?symbol=${normalized}`),
        });
      }
    }

    return matched.slice(0, 12);
  }, [items, query, router]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0
        );
      } else if (e.key === 'Enter' && filtered[selectedIndex]) {
        e.preventDefault();
        filtered[selectedIndex].onSelect();
        onClose();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filtered, selectedIndex, onClose]);

  const grouped: { group: string; entries: { item: PaletteItem; index: number }[] }[] = [];
  filtered.forEach((item, index) => {
    let bucket = grouped.find((g) => g.group === item.group);
    if (!bucket) {
      bucket = { group: item.group, entries: [] };
      grouped.push(bucket);
    }
    bucket.entries.push({ item, index });
  });

  return (
    <div
      className="fixed inset-0 z-[400] flex items-start justify-center bg-paper-3/85 px-4 pt-[12vh]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Paleta de comandos"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl console-panel bg-paper-2 border-rule-2 overflow-hidden"
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-rule bg-paper-3">
          <Search size={16} className="text-muted shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder="Buscar símbolo (SOL, BTC), vista o cuenta Journal..."
            className="flex-1 bg-transparent text-sm text-ink placeholder:text-muted outline-none"
          />
          <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-chip bg-paper-2 border border-rule measured text-[11px] text-muted">
            Esc
          </kbd>
        </div>

        <div className="max-h-[380px] overflow-y-auto divide-y divide-rule">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted">
              Sin coincidencias para &ldquo;{query}&rdquo;.
            </div>
          ) : (
            grouped.map((g) => (
              <div key={g.group} className="py-1.5">
                <div className="px-4 py-1 text-xs font-medium text-muted">
                  {g.group}
                </div>
                <div>
                  {g.entries.map(({ item, index }) => {
                    const active = index === selectedIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setSelectedIndex(index)}
                        onClick={() => {
                          item.onSelect();
                          onClose();
                        }}
                        className={`w-full flex items-center justify-between gap-3 px-4 py-2 text-left transition-colors cursor-pointer ${
                          active ? 'bg-cool-soft text-ink' : 'text-ink-2 hover:bg-paper'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="shrink-0">{item.icon}</span>
                          <div className="min-w-0">
                            <p
                              className={`text-xs font-medium truncate ${
                                item.group === 'Mercados' ? 'measured text-ink' : 'text-ink'
                              }`}
                            >
                              {item.label}
                            </p>
                            {item.sublabel && (
                              <p className="text-xs text-muted truncate">{item.sublabel}</p>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {item.badge && (
                            <span
                              className={`chip ${
                                item.badgeTone === 'ok'
                                  ? 'chip-ok'
                                  : item.badgeTone === 'accent'
                                    ? 'chip-accent'
                                    : 'chip-cool'
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                          {active && <CornerDownLeft size={13} className="text-accent" aria-hidden="true" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="px-4 py-2 border-t border-rule bg-paper-3 flex items-center justify-between text-xs text-muted">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              <kbd className="px-1.5 py-0.5 rounded-chip bg-paper-2 border border-rule measured text-[11px] text-ink-2">
                ↑↓
              </kbd>
              Navegar
            </span>
            <span className="flex items-center gap-1.5">
              <kbd className="px-1.5 py-0.5 rounded-chip bg-paper-2 border border-rule measured text-[11px] text-ink-2">
                Enter
              </kbd>
              Abrir
            </span>
          </div>
          <span>Comando rápido</span>
        </div>
      </div>
    </div>
  );
}
