'use client';

import { useCallback } from 'react';
import { engineApi, SymbolOrdersResponse } from '@/app/lib/engineClient';
import { usePanelRead } from './usePanelRead';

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
  return diff >= -ORDERS_FUTURE_TOLERANCE_MS && diff < ORDERS_MAX_AGE_MS;
}

export function useSymbolOrders(symbol: string, context?: string) {
  const read = useCallback(async (signal: AbortSignal) => {
    const res = await engineApi.getSymbolOrders(symbol, signal);
    if (!res || res.symbol !== symbol || res.dry_run !== false || res.context !== context
        || !Number.isFinite(res.as_of) || !Array.isArray(res.open_orders)
        || !Array.isArray(res.open_algos) || !Array.isArray(res.history) || !Array.isArray(res.entries)) {
      throw new Error('Respuesta de órdenes sin confirmar.');
    }
    return res;
  }, [symbol, context]);
  return usePanelRead(context && symbol ? `${context}:${symbol}` : '', 6000, read);
}
