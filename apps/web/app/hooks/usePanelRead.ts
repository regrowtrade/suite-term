'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

function subscribe(listener: () => void) {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function usePageVisible() {
  return useSyncExternalStore(subscribe, () => document.visibilityState !== 'hidden', () => false);
}

// Solo para GET de pantalla. Nunca reintentar automáticamente solicitudes de ejecución.
export function usePanelRead<T>(key: string, interval: number, read: (signal: AbortSignal) => Promise<T>) {
  const visible = usePageVisible();
  const activeKey = visible ? key : '';
  const [state, setState] = useState<{
    key: string; data: T | null; error: string | null; loading: boolean;
  }>({ key: '', data: null, error: null, loading: false });
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce(n => n + 1), []);
  if (state.key !== activeKey) {
    setState({ key: activeKey, data: null, error: null, loading: !!activeKey });
  }

  useEffect(() => {
    if (!activeKey) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let delay = interval;
    async function load() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
      setState(prev => ({ ...prev, loading: true }));
      try {
        const data = await read(signal);
        if (controller.signal.aborted) return;
        delay = interval;
        setState({ key: activeKey, data, error: null, loading: false });
      } catch (e) {
        if (controller.signal.aborted) return;
        const error = signal.aborted ? 'Tiempo de lectura agotado.' :
          e instanceof Error ? e.message : 'Lectura sin confirmar.';
        setState(prev => ({ ...prev, error, loading: false }));
        delay = Math.min(delay * 2, 30000);
      }
      timer = setTimeout(load, delay);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeKey, interval, nonce, read]);

  return { ...state, refresh };
}
