'use client';

import { Moon, Sun } from 'lucide-react';
import { useThemeMode } from '@/app/hooks/useThemeMode';

interface ThemeToggleProps {
  showLabel?: boolean;
  className?: string;
}

export function ThemeToggle({ showLabel = false, className = '' }: ThemeToggleProps) {
  const { mode, toggleMode } = useThemeMode();
  const isDark = mode === 'dark';

  return (
    <button
      type="button"
      onClick={toggleMode}
      aria-label={isDark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
      title={isDark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
      className={`inline-flex items-center justify-center gap-1.5 rounded-pill border border-rule bg-paper-2 text-muted hover:text-ink hover:border-rule-2 transition-colors cursor-pointer ${
        showLabel ? 'px-3 py-1.5 text-xs font-medium' : 'p-2'
      } ${className}`}
    >
      {isDark ? (
        <Sun size={14} aria-hidden="true" />
      ) : (
        <Moon size={14} aria-hidden="true" />
      )}
      {showLabel && <span>{isDark ? 'Claro' : 'Oscuro'}</span>}
    </button>
  );
}
