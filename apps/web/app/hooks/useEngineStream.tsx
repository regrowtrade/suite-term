'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  ReactNode,
} from 'react';
import {
  engineApi,
  EngineSnapshot,
  EngineNotification,
  MarketAlertItem,
  VetStats,
  EngineLogEntry,
} from '@/app/lib/engineClient';

interface EngineContextValue {
  snapshot: EngineSnapshot | null;
  engineOnline: boolean;
  wsConnected: boolean;
  notifications: EngineNotification[];
  unreadCount: number;
  toasts: EngineNotification[];
  radarAlerts: MarketAlertItem[];
  vetStats: VetStats | null;
  logs: EngineLogEntry[];
  soundEnabled: boolean;
  setSoundEnabled: (v: boolean) => void;
  dismissToast: (id: string) => void;
  markAllRead: () => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  refreshRadar: () => Promise<void>;
}

const EngineContext = createContext<EngineContextValue | undefined>(undefined);

function snapshotCurrent(snap: EngineSnapshot, now: number) {
  if (!snap.as_of || !Number.isFinite(snap.as_of) || !snap.account ||
      !Number.isFinite(snap.account.walletBalance) || !Number.isFinite(snap.account.availableBalance)) return false;
  const age = now - snap.as_of;
  const oldest = snap.simulation?.oldest_price_at;
  return age >= -1500 && age < 12000 &&
    (oldest == null || (now - oldest >= -1500 && now - oldest < 10000));
}

function playAlertTone(severity: string) {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = severity === 'error' || severity === 'warning' ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(
      severity === 'error' ? 420 : severity === 'warning' ? 580 : 780,
      ctx.currentTime
    );
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.19);
  } catch {
    // Audio blocked before user interaction
  }
}

