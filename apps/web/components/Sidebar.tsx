// components/Sidebar.tsx
'use client';

import { usePathname, useRouter } from 'next/navigation';
import Link, { useLinkStatus } from 'next/link';
import { useState, useRef, useEffect } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { authClient } from '@/app/lib/auth';
import { useAccount } from '@/app/context/AccountContext';
import { useAuth } from '@/app/hooks/useAuth';
import { useEngine } from '@/app/hooks/useEngineStream';
import {
  LayoutDashboard,
  ListOrdered,
  LogOut,
  User,
  ChevronDown,
  Plus,
  Wallet,
  Check,
  Settings,
  X,
  Terminal,
  Radar,
  Sliders,
  PanelLeftClose,
  PanelLeftOpen,
  Loader2,
} from 'lucide-react';
import { Logo } from './Logo';
import { CreateAccountModal } from './CreateAccountModal';

interface SidebarProps {
  drawer?: boolean;
  isOpen: boolean;
  onClose: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

const PREFETCH_ROUTES = ['/terminal', '/radar', '/settings', '/dashboard', '/trades'] as const;

function NavPendingSpinner({ collapsed }: { collapsed: boolean }) {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <Loader2
      size={12}
      aria-label="Cargando"
      className={`animate-spin text-cool shrink-0 ${collapsed ? 'absolute right-1 top-1' : 'ml-auto'}`}
    />
  );
}

