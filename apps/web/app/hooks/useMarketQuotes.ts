'use client';

import { useCallback } from 'react';
import { engineApi, MarketQuote } from '@/app/lib/engineClient';
import { usePanelRead } from './usePanelRead';

export const QUOTES_MAX_AGE_MS = 10000;
export const QUOTES_FUTURE_TOLERANCE_MS = 1500;
const QUICK_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT'];

export function quoteAgeSeconds(quote: MarketQuote | undefined, clock: number): number | null {
  if (!quote || !clock || !Number.isFinite(quote.time)) return null;
  const diff = clock - quote.time;
  return diff < -QUOTES_FUTURE_TOLERANCE_MS ? null : Math.max(0, Math.floor(diff / 1000));
}

export function quoteIsFresh(quote: MarketQuote | undefined, clock: number): boolean {
  if (!quote || !clock || !Number.isFinite(quote.price) || quote.price <= 0) return false;
  const diff = clock - quote.time;
  return diff >= -QUOTES_FUTURE_TOLERANCE_MS && diff < QUOTES_MAX_AGE_MS;
}

export function useMarketQuotes(symbol: string, positions: string[], enabled: boolean, extraSymbols: string[] = []) {
  const watchSymbols = Array.from(new Set([symbol, ...positions, ...extraSymbols, ...QUICK_SYMBOLS])).slice(0, 16);
  const key = watchSymbols.join(',');
  const read = useCallback(async (signal: AbortSignal) => {
    const list = key.split(',');
    const res = await engineApi.getQuotes(list, signal);
    if (!res || !Array.isArray(res.quotes) || !Array.isArray(res.missing) || !Number.isFinite(res.as_of)) {
      throw new Error('Cotizaciones sin confirmar.');
    }
    const quotes: Record<string, MarketQuote> = {};
    for (const quote of res.quotes) {
      if (!quote || !list.includes(quote.symbol) || quotes[quote.symbol] || res.missing.includes(quote.symbol)
          || !Number.isFinite(quote.price) || quote.price <= 0 || !Number.isFinite(quote.time)) {
        throw new Error('Cotizaciones incoherentes.');
      }
      quotes[quote.symbol] = quote;
    }
    return { quotes, missing: list.filter(item => !quotes[item]), asOf: res.as_of };
  }, [key]);
  const { data, error, loading, refresh } = usePanelRead(enabled ? key : '', 4000, read);
  return {
    quotes: data?.quotes ?? {}, missing: data?.missing ?? [], asOf: data?.asOf ?? null,
    watchSymbols, error, loading, refresh,
  };
}
