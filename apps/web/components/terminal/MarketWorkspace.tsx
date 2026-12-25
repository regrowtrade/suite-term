'use client';

import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Search, Star, ArrowUp, ArrowDown, Radar, RefreshCw, Plus } from 'lucide-react';
import { engineApi, EngineSnapshot, SymbolInfo } from '@/app/lib/engineClient';
import { useEngine } from '@/app/hooks/useEngineStream';
import { quoteAgeSeconds, quoteIsFresh, type useMarketQuotes } from '@/app/hooks/useMarketQuotes';
import { shortcutBlocked } from './shortcuts';
import { amount } from './EntrySummary';
import { formatPrice, useNumberLocale } from '@/app/lib/financialFormatters';

const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;
const LISTS_STORAGE_KEY = 'regrow.terminal.watchlists.v1';
const FAVORITES_STORAGE_KEY = 'regrow.terminal.favorites.v1';

interface CustomList {
  id: string;
  name: string;
  symbols: string[];
}

const DEFAULT_LISTS: CustomList[] = [
  { id: 'core', name: 'Principal', symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'] },
];

function readFavorites(): string[] {
  if (typeof window === 'undefined') return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  }
}

function readLists(): CustomList[] {
  if (typeof window === 'undefined') return DEFAULT_LISTS;
  try {
    const raw = window.localStorage.getItem(LISTS_STORAGE_KEY);
    if (!raw) return DEFAULT_LISTS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) return DEFAULT_LISTS;
    return parsed.filter(
      (item): item is CustomList =>
        item && typeof item.id === 'string' && typeof item.name === 'string' && Array.isArray(item.symbols)
    );
  } catch {
    return DEFAULT_LISTS;
  }
}

interface MarketWorkspaceProps {
  symbol: string;
  engineOnline: boolean;
  snapshot: EngineSnapshot | null;
  clock: number;
  quotesState: ReturnType<typeof useMarketQuotes>;
  onApplySymbol: (symbol: string) => void;
  onCustomSymbolsChange?: (symbols: string[]) => void;
}

function formatQuotePrice(price: number, tickSize?: string | null): string {
  return formatPrice(price, { tickSize });
}

