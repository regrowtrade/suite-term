'use client';

import { useEffect, useState } from 'react';
import { engineApi, MarketQuote } from '@/app/lib/engineClient';

export const QUOTES_MAX_AGE_MS = 10000;
export const QUOTES_FUTURE_TOLERANCE_MS = 1500;

export function quoteAgeSeconds(quote: MarketQuote | undefined, clock: number): number | null {
  if (!quote || !clock || !Number.isFinite(quote.time)) return null;
  const diff = clock - quote.time;
  return diff < -QUOTES_FUTURE_TOLERANCE_MS ? null : Math.max(0, Math.floor(diff / 1000));
}

export function quoteIsFresh(quote: MarketQuote | undefined, clock: number): boolean {
  if (!quote || !clock || !Number.isFinite(quote.price) || quote.price <= 0) return false;
  const diff = clock - quote.time;
  return diff >= -QUOTES_FUTURE_TOLERANCE_MS && diff <= QUOTES_MAX_AGE_MS;
}

interface QuoteState {
  key: string;
  quotes: Record<string, MarketQuote>;
  missing: string[];
  asOf: number | null;
  error: string | null;
  loading: boolean;
}

const EMPTY_QUOTES: QuoteState = {
  key: '', quotes: {}, missing: [], asOf: null, error: null, loading: false,
};

export function useMarketQuotes(symbols: string[], enabled: boolean) {
  const [state, setState] = useState<QuoteState>(EMPTY_QUOTES);
  const key = symbols.join(',');

  useEffect(() => {
    if (!enabled || !key) return;
    const list = key.split(',');
    let active = true;
    let controller: AbortController | null = null;
    let requestId = 0;

    const load = async () => {
      const id = ++requestId;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      setState((previous) => (previous.key === key
        ? { ...previous, loading: true, error: null }
        : { ...EMPTY_QUOTES, key, loading: true }));
      try {
        const res = await engineApi.getQuotes(list, current.signal);
        if (!active || id !== requestId) return;
        if (!res || !Array.isArray(res.quotes) || !Array.isArray(res.missing) || !Number.isFinite(res.as_of)) {
          throw new Error('Cotizaciones sin confirmar.');
        }
        const next: Record<string, MarketQuote> = {};
        for (const quote of res.quotes) {
          if (
            quote && list.includes(quote.symbol) && Number.isFinite(quote.price)
            && quote.price > 0 && Number.isFinite(quote.time)
          ) {
            next[quote.symbol] = quote;
          }
        }
        setState({
          key,
          quotes: next,
          missing: res.missing.filter((item) => list.includes(item)),
          asOf: res.as_of,
          error: null,
          loading: false,
        });
      } catch (err) {
        if (!active || id !== requestId || current.signal.aborted) return;
        setState((previous) => ({
          ...(previous.key === key ? previous : { ...EMPTY_QUOTES, key }),
          error: err instanceof Error ? err.message : 'Cotizaciones sin verificar.',
          loading: false,
        }));
      }
    };

    void load();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 4000);
    return () => {
      active = false;
      clearInterval(timer);
      controller?.abort();
    };
  }, [key, enabled]);

  const current = enabled && key && state.key === key ? state : null;
  return {
    quotes: current?.quotes ?? {},
    missing: current?.missing ?? [],
    asOf: current?.asOf ?? null,
    error: current?.error ?? null,
    loading: enabled && !!key ? (current ? current.loading : true) : false,
  };
}
