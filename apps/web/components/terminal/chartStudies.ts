export const studies = {
  vwap: 'VWAP · Sesión UTC',
  boll: 'Bandas de Bollinger · BB',
  emaCross: 'EMA Cross · Cruce de medias',
  ema: 'EMA · Media exponencial',
  sma: 'SMA · Media simple',
  volume: 'Volumen',
};

export type Study = keyof typeof studies;
export const studyKeys = Object.keys(studies) as Study[];
export type IndicatorPrefs = Record<Study, boolean> & {
  emaPeriod: number;
  smaPeriod: number;
  bollPeriod: number;
  bollStd: number;
  showLevels: boolean;
  hidden: Study[];
  collapsed: boolean;
};

export const IND_STORAGE_KEY = 'regrow.terminal.indicators.v1';

export function parseStudies(raw: string | null): IndicatorPrefs {
  const prefs: IndicatorPrefs = {
    volume: true, ema: false, emaPeriod: 20, sma: false, smaPeriod: 50,
    emaCross: true, boll: false, bollPeriod: 20, bollStd: 3,
    vwap: true, showLevels: true, hidden: [], collapsed: false,
  };
  if (!raw) return prefs;
  try {
    const saved = JSON.parse(raw);
    for (const key of [...studyKeys, 'showLevels', 'collapsed'] as const) {
      if (typeof saved[key] === 'boolean') prefs[key] = saved[key];
    }
    for (const key of ['emaPeriod', 'smaPeriod', 'bollPeriod'] as const) {
      const n = saved[key];
      if (Number.isInteger(n) && n >= (key === 'bollPeriod' ? 5 : 2) && n <= (key === 'bollPeriod' ? 100 : 200)) {
        prefs[key] = n;
      }
    }
    if (Number.isFinite(saved.bollStd) && saved.bollStd >= 1 && saved.bollStd <= 5) prefs.bollStd = saved.bollStd;
    if (Array.isArray(saved.hidden)) prefs.hidden = studyKeys.filter(k => prefs[k] && saved.hidden.includes(k));
  } catch { /* Mantener los valores iniciales si el almacenamiento está dañado. */ }
  return prefs;
}

export function toggleStudy(prefs: IndicatorPrefs, key: Study, visibilityOnly = false): Partial<IndicatorPrefs> {
  const hidden = prefs.hidden.filter(k => k !== key);
  if (!visibilityOnly) return { [key]: !prefs[key], hidden };
  if (prefs[key] && !prefs.hidden.includes(key)) hidden.push(key);
  return { hidden };
}

export function matchingStudies(query: string) {
  const normalize = (value: string) => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  return studyKeys.filter(key => normalize(studies[key]).includes(normalize(query.trim())));
}

export function candleEnd(time: number, interval: string, seconds: number) {
  if (interval !== '1M') return time + seconds;
  const date = new Date(time * 1000);
  return date.setUTCMonth(date.getUTCMonth() + 1) / 1000;
}