export function EngineProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [engineOnline, setEngineOnline] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [notifications, setNotifications] = useState<EngineNotification[]>([]);
  const [toasts, setToasts] = useState<EngineNotification[]>([]);
  const [radarAlerts, setRadarAlerts] = useState<MarketAlertItem[]>([]);
  const [vetStats, setVetStats] = useState<VetStats | null>(null);
  const [logs, setLogs] = useState<EngineLogEntry[]>([]);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const lastFrame = useRef(0);
  const newest = useRef(0);
  const receive = useCallback((snap: EngineSnapshot) => {
    const now = Date.now();
    if (!snap?.safety?.context || !Number.isFinite(snap.sent_at) || snap.sent_at > now + 1500
        || snap.sent_at <= newest.current) return;
    newest.current = snap.sent_at;
    lastFrame.current = now;
    setSnapshot({...snap, fresh: snap.fresh && snapshotCurrent(snap, now)});
    setEngineOnline(true);
    setNotifications(snap.notifications || []);
  }, []);

  const soundRef = useRef(soundEnabled);
  useEffect(() => {
    soundRef.current = soundEnabled;
  }, [soundEnabled]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback((ev: EngineNotification) => {
    setToasts((prev) => [ev, ...prev].slice(0, 4));
    if (soundRef.current) {
      playAlertTone(ev.severity);
    }
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== ev.id));
    }, 6500);
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const before = newest.current;
    try {
      const snap = await engineApi.getState();
      receive(snap);
    } catch {
      if (newest.current === before) setEngineOnline(false);
    }
  }, [receive]);

  const refreshRadar = useCallback(async () => {
    try {
      const data = await engineApi.getRadar();
      setRadarAlerts(data.alerts || []);
      setVetStats(data.stats || null);
    } catch {
      // Engine offline
    }
  }, []);

  const markAllRead = useCallback(async () => {
    try {
      await engineApi.markNotificationsRead();
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectDelay = 1000;
    const requests = new AbortController();

    function scheduleReconnect() {
      reconnectTimer = setTimeout(connectWs, reconnectDelay + Math.random() * 500);
      reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
    }

    async function bootstrap() {
      await Promise.all([refreshSnapshot(), refreshRadar()]);
      try {
        const res = await engineApi.getLogs();
        if (active) setLogs(res.logs || []);
      } catch {
        // Offline
      }
      connectWs();
    }

    async function connectWs() {
      if (!active) return;
      try {
        const tokenRes = await fetch('/api/engine/ws-token', {
          method: 'POST', cache: 'no-store', signal: requests.signal,
        });
        if (!active) return;
        if (tokenRes.status === 401 || tokenRes.status === 403) {
          setEngineOnline(false);
          return;
        }
        if (!tokenRes.ok) throw new Error('token fetch failed');
        const { wsUrl, ticket } = await tokenRes.json();
        if (!active) return;
        ws = new WebSocket(wsUrl, ['regrow-stream', ticket]);

        ws.onopen = () => {
          if (!active) return;
          reconnectDelay = 1000;
          setWsConnected(true);
          lastFrame.current = Date.now();
          pingTimer = setInterval(() => {
            if (ws?.readyState === WebSocket.OPEN) ws.send('ping');
          }, 20000);
        };

        ws.onmessage = (evt) => {
          if (!active) return;
          try {
            const frame = JSON.parse(evt.data);
            if (frame.type === 'state_snapshot') {
              const snap = frame.data as EngineSnapshot;
              receive(snap);
            } else if (frame.type === 'watchdog_status') {
              setSnapshot((prev) => (prev ? { ...prev, watchdog: frame.data } : prev));
            } else if (frame.type === 'notification') {
              const ev = frame.data as EngineNotification;
              setNotifications((prev) => [ev, ...prev.filter((x) => x.id !== ev.id)].slice(0, 80));
              pushToast(ev);
            } else if (frame.type === 'market_alert') {
              const { alert, stats } = frame.data as { alert: MarketAlertItem; stats: VetStats };
              setRadarAlerts((prev) => [alert, ...prev].slice(0, 120));
              if (stats) setVetStats(stats);
            } else if (frame.type === 'engine_log') {
              const entry = frame.data as EngineLogEntry;
              setLogs((prev) => [...prev, entry].slice(-300));
            }
          } catch {
            // Ignore malformed frame
          }
        };

        ws.onclose = () => {
          if (!active) return;
          setWsConnected(false);
          setEngineOnline(false);
          if (pingTimer) clearInterval(pingTimer);
          scheduleReconnect();
        };

        ws.onerror = () => {
          ws?.close();
        };
      } catch {
        if (!active) return;
        setWsConnected(false);
        scheduleReconnect();
      }
    }

    bootstrap();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && active) {
        void refreshSnapshot();
        if (!ws || ws.readyState === WebSocket.CLOSED) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          void connectWs();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const timeout = setInterval(() => {
      setSnapshot(prev => prev?.fresh && !snapshotCurrent(prev, Date.now())
        ? {...prev, fresh:false} : prev);
      if (lastFrame.current && Date.now() - lastFrame.current > 12000) {
        setEngineOnline(false);
        if (ws?.readyState === WebSocket.OPEN) ws.close();
      }
    }, 1000);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timeout);
      requests.abort();
      if (pingTimer) clearInterval(pingTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [refreshSnapshot, refreshRadar, pushToast, receive]);

  const unreadCount = notifications.filter((n) => !n.is_read).length;

  return (
    <EngineContext.Provider
      value={{
        snapshot,
        engineOnline,
        wsConnected,
        notifications,
        unreadCount,
        toasts,
        radarAlerts,
        vetStats,
        logs,
        soundEnabled,
        setSoundEnabled,
        dismissToast,
        markAllRead,
        refreshSnapshot,
        refreshRadar,
      }}
    >
      {children}
    </EngineContext.Provider>
  );
}

export function useEngine() {
  const ctx = useContext(EngineContext);
  if (!ctx) throw new Error('useEngine must be used inside EngineProvider');
  return ctx;
}
