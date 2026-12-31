'use client';

import { useSyncExternalStore } from 'react';

export type NumberLocaleMode = 'es' | 'intl';

const LOCALE_STORAGE_KEY = 'regrow.terminal.numberLocale.v1';
const localeListeners = new Set<() => void>();

function readLocaleMode(): NumberLocaleMode {
  if (typeof window === 'undefined') return 'es';
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return raw === 'intl' ? 'intl' : 'es';
  } catch {
    return 'es';
  }
}

let cachedLocale: NumberLocaleMode | null = null;

export function getNumberLocaleMode(): NumberLocaleMode {
  if (typeof window === 'undefined') return 'es';
  if (cachedLocale === null) cachedLocale = readLocaleMode();
  return cachedLocale;
}

export function setNumberLocaleMode(mode: NumberLocaleMode) {
  cachedLocale = mode;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  }
  localeListeners.forEach((fn) => fn());
}

function subscribeLocale(listener: () => void) {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function useNumberLocale(): [NumberLocaleMode, (mode: NumberLocaleMode) => void] {
  const mode = useSyncExternalStore<NumberLocaleMode>(subscribeLocale, getNumberLocaleMode, () => 'es');
  return [mode, setNumberLocaleMode];
}

function localeTag(mode?: NumberLocaleMode): string {
  return (mode ?? getNumberLocaleMode()) === 'intl' ? 'en-US' : 'es-ES';
}

/**
 * Calcula la cantidad exacta de decimales a partir de un paso de contrato (tickSize / stepSize)
 * sin recurrir a flotantes imprecisos ni notación científica.
 */
export function precisionFromStep(step?: string | number | null): number | null {
  if (step == null) return null;
  const raw = String(step).trim();
  if (!raw) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const expMatch = raw.match(/e-(\d+)$/i);
  if (expMatch) return Math.min(12, Math.max(0, Number(expMatch[1])));
  const dot = raw.indexOf('.');
  if (dot === -1) return 0;
  const frac = raw.slice(dot + 1).replace(/0+$/, '');
  return Math.min(12, frac.length);
}

function toFinite(value?: number | string | null): number | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function formatPlainDecimal(
  n: number,
  minDigits: number,
  maxDigits: number,
  mode?: NumberLocaleMode,
): string {
  const safeMax = Math.max(0, Math.min(12, maxDigits));
  const safeMin = Math.max(0, Math.min(safeMax, minDigits));
  // Evitar que un valor positivo pequeño se represente visualmente como 0
  if (n !== 0 && Math.abs(n) < 10 ** -safeMax) {
    const needed = Math.min(12, Math.ceil(-Math.log10(Math.abs(n))) + 2);
    return n.toLocaleString(localeTag(mode), {
      minimumFractionDigits: Math.min(needed, 12),
      maximumFractionDigits: Math.min(needed, 12),
    });
  }
  return n.toLocaleString(localeTag(mode), {
    minimumFractionDigits: safeMin,
    maximumFractionDigits: safeMax,
  });
}

function countDecimalPlaces(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const s = String(Math.abs(n)).toLowerCase();
  const expIdx = s.indexOf('e-');
  if (expIdx !== -1) {
    const base = s.slice(0, expIdx);
    const exp = Number(s.slice(expIdx + 2));
    const dot = base.indexOf('.');
    const fracLen = dot === -1 ? 0 : base.slice(dot + 1).replace(/0+$/, '').length;
    return Math.min(8, exp + fracLen);
  }
  const dot = s.indexOf('.');
  if (dot === -1) return 0;
  return Math.min(8, s.slice(dot + 1).replace(/0+$/, '').length);
}

/**
 * Calcula la precisión (decimales) y minMove reales para Lightweight Charts respetando tickSize
 * y garantizando al menos 5 decimales para activos con precio inferior a 1 USDT (y 6+ si < 0.01).
 */
export function computeChartPriceFormat(
  prices: number[],
  tickSize?: string | number | null,
): { precision: number; minMove: number } {
  const valid = prices.filter((p) => Number.isFinite(p) && p > 0);
  const refPrice = valid.length > 0 ? valid[valid.length - 1] : null;
  let observed = 0;
  for (const p of valid) {
    const d = countDecimalPlaces(p);
    if (d > observed) observed = d;
  }
  const stepPrec = precisionFromStep(tickSize);
  let precision: number;
  if (refPrice !== null && refPrice < 1) {
    const floor = refPrice < 0.01 ? 6 : 5;
    precision = Math.min(8, Math.max(stepPrec ?? 0, observed, floor));
  } else if (stepPrec !== null) {
    precision = Math.min(8, Math.max(stepPrec, observed));
  } else if (refPrice !== null) {
    const floor = refPrice < 10 ? 4 : 2;
    precision = Math.min(8, Math.max(observed, floor));
  } else {
    precision = 2;
  }
  const minMove = Number((10 ** -precision).toFixed(precision));
  return { precision, minMove };
}

export function formatPrice(
  value?: number | string | null,
  options?: { tickSize?: string | number | null; maxDigits?: number; mode?: NumberLocaleMode },
): string {
  const n = toFinite(value);
  if (n === null) return '—';
  const stepPrec = precisionFromStep(options?.tickSize);
  if (stepPrec !== null) {
    return formatPlainDecimal(n, stepPrec, stepPrec, options?.mode);
  }
  const abs = Math.abs(n);
  const autoDigits = options?.maxDigits ?? (abs === 0 ? 2 : abs < 0.01 ? 6 : abs < 1 ? 5 : abs < 100 ? 4 : 2);
  const minDigits = abs < 1 && abs > 0 ? Math.min(autoDigits, 5) : Math.min(autoDigits, 2);
  return formatPlainDecimal(n, minDigits, autoDigits, options?.mode);
}

export function formatQuantity(
  value?: number | string | null,
  options?: { stepSize?: string | number | null; maxDigits?: number; mode?: NumberLocaleMode },
): string {
  const n = toFinite(value);
  if (n === null) return '—';
  const stepPrec = precisionFromStep(options?.stepSize);
  if (stepPrec !== null) {
    return formatPlainDecimal(n, 0, stepPrec, options?.mode);
  }
  return formatPlainDecimal(n, 0, options?.maxDigits ?? 8, options?.mode);
}

export function formatCurrency(
  value?: number | string | null,
  options?: { digits?: number; unit?: string; minDigits?: number; mode?: NumberLocaleMode },
): string {
  const n = toFinite(value);
  if (n === null) return '—';
  const maxD = options?.digits ?? 2;
  const minD = options?.minDigits ?? Math.min(2, maxD);
  const formatted = formatPlainDecimal(n, minD, maxD, options?.mode);
  return options?.unit ? `${formatted} ${options.unit}` : formatted;
}

export function formatPnL(
  value?: number | string | null,
  options?: { digits?: number; unit?: string; mode?: NumberLocaleMode },
): string {
  const n = toFinite(value);
  if (n === null) return '—';
  const maxD = options?.digits ?? 2;
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  const body = formatPlainDecimal(Math.abs(n), Math.min(2, maxD), maxD, options?.mode);
  return options?.unit ? `${sign}${body} ${options.unit}` : `${sign}${body}`;
}

export function formatPercentage(
  value?: number | string | null,
  options?: { digits?: number; minDigits?: number; signed?: boolean; mode?: NumberLocaleMode },
): string {
  const n = toFinite(value);
  if (n === null) return '—';
  const maxD = options?.digits ?? 2;
  const minD = options?.minDigits ?? Math.min(2, maxD);
  const sign = options?.signed ? (n > 0 ? '+' : n < 0 ? '−' : '') : n < 0 ? '−' : '';
  const body = formatPlainDecimal(Math.abs(n), minD, maxD, options?.mode);
  return `${sign}${body}%`;
}

export function formatLeverage(value?: number | string | null): string {
  const n = toFinite(value);
  if (n === null || n <= 0) return '—';
  return `${Math.round(n)}×`;
}

export function formatNotional(
  value?: number | string | null,
  options?: { digits?: number; unit?: string; mode?: NumberLocaleMode },
): string {
  return formatCurrency(value, { digits: options?.digits ?? 2, unit: options?.unit, mode: options?.mode });
}

export function formatExposure(
  gross?: number | string | null,
  net?: number | string | null,
  options?: { digits?: number; mode?: NumberLocaleMode },
): string {
  const g = formatCurrency(gross, { digits: options?.digits ?? 2, mode: options?.mode });
  const n = formatCurrency(net, { digits: options?.digits ?? 2, mode: options?.mode });
  return `${g} / ${n}`;
}

export function formatRisk(
  value?: number | string | null,
  options?: { digits?: number; unit?: 'USDT' | 'PERCENT'; mode?: NumberLocaleMode },
): string {
  if (options?.unit === 'PERCENT') {
    return formatPercentage(value, { digits: options?.digits ?? 2, mode: options?.mode });
  }
  return formatCurrency(value, { digits: options?.digits ?? 2, unit: 'USDT', mode: options?.mode });
}

export function formatTimestamp(
  value?: number | string | Date | null,
  options?: { includeDate?: boolean; mode?: NumberLocaleMode },
): string {
  if (value == null) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const tag = localeTag(options?.mode);
  if (options?.includeDate) {
    return date.toLocaleString(tag, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }
  return date.toLocaleTimeString(tag, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

/**
 * Analiza una entrada decimal del usuario de forma estricta sin reinterpretar silenciosamente
 * separadores de miles ambiguos (por ejemplo "1,000" o "1.000,50" cuando hay múltiples separadores).
 */
export function parseUserDecimal(
  raw: string,
  mode?: NumberLocaleMode,
): { ok: true; canonical: string; value: number } | { ok: false; reason: string } {
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (!trimmed) return { ok: false, reason: 'Ingresa un importe numérico.' };
  const hasComma = trimmed.includes(',');
  const hasDot = trimmed.includes('.');
  if (hasComma && hasDot) {
    return { ok: false, reason: 'Usa un único separador decimal sin separadores de miles (ej. 1000.50 o 1000,50).' };
  }
  const activeMode = mode ?? getNumberLocaleMode();
  if (hasComma) {
    const parts = trimmed.split(',');
    if (parts.length > 2) {
      return { ok: false, reason: 'Formato numérico ambiguo: evita múltiples comas.' };
    }
    // En formato internacional, "1,000" (exactamente 3 dígitos tras coma con parte entera >= 1) es ambiguo.
    if (activeMode === 'intl' && parts[0].length >= 1 && parts[0] !== '0' && parts[1].length === 3) {
      return { ok: false, reason: 'Valor ambiguo («1,000»): usa punto para decimales y omite separadores de miles.' };
    }
  }
  if (hasDot) {
    const parts = trimmed.split('.');
    if (parts.length > 2) {
      return { ok: false, reason: 'Formato numérico ambiguo: evita múltiples puntos.' };
    }
    // En formato español, "1.000" (exactamente 3 dígitos tras punto con parte entera 1..3 dígitos) suele ser miles.
    if (activeMode === 'es' && parts[0].length >= 1 && parts[0].length <= 3 && parts[0] !== '0' && parts[1].length === 3) {
      return { ok: false, reason: 'Valor ambiguo («1.000»): escribe 1000 sin separador de miles o usa coma decimal.' };
    }
  }
  const normalized = trimmed.replace(',', '.');
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(normalized)) {
    return { ok: false, reason: 'Número positivo inválido.' };
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, reason: 'El importe debe ser un número finito mayor que cero.' };
  }
  return { ok: true, canonical: normalized, value };
}
