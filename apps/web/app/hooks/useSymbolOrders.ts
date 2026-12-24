'use client';

import { useCallback, useEffect, useState } from 'react';
import { engineApi, SymbolOrdersResponse } from '@/app/lib/engineClient';

export const ORDERS_MAX_AGE_MS = 12000;
export const ORDERS_FUTURE_TOLERANCE_MS = 1500;

export function orderBookAge(data: SymbolOrdersResponse | null, clock: number): number | null {
  if (!data || !clock || !Number.isFinite(data.as_of)) return null;
  const age = clock - data.as_of;
  return age < -ORDERS_FUTURE_TOLERANCE_MS ? null : Math.max(0, Math.floor(age / 1000));
}

export function orderBookIsVerified(
  data: SymbolOrdersResponse | null,
  error: string | null,
  online: boolean,
  clock: number,
  symbol: string,
): boolean {
  if (!online || error || !data || data.dry_run || data.symbol !== symbol || !clock) return false;
  const diff = clock - data.as_of;
  return diff >= -ORDERS_FUTURE_TOLERANCE_MS && diff <= ORDERS_MAX_AGE_MS;
}

interface OrderState {
  symbol: string;
  data: SymbolOrdersResponse | null;
  error: string | null;
  loading: boolean;
}

export function useSymbolOrders(symbol: string, enabled: boolean) {
  const [state, setState] = useState<OrderState>({ symbol: '', data: null, error: null, loading: false });
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (!enabled || !symbol) return;
    let active = true;
    let controller: AbortController | null = null;
    let requestId = 0;

    const load = async () => {
      const id = ++requestId;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      setState((previous) => ({
        symbol,
        data: previous.symbol === symbol ? previous.data : null,
        error: null,
        loading: true,
      }));
      try {
        const res = await engineApi.getSymbolOrders(symbol, current.signal);
        if (!active || id !== requestId) return;
        if (
          !res || res.symbol !== symbol || typeof res.dry_run !== 'boolean'
          || !Number.isFinite(res.as_of) || !Array.isArray(res.open_orders)
          || !Array.isArray(res.open_algos) || !Array.isArray(res.history)
          || !Array.isArray(res.entries)
        ) {
          throw new Error('Respuesta de órdenes sin confirmar.');
        }
        setState({ symbol, data: res, error: null, loading: false });
      } catch (err) {
        if (!active || id !== requestId || current.signal.aborted) return;
        setState((previous) => ({
          symbol,
          data: previous.symbol === symbol ? previous.data : null,
          error: err instanceof Error ? err.message : 'No se pudieron verificar las órdenes.',
          loading: false,
        }));
      }
    };

    void load();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 6000);
    return () => {
      active = false;
      clearInterval(timer);
      controller?.abort();
    };
  }, [symbol, enabled, nonce]);

  const current = enabled && state.symbol === symbol ? state : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: enabled && !!symbol ? (current ? current.loading : true) : false,
    refresh,
  };
}