export function MarketWorkspace({
  symbol, engineOnline, snapshot, clock, quotesState, onApplySymbol, onCustomSymbolsChange,
}: MarketWorkspaceProps) {
  useNumberLocale();
  const { radarAlerts, refreshRadar } = useEngine();
  const [input, setInput] = useState('');
  const [catalog, setCatalog] = useState<SymbolInfo[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'favorites' | 'radar'>('list');
  const [favorites, setFavorites] = useState<string[]>(() => readFavorites());
  const [lists, setLists] = useState<CustomList[]>(() => readLists());
  const [activeListId, setActiveListId] = useState<string>(() => readLists()[0]?.id ?? 'core');
  const [newListName, setNewListName] = useState('');
  const [creatingList, setCreatingList] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const activeList = useMemo(
    () => lists.find((l) => l.id === activeListId) ?? lists[0] ?? DEFAULT_LISTS[0],
    [lists, activeListId]
  );

  useEffect(() => {
    onCustomSymbolsChange?.(Array.from(new Set([...favorites, ...activeList.symbols])));
  }, [favorites, activeList, onCustomSymbolsChange]);

  useEffect(() => {
    if (!engineOnline) return;
    let active = true;
    engineApi.getSymbols()
      .then((res) => {
        if (!active) return;
        if (res && Array.isArray(res.symbols)) {
          const items = res.symbols.filter((item): item is SymbolInfo =>
            !!item && typeof item.symbol === 'string' && item.symbol.endsWith('USDT'));
          if (items.length) {
            setCatalog(items);
            setCatalogError(false);
          } else {
            setCatalog(null);
            setCatalogError(true);
          }
        } else {
          setCatalog(null);
          setCatalogError(true);
        }
      })
      .catch(() => {
        if (!active) return;
        setCatalog(null);
        setCatalogError(true);
      });
    return () => {
      active = false;
    };
  }, [engineOnline]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || shortcutBlocked(event)) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const persistFavorites = (next: string[]) => {
    setFavorites(next);
    try {
      window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const persistLists = (next: CustomList[]) => {
    setLists(next);
    try {
      window.localStorage.setItem(LISTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const toggleFavorite = (sym: string) => {
    if (favorites.includes(sym)) {
      persistFavorites(favorites.filter((item) => item !== sym));
    } else {
      persistFavorites([...favorites, sym]);
    }
  };

  const moveSymbol = (sym: string, delta: -1 | 1) => {
    if (viewMode === 'favorites') {
      const idx = favorites.indexOf(sym);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= favorites.length) return;
      const next = [...favorites];
      [next[idx], next[target]] = [next[target], next[idx]];
      persistFavorites(next);
      return;
    }
    const list = activeList;
    const base = Array.from(new Set([...list.symbols, ...quotesState.watchSymbols]));
    const idx = base.indexOf(sym);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= base.length) return;
    const nextSymbols = [...base];
    [nextSymbols[idx], nextSymbols[target]] = [nextSymbols[target], nextSymbols[idx]];
    persistLists(lists.map((l) => (l.id === list.id ? { ...l, symbols: nextSymbols } : l)));
  };

  const addSymbolToActiveList = (sym: string) => {
    if (activeList.symbols.includes(sym)) return;
    persistLists(lists.map((l) => (l.id === activeList.id ? { ...l, symbols: [sym, ...l.symbols] } : l)));
  };

  const createList = () => {
    const clean = newListName.trim().slice(0, 20);
    if (!clean) return;
    const id = `list-${Date.now()}`;
    const next = [...lists, { id, name: clean, symbols: [symbol] }];
    persistLists(next);
    setActiveListId(id);
    setNewListName('');
    setCreatingList(false);
  };

  const verifiedTelemetry = engineOnline && snapshot?.fresh && snapshot.as_of
    && clock > 0 && Math.abs(clock - snapshot.as_of) < 12000;

  const positionMap = useMemo(() => {
    const map = new Map<string, { pnl: number; label: string; tone: string }>();
    for (const p of snapshot?.positions || []) {
      if (p.long && p.short) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'L+S', tone: 'chip-accent' });
      } else if (p.long) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'LONG', tone: 'chip-ok' });
      } else if (p.short) {
        map.set(p.symbol, { pnl: p.unrealizedProfit, label: 'SHORT', tone: 'chip-bad' });
      }
    }
    return map;
  }, [snapshot]);

  const query = input.trim().toUpperCase();
  const suggestions = useMemo(() => {
    if (!catalog || !query) return [];
    return catalog
      .filter((item) => item.symbol.includes(query))
      .slice(0, 8);
  }, [catalog, query]);

  const choose = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean) {
      setInputError('Escribe un símbolo para abrir el par.');
      return;
    }
    const normalized = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    if (!SYMBOL_RE.test(normalized)) {
      setInputError('Símbolo inválido. Usa un contrato USDT, por ejemplo BTCUSDT.');
      return;
    }
    if (catalog && !catalog.some((item) => item.symbol === normalized)) {
      setInputError('Par no disponible en el catálogo de Binance Futures.');
      return;
    }
    setInput('');
    setInputError(null);
    addSymbolToActiveList(normalized);
    if (normalized !== symbol) onApplySymbol(normalized);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    choose(input);
  };

  const displayedSymbols = useMemo(() => {
    const base = viewMode === 'favorites'
      ? favorites
      : Array.from(new Set([...activeList.symbols, ...quotesState.watchSymbols]));
    if (!query) return base;
    return base.filter((item) => item.includes(query));
  }, [viewMode, favorites, activeList, quotesState.watchSymbols, query]);

  const anyFreshQuote = !quotesState.error
    && quotesState.watchSymbols.some((item) => quoteIsFresh(quotesState.quotes[item], clock));
  const quoteAsOfAge = quotesState.asOf && clock
    ? Math.max(0, Math.floor((clock - quotesState.asOf) / 1000))
    : null;

  return (
    <section className="watchlist-pane flex flex-col h-full min-h-0 bg-paper-2" aria-label="Watchlist y mercado">
      <div className="px-2.5 py-2 border-b border-rule flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 rounded-pill border border-rule bg-paper-3 p-0.5 text-[11px]" role="tablist" aria-label="Vista de watchlist">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            onClick={() => setViewMode('list')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer ${
              viewMode === 'list' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Listas
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'favorites'}
            onClick={() => setViewMode('favorites')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer ${
              viewMode === 'favorites' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Fav ({favorites.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'radar'}
            onClick={() => setViewMode('radar')}
            className={`px-2 py-0.5 rounded-chip font-medium cursor-pointer inline-flex items-center gap-1 ${
              viewMode === 'radar' ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            <Radar size={11} aria-hidden="true" />
            Radar ({radarAlerts.length})
          </button>
        </div>
        <button
          type="button"
          className="p-1 text-muted hover:text-ink cursor-pointer"
          aria-label="Actualizar precio actual"
          disabled={quotesState.loading || !engineOnline}
          onClick={() => {
            quotesState.refresh();
            if (viewMode === 'radar') void refreshRadar();
          }}
        >
          <RefreshCw size={12} className={quotesState.loading ? 'animate-spin' : ''} aria-hidden="true" />
        </button>
      </div>

      {viewMode !== 'radar' && (
        <div className="p-2 border-b border-rule space-y-1.5 shrink-0">
          <form onSubmit={submit} className="flex items-center gap-1" noValidate>
            <div className="relative flex-1 min-w-0">
              <Search size={13} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
              <input
                ref={inputRef}
                aria-label="Buscar símbolo"
                aria-invalid={inputError ? true : undefined}
                value={input}
                onChange={(event) => {
                  setInput(event.target.value.toUpperCase());
                  setInputError(null);
                }}
                className="console-input measured pl-7 pr-2 h-8 text-xs w-full"
                placeholder="Buscar par (/)"
                autoComplete="off"
              />
            </div>
            <button type="submit" className="btn-quiet min-h-8 px-2 text-xs">Abrir</button>
          </form>

          {viewMode === 'list' && (
            <div className="flex items-center gap-1 flex-wrap text-[11px]">
              {lists.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  aria-pressed={l.id === activeList.id}
                  onClick={() => setActiveListId(l.id)}
                  className={`px-2 py-0.5 rounded-chip border cursor-pointer ${
                    l.id === activeList.id
                      ? 'bg-cool-soft border-cool text-cool'
                      : 'border-rule bg-paper-3 text-muted hover:text-ink'
                  }`}
                >
                  {l.name}
                </button>
              ))}
              {creatingList ? (
                <div className="flex items-center gap-1 w-full pt-1">
                  <input
                    aria-label="Nombre de nueva lista"
                    value={newListName}
                    onChange={(e) => setNewListName(e.target.value)}
                    placeholder="Nombre lista"
                    className="console-input h-7 px-2 text-xs flex-1"
                  />
                  <button type="button" className="btn-quiet min-h-7 px-2 text-[11px]" onClick={createList}>Crear</button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setCreatingList(true)}
                  aria-label="Crear lista personalizada"
                  className="px-1.5 py-0.5 rounded-chip border border-rule bg-paper-3 text-muted hover:text-ink cursor-pointer inline-flex items-center gap-0.5"
                >
                  <Plus size={11} aria-hidden="true" /> Lista
                </button>
              )}
            </div>
          )}

          {inputError && <p role="alert" className="text-[11px] text-bad">{inputError}</p>}

          {suggestions.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5" aria-label="Sugerencias de símbolos">
              {suggestions.map((item) => (
                <button
                  type="button"
                  key={item.symbol}
                  onClick={() => choose(item.symbol)}
                  className="btn-quiet min-h-6 px-2 py-0.5 text-[11px] measured"
                >
                  {item.symbol}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* BODY SCROLL */}
      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-rule" role="listbox" aria-label="Acceso rápido a símbolos">
        {viewMode === 'radar' ? (
          radarAlerts.length === 0 ? (
            <p className="p-3 text-xs text-muted">
              Sin alertas activas del escáner de volatilidad. El radar reutiliza el escaneo del motor.
            </p>
          ) : (
            radarAlerts.slice(0, 40).map((alert) => (
              <button
                key={alert.id}
                type="button"
                data-symbol={alert.symbol}
                aria-pressed={alert.symbol === symbol}
                onClick={() => onApplySymbol(alert.symbol)}
                className={`w-full px-2.5 py-2 text-left flex items-center justify-between gap-2 cursor-pointer border-l-2 ${
                  alert.symbol === symbol
                    ? 'bg-cool-soft/60 border-l-cool'
                    : 'bg-paper-2 border-l-transparent hover:bg-paper'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="measured text-xs font-medium text-ink">{alert.symbol}</span>
                    <span className="chip chip-cool">{alert.alert_type}</span>
                  </div>
                  <div className="text-[11px] text-muted mt-0.5">
                    {alert.var_30m != null ? `30m ${alert.var_30m >= 0 ? '+' : ''}${alert.var_30m.toFixed(2)}%` : ''}
                    {alert.var_2m != null ? ` · 2m ${alert.var_2m >= 0 ? '+' : ''}${alert.var_2m.toFixed(2)}%` : ''}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="measured text-xs text-ink">{formatQuotePrice(alert.price)}</div>
                  <div className="measured text-[10px] text-muted">{alert.vet_bucket}</div>
                </div>
              </button>
            ))
          )
        ) : displayedSymbols.length === 0 ? (
          <p className="p-3 text-xs text-muted">Sin pares en esta vista.</p>
        ) : (
          displayedSymbols.map((item, idx) => {
            const quote = quotesState.quotes[item];
            const fresh = !quotesState.error && quoteIsFresh(quote, clock);
            const quoteAge = quoteAgeSeconds(quote, clock);
            const posInfo = verifiedTelemetry ? positionMap.get(item) : undefined;
            const isFav = favorites.includes(item);
            const priceText = fresh && quote ? formatQuotePrice(quote.price) : '—';
            const ageText = fresh && quoteAge !== null ? `${quoteAge} s`
              : quote || quotesState.missing.includes(item) ? 'sin verificar' : 'sin datos';
            const selected = item === symbol;

            return (
              <div
                key={item}
                className={`px-2 py-2 flex items-center gap-1.5 border-l-2 transition-colors ${
                  selected ? 'bg-cool-soft/50 border-l-cool' : 'bg-paper-2 border-l-transparent hover:bg-paper'
                }`}
              >
                <button
                  type="button"
                  aria-label={isFav ? `Quitar ${item} de favoritos` : `Marcar ${item} como favorito`}
                  aria-pressed={isFav}
                  onClick={() => toggleFavorite(item)}
                  className={`p-1 rounded-chip cursor-pointer shrink-0 ${isFav ? 'text-accent' : 'text-muted hover:text-ink'}`}
                >
                  <Star size={12} fill={isFav ? 'currentColor' : 'none'} aria-hidden="true" />
                </button>

                <button
                  type="button"
                  data-symbol={item}
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setInputError(null);
                    onApplySymbol(item);
                  }}
                  className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="measured text-xs font-medium text-ink truncate">{item}</span>
                      {posInfo && <span className={`chip ${posInfo.tone}`}>{posInfo.label}</span>}
                    </div>
                    <div className="text-[11px] text-muted truncate">
                      {posInfo ? (
                        <span className={`measured ${posInfo.pnl > 0 ? 'text-ok' : posInfo.pnl < 0 ? 'text-bad' : ''}`}>
                          PnL {posInfo.pnl >= 0 ? '+' : ''}{amount(posInfo.pnl, 2)}
                        </span>
                      ) : (
                        <span className={fresh ? 'text-muted' : 'text-accent'}>{ageText}</span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`measured text-xs ${fresh ? 'text-ink' : 'text-muted'}`}>{priceText}</div>
                    {posInfo && <div className="measured text-[10px] text-muted">{ageText}</div>}
                  </div>
                </button>

                <div className="flex flex-col shrink-0">
                  <button
                    type="button"
                    disabled={idx === 0}
                    aria-label={`Subir ${item}`}
                    onClick={() => moveSymbol(item, -1)}
                    className="p-0.5 text-muted hover:text-ink disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowUp size={10} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === displayedSymbols.length - 1}
                    aria-label={`Bajar ${item}`}
                    onClick={() => moveSymbol(item, 1)}
                    className="p-0.5 text-muted hover:text-ink disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowDown size={10} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* FOOTER */}
      <div className="px-2.5 py-1.5 border-t border-rule bg-paper-3 text-[11px] text-muted shrink-0 space-y-0.5">
        <p className="truncate">
          {quotesState.error
            ? 'Cotizaciones del mercado sin verificar. Entrada bloqueada.'
            : `${anyFreshQuote ? 'Cotizaciones verificadas' : quotesState.loading ? 'Consultando cotizaciones…' : 'Cotizaciones sin confirmar'}${quoteAsOfAge !== null ? ` · ${quoteAsOfAge} s` : ''}`}
        </p>
        <p className="truncate">
          {catalog ? `${catalog.length} pares USDT` : catalogError ? 'Catálogo sin verificar' : 'Cargando catálogo…'}
          {' · '}Sin lectura: <span className="measured">—</span>
        </p>
      </div>
    </section>
  );
}