export function Sidebar({ isOpen, onClose, collapsed, onToggleCollapse, drawer }: SidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { user } = useAuth();
  const { accounts, selectedAccount, switchAccount, currentBalance } = useAccount();
  const { snapshot, engineOnline, radarAlerts } = useEngine();

  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);

  const counts = engineOnline && snapshot?.fresh ? snapshot.active_counts : null;
  const openPositionsCount = counts?.positions;

  const menuItems = [
    {
      name: 'Terminal en vivo',
      path: '/terminal',
      icon: Terminal,
      badge: openPositionsCount && openPositionsCount > 0 ? String(openPositionsCount) : null,
      badgeClass: 'chip-ok',
    },
    {
      name: 'Market Radar',
      path: '/radar',
      icon: Radar,
      badge: radarAlerts.length > 0 ? String(Math.min(99, radarAlerts.length)) : null,
      badgeClass: 'chip-cool',
    },
    { name: 'Rendimiento', path: '/dashboard', icon: LayoutDashboard, badge: null, badgeClass: '' },
    { name: 'Bitácora', path: '/trades', icon: ListOrdered, badge: null, badgeClass: '' },
    { name: 'Motor y sistema', path: '/settings', icon: Sliders, badge: null, badgeClass: '' },
  ];

  const prefetchedRef = useRef(false);

  useEffect(() => {
    onClose();
  }, [pathname, onClose]);

  useEffect(() => {
    if (prefetchedRef.current) return;
    const targets = PREFETCH_ROUTES.filter((p) => p !== pathname);
    const timers: ReturnType<typeof setTimeout>[] = [];
    const startTimer = setTimeout(() => {
      prefetchedRef.current = true;
      targets.forEach((routePath, idx) => {
        const t = setTimeout(() => {
          router.prefetch(routePath);
        }, idx * 280);
        timers.push(t);
      });
    }, 900);
    return () => {
      clearTimeout(startTimer);
      timers.forEach((t) => clearTimeout(t));
    };
  }, [pathname, router]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleLogout = async () => {
    await authClient.signOut();
    router.push('/login');
  };

  return (
    <Tooltip.Provider delayDuration={800}>
      {isOpen && (
        <div
          onClick={onClose}
          className={`fixed inset-0 bg-paper-3/80 z-[290] ${drawer ? '' : 'md:hidden'}`}
        />
      )}

      <aside
        inert={drawer && !isOpen}
        className={`
          fixed left-0 top-0 h-screen bg-paper-3 border-r border-rule flex flex-col z-[300]
          transition-transform duration-200 ease-out
          ${isOpen ? 'translate-x-0 w-64' : '-translate-x-full w-64'}
          ${drawer ? '' : 'md:translate-x-0'} ${collapsed ? 'md:w-[60px]' : 'md:w-64'}
        `}
      >
        {/* 1. BRAND HEADER */}
        <div
          className={`h-11 flex items-center border-b border-rule shrink-0 ${
            collapsed ? 'justify-center px-2' : 'justify-between px-4'
          }`}
        >
          <Link href="/terminal" aria-label="Inicio Regrow Terminal" className="flex items-center min-w-0">
            <Logo size={collapsed ? 'icon' : 'sm'} />
          </Link>

          <button
            type="button"
            onClick={onToggleCollapse}
            title={drawer ? 'Cerrar navegación' : collapsed ? 'Expandir barra lateral' : 'Contraer barra lateral'}
            aria-label={drawer ? 'Cerrar navegación' : collapsed ? 'Expandir barra lateral' : 'Contraer barra lateral'}
            className={`hidden md:flex p-1.5 rounded-pill text-muted hover:text-ink hover:bg-paper-2 transition-colors cursor-pointer ${
              collapsed ? 'absolute -right-3 top-2.5 bg-paper-2 border border-rule-2 z-10' : ''
            }`}
          >
            {collapsed ? (
              <PanelLeftOpen size={14} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={15} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="md:hidden p-1.5 text-muted hover:text-ink rounded-pill hover:bg-paper-2 transition-colors cursor-pointer"
            aria-label="Cerrar navegación"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* 2. ACCOUNT SELECTOR (Journal) */}
        <div className={`${collapsed ? 'px-2' : 'px-3'} py-2.5 border-b border-rule shrink-0`} ref={dropdownRef}>
          <div className="relative">
            <Tooltip.Root open={collapsed ? undefined : false}>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                  className={`w-full bg-paper-2 hover:border-rule-2 border border-rule text-ink rounded-pill flex items-center transition-colors cursor-pointer ${
                    collapsed ? 'justify-center p-2' : 'justify-between px-3 py-2'
                  }`}
                >
                  <div className={`flex items-center overflow-hidden text-left ${collapsed ? '' : 'gap-2.5 flex-1 min-w-0 pr-1'}`}>
                    <Wallet size={15} className="text-cool shrink-0" aria-hidden="true" />
                    {!collapsed && (
                      <div className="overflow-hidden flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-muted truncate">Cuenta Journal</span>
                          {selectedAccount && (
                            <span className="measured text-xs text-ok shrink-0">
                              ${Number(currentBalance || selectedAccount.initialBalance).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                          )}
                        </div>
                        <span className="text-xs font-medium truncate block text-ink mt-0.5">
                          {selectedAccount?.name || 'Cargando…'}
                        </span>
                      </div>
                    )}
                  </div>
                  {!collapsed && (
                    <ChevronDown
                      size={14}
                      aria-hidden="true"
                      className={`text-muted transition-transform shrink-0 ${isDropdownOpen ? 'rotate-180 text-ink' : ''}`}
                    />
                  )}
                </button>
              </Tooltip.Trigger>
              {collapsed && (
                <Tooltip.Portal>
                  <Tooltip.Content
                    side="right"
                    sideOffset={10}
                    className="z-[600] px-3 py-2 rounded-pill bg-paper-2 border border-rule-2 text-xs text-ink"
                  >
                    <p className="font-medium">{selectedAccount?.name || 'Cuenta Journal'}</p>
                    {selectedAccount && (
                      <p className="measured text-ok mt-0.5">
                        ${Number(currentBalance || selectedAccount.initialBalance).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </p>
                    )}
                  </Tooltip.Content>
                </Tooltip.Portal>
              )}
            </Tooltip.Root>

            {isDropdownOpen && (
              <div
                className={`absolute top-full mt-1.5 w-60 console-panel bg-paper-2 border-rule-2 z-[100] overflow-hidden ${
                  collapsed ? 'left-0' : 'left-0 w-full'
                }`}
              >
                <div className="px-3 py-2 border-b border-rule flex items-center justify-between bg-paper-3">
                  <span className="text-xs font-medium text-muted">Tus cuentas</span>
                  <span className="measured text-xs text-muted">{accounts.length}</span>
                </div>
                <div className="max-h-52 overflow-y-auto divide-y divide-rule">
                  {accounts.map((acc) => {
                    const isSelected = selectedAccount?.id === acc.id;
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => {
                          switchAccount(acc.id);
                          setIsDropdownOpen(false);
                        }}
                        className={`w-full text-left px-3 py-2.5 text-xs hover:bg-paper transition-colors flex items-center justify-between cursor-pointer ${
                          isSelected ? 'bg-cool-soft' : ''
                        }`}
                      >
                        <div className="flex flex-col min-w-0 pr-2">
                          <span className={`font-medium truncate ${isSelected ? 'text-cool' : 'text-ink'}`}>
                            {acc.name}
                          </span>
                          <span className="measured text-xs text-muted">
                            Base ${Number(acc.initialBalance).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                        {isSelected && <Check size={14} className="text-cool shrink-0" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>

                <div className="border-t border-rule p-2 bg-paper-3">
                  <button
                    type="button"
                    onClick={() => {
                      setIsDropdownOpen(false);
                      setIsCreateModalOpen(true);
                    }}
                    className="w-full btn-quiet justify-center text-xs"
                  >
                    <Plus size={14} aria-hidden="true" /> Nueva cuenta
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 3. NAVIGATION MENU */}
        <nav aria-label="Navegación principal" className={`flex-1 ${collapsed ? 'px-2' : 'px-3'} py-2.5 space-y-1 overflow-y-auto`}>
          {menuItems.map((item) => {
            const isActive = pathname === item.path;
            const Icon = item.icon;
            const linkEl = (
              <Link
                key={item.path}
                href={item.path}
                prefetch={true}
                onMouseEnter={() => router.prefetch(item.path)}
                onFocus={() => router.prefetch(item.path)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center rounded-pill transition-colors relative border ${
                  collapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'
                } ${
                  isActive
                    ? 'bg-cool-soft border-cool text-ink font-medium'
                    : 'border-transparent text-muted hover:text-ink hover:bg-paper-2'
                }`}
              >
                <Icon
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 ${isActive ? 'text-cool' : 'text-muted'}`}
                />
                {!collapsed && <span className="text-xs font-medium truncate whitespace-nowrap">{item.name}</span>}
                {!collapsed && item.badge && (
                  <span className={`ml-auto chip measured ${item.badgeClass}`}>
                    {item.badge}
                  </span>
                )}
                <NavPendingSpinner collapsed={collapsed} />
              </Link>
            );

            if (!collapsed) return linkEl;

            return (
              <Tooltip.Root key={item.path}>
                <Tooltip.Trigger asChild>{linkEl}</Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content
                    side="right"
                    sideOffset={10}
                    className="z-[600] px-2.5 py-1.5 rounded-pill bg-paper-2 border border-rule-2 text-xs font-medium text-ink flex items-center gap-2"
                  >
                    <span>{item.name}</span>
                    {item.badge && <span className={`chip measured ${item.badgeClass}`}>{item.badge}</span>}
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            );
          })}

          {/* ENGINE STATUS TABLE */}
          {!collapsed ? (
            <div className="pt-4">
              <div className="console-panel bg-paper-2 overflow-hidden text-xs">
                <div className="px-3 py-2 border-b border-rule flex items-center justify-between">
                  <span className="font-medium text-ink-2">Motor Python</span>
                  <span
                    role="status"
                    className={`chip ${engineOnline ? 'chip-ok' : 'chip-bad'}`}
                  >
                    {engineOnline ? 'En línea' : 'Sin conexión'}
                  </span>
                </div>
                <div className="grid grid-cols-3 divide-x divide-rule text-center">
                  <div className="py-2 px-1">
                    <span className="block measured text-sm text-ink">
                      {counts?.protections ?? '—'}
                    </span>
                    <span className="text-[11px] text-muted">Prot.</span>
                  </div>
                  <div className="py-2 px-1">
                    <span className="block measured text-sm text-ink">
                      {counts?.hedges ?? '—'}
                    </span>
                    <span className="text-[11px] text-muted">Desm.</span>
                  </div>
                  <div className="py-2 px-1">
                    <span className="block measured text-sm text-ink">
                      {counts?.tp_monitors ?? '—'}
                    </span>
                    <span className="text-[11px] text-muted">Auto-TP</span>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="pt-3 flex justify-center">
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <div
                    role="status"
                    aria-label={engineOnline ? 'Motor Python en línea' : 'Motor Python sin conexión'}
                    className={`px-2 py-1 rounded-chip border measured text-[11px] ${
                      engineOnline
                        ? 'bg-ok-soft border-ok text-ok'
                        : 'bg-bad-soft border-bad text-bad'
                    }`}
                  >
                    {engineOnline ? 'ON' : 'OFF'}
                  </div>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content
                    side="right"
                    sideOffset={10}
                    className="z-[600] px-3 py-2 rounded-pill bg-paper-2 border border-rule-2 text-xs text-ink space-y-1"
                  >
                    <p className="font-medium">
                      Motor Python: <span className={engineOnline ? 'text-ok' : 'text-bad'}>{engineOnline ? 'En línea' : 'Sin conexión'}</span>
                    </p>
                    <p className="measured text-muted">
                      Prot {counts?.protections ?? '—'} / Desm {counts?.hedges ?? '—'} / TP {counts?.tp_monitors ?? '—'}
                    </p>
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            </div>
          )}
        </nav>

        {/* 4. USER PROFILE & LOGOUT */}
        <div className={`${collapsed ? 'p-2' : 'p-3'} border-t border-rule bg-paper-3 shrink-0`}>
          {user ? (
            <div className="space-y-1.5">
              <Link
                href="/profile"
                prefetch={true}
                onMouseEnter={() => router.prefetch('/profile')}
                onFocus={() => router.prefetch('/profile')}
                className={`flex items-center rounded-pill hover:bg-paper-2 transition-colors w-full text-left relative ${
                  collapsed ? 'justify-center p-1.5' : 'gap-2.5 p-2'
                }`}
                title={collapsed ? user.name || user.email || 'Perfil' : undefined}
              >
                <div className="w-8 h-8 rounded-pill bg-paper-2 border border-rule-2 flex items-center justify-center overflow-hidden shrink-0">
                  {user.image ? (
                    <img src={user.image} alt="" width={32} height={32} className="w-full h-full object-cover" />
                  ) : (
                    <User size={15} className="text-accent" aria-hidden="true" />
                  )}
                </div>
                {!collapsed && (
                  <>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium text-ink truncate">
                        {user.name || user.email?.split('@')[0]}
                      </p>
                      <p className="text-[11px] text-muted truncate">Perfil del trader</p>
                    </div>
                    <Settings size={14} className="text-muted shrink-0" aria-hidden="true" />
                  </>
                )}
              </Link>

              <button
                type="button"
                onClick={handleLogout}
                title={collapsed ? 'Cerrar sesión' : undefined}
                className={`w-full flex items-center justify-center gap-2 text-xs font-medium text-muted hover:text-bad hover:bg-bad-soft rounded-pill transition-colors cursor-pointer ${
                  collapsed ? 'py-2' : 'py-1.5'
                }`}
              >
                <LogOut size={13} aria-hidden="true" />
                {!collapsed && <span>Cerrar sesión</span>}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 p-2">
              <div className="w-8 h-8 rounded-pill console-skeleton shrink-0" />
              {!collapsed && (
                <div className="flex-1 space-y-1.5">
                  <div className="h-3 w-20 console-skeleton" />
                  <div className="h-2.5 w-12 console-skeleton" />
                </div>
              )}
            </div>
          )}
        </div>
      </aside>

      <CreateAccountModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
      />
    </Tooltip.Provider>
  );
}
