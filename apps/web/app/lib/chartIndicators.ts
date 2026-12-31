// Indicadores financieros puros y auditables para PriceLadderChart (Fase 7A).
// Separación estricta entre el histórico visual del gráfico y el acumulador de sesión UTC del VWAP.

export interface OhlcCandle {
  time: number; // timestamp UNIX en segundos (apertura de vela)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume?: number;
}

export interface LinePoint {
  time: number;
  value: number;
}

export type VwapMethod = 'quote_volume' | 'typical_price';
export type VwapStatus = 'idle' | 'syncing' | 'verified' | 'unverified';

export const INTERVAL_SECONDS: Record<string, number> = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '2h': 7200,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
  '1M': 2592000,
};

export function utcDayStart(epochSec: number): number {
  return Math.floor(epochSec / 86400) * 86400;
}

function validNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function candleContribution(c: OhlcCandle, useQuoteVolume: boolean): { pv: number; vol: number } {
  const vol = validNumber(c.volume) && c.volume > 0 ? c.volume : 0;
  if (vol <= 0) return { pv: 0, vol: 0 };
  if (useQuoteVolume && validNumber(c.quote_volume) && c.quote_volume > 0) {
    return { pv: c.quote_volume, vol };
  }
  const typical = (c.high + c.low + c.close) / 3;
  return { pv: typical * vol, vol };
}

export function computeSMA(candles: OhlcCandle[], period: number): LinePoint[] {
  const out: LinePoint[] = [];
  if (period < 2 || candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i += 1) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) {
      out.push({ time: candles[i].time, value: sum / period });
    }
  }
  return out;
}

export function computeEMA(candles: OhlcCandle[], period: number): LinePoint[] {
  const out: LinePoint[] = [];
  if (period < 2 || candles.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += candles[i].close;
  let ema = sum / period;
  out.push({ time: candles[period - 1].time, value: ema });
  for (let i = period; i < candles.length; i += 1) {
    ema = candles[i].close * k + ema * (1 - k);
    out.push({ time: candles[i].time, value: ema });
  }
  return out;
}

export interface BollingerResult {
  upper: LinePoint[];
  middle: LinePoint[];
  lower: LinePoint[];
}

export function computeBollingerBands(
  candles: OhlcCandle[],
  period = 20,
  stdDev = 3,
): BollingerResult {
  const upper: LinePoint[] = [];
  const middle: LinePoint[] = [];
  const lower: LinePoint[] = [];
  if (period < 2 || candles.length < period || stdDev <= 0) {
    return { upper, middle, lower };
  }

  for (let i = period - 1; i < candles.length; i += 1) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      sum += candles[j].close;
    }
    const mean = sum / period;
    let sqSum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = candles[j].close - mean;
      sqSum += diff * diff;
    }
    const sd = Math.sqrt(sqSum / period);
    const t = candles[i].time;
    middle.push({ time: t, value: mean });
    upper.push({ time: t, value: mean + stdDev * sd });
    lower.push({ time: t, value: mean - stdDev * sd });
  }

  return { upper, middle, lower };
}

export interface EmaCrossSignal {
  time: number;
  direction: 'bull' | 'bear';
  price: number;
}

export interface EmaCrossResult {
  fast: LinePoint[];
  slow: LinePoint[];
  crosses: EmaCrossSignal[];
}

export function computeEmaCross(
  candles: OhlcCandle[],
  fastPeriod = 7,
  slowPeriod = 25,
): EmaCrossResult {
  const fast = computeEMA(candles, fastPeriod);
  const slow = computeEMA(candles, slowPeriod);
  const crosses: EmaCrossSignal[] = [];

  if (!fast.length || !slow.length) {
    return { fast, slow, crosses };
  }

  const fastByTime = new Map<number, number>();
  for (const pt of fast) fastByTime.set(pt.time, pt.value);

  const candleByTime = new Map<number, OhlcCandle>();
  for (const c of candles) candleByTime.set(c.time, c);

  let prevDiff: number | null = null;
  for (const sPt of slow) {
    const fVal = fastByTime.get(sPt.time);
    if (fVal === undefined) continue;
    const diff = fVal - sPt.value;
    if (prevDiff !== null) {
      if (prevDiff <= 0 && diff > 0) {
        const c = candleByTime.get(sPt.time);
        crosses.push({ time: sPt.time, direction: 'bull', price: c ? c.low : sPt.value });
      } else if (prevDiff >= 0 && diff < 0) {
        const c = candleByTime.get(sPt.time);
        crosses.push({ time: sPt.time, direction: 'bear', price: c ? c.high : sPt.value });
      }
    }
    prevDiff = diff;
  }

  return { fast, slow, crosses };
}

/**
 * Acumulador incremental de VWAP de sesión UTC.
 * - Mantiene sus acumuladores independientes del recorte de velas visibles del gráfico.
 * - Procesa cada vela cerrada exactamente una vez (deduplicando timestamps repetidos).
 * - Reemplaza la vela abierta en curso sin duplicar volumen ni quote_volume.
 * - Reinicia acumuladores exactamente al cruzar las 00:00 UTC.
 * - Detecta huecos (velas faltantes) y sesiones incompletas.
 */
export class SessionVwapEngine {
  readonly barSeconds: number;
  private dayStart = -1;
  private closedPv = 0;
  private closedVol = 0;
  private closedLastTime = -1;
  private openCandle: OhlcCandle | null = null;
  private method: VwapMethod = 'typical_price';
  private hasSessionStart = false;
  private hasGaps = false;
  private pointsByTime = new Map<number, number>();
  private orderedTimes: number[] = [];

  constructor(interval: string) {
    this.barSeconds = INTERVAL_SECONDS[interval] ?? 900;
  }

  private resetDay(dayStart: number, startsAtMidnight: boolean) {
    this.dayStart = dayStart;
    this.closedPv = 0;
    this.closedVol = 0;
    this.closedLastTime = -1;
    this.openCandle = null;
    this.hasSessionStart = startsAtMidnight;
    this.hasGaps = false;
  }

  private commitOpenCandle() {
    if (!this.openCandle) return;
    const contrib = candleContribution(this.openCandle, this.method === 'quote_volume');
    this.closedPv += contrib.pv;
    this.closedVol += contrib.vol;
    this.closedLastTime = this.openCandle.time;
    this.openCandle = null;
  }

  private recordPoint(time: number, value: number) {
    if (!this.pointsByTime.has(time)) {
      this.orderedTimes.push(time);
    }
    this.pointsByTime.set(time, value);
  }

  /**
   * Hidrata el motor con un bloque de velas ordenadas (histórico visual + histórico de sesión UTC).
   * Cuando `sessionCompleteHint === false`, marca la sesión como incompleta.
   */
  hydrate(
    candles: OhlcCandle[],
    options?: { sessionStart?: number; sessionCompleteHint?: boolean; methodHint?: VwapMethod },
  ) {
    this.dayStart = -1;
    this.closedPv = 0;
    this.closedVol = 0;
    this.closedLastTime = -1;
    this.openCandle = null;
    this.hasSessionStart = false;
    this.hasGaps = false;
    this.pointsByTime.clear();
    this.orderedTimes = [];

    if (!candles.length) return;

    // Deduplicar por timestamp y ordenar ascendente (última lectura gana para una misma vela).
    const dedup = new Map<number, OhlcCandle>();
    for (const c of candles) {
      if (!validNumber(c.time) || !validNumber(c.high) || !validNumber(c.low) || !validNumber(c.close)) continue;
      dedup.set(c.time, c);
    }
    const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
    if (!sorted.length) return;

    const latestDay = options?.sessionStart ?? utcDayStart(sorted[sorted.length - 1].time);
    const currentDayCandles = sorted.filter((c) => utcDayStart(c.time) === latestDay);
    const posVolCurrent = currentDayCandles.filter((c) => validNumber(c.volume) && c.volume > 0);
    if (options?.methodHint) {
      this.method = options.methodHint;
    } else if (posVolCurrent.length > 0 && posVolCurrent.every((c) => validNumber(c.quote_volume) && (c.quote_volume ?? 0) > 0)) {
      this.method = 'quote_volume';
    } else {
      this.method = 'typical_price';
    }

    for (let idx = 0; idx < sorted.length; idx += 1) {
      const c = sorted[idx];
      const cDay = utcDayStart(c.time);
      const isLast = idx === sorted.length - 1;
      if (cDay !== this.dayStart) {
        if (this.openCandle) this.commitOpenCandle();
        this.resetDay(cDay, c.time <= cDay + this.barSeconds);
      } else if (this.closedLastTime >= 0 && c.time - this.closedLastTime > this.barSeconds) {
        this.hasGaps = true;
      }

      if (isLast) {
        // La última vela recibida se trata como vela abierta/en curso para poder actualizarla sin duplicar volumen.
        this.openCandle = c;
        const contrib = candleContribution(c, this.method === 'quote_volume');
        const totalVol = this.closedVol + contrib.vol;
        if (totalVol > 0) {
          this.recordPoint(c.time, (this.closedPv + contrib.pv) / totalVol);
        }
      } else {
        const contrib = candleContribution(c, this.method === 'quote_volume');
        this.closedPv += contrib.pv;
        this.closedVol += contrib.vol;
        this.closedLastTime = c.time;
        if (this.closedVol > 0) {
          this.recordPoint(c.time, this.closedPv / this.closedVol);
        }
      }
    }

    if (options?.sessionCompleteHint === false) {
      this.hasSessionStart = false;
    }
  }

  /**
   * Actualización incremental en tiempo real (WebSocket).
   * Devuelve el punto actualizado o `null` si se rechazó por fuera de orden o volumen total cero.
   */
  update(candle: OhlcCandle): { point: LinePoint | null; gapDetected: boolean; dayRolled: boolean } {
    if (!validNumber(candle.time) || !validNumber(candle.high) || !validNumber(candle.low) || !validNumber(candle.close)) {
      return { point: null, gapDetected: false, dayRolled: false };
    }
    const cDay = utcDayStart(candle.time);
    let dayRolled = false;
    let gapDetected = false;

    if (this.dayStart === -1) {
      this.method = validNumber(candle.quote_volume) && candle.quote_volume > 0 ? 'quote_volume' : 'typical_price';
      this.resetDay(cDay, candle.time <= cDay + this.barSeconds);
    } else if (cDay < this.dayStart) {
      // Vela antigua fuera de orden: ignorar sin contaminar la sesión actual.
      return { point: null, gapDetected: false, dayRolled: false };
    } else if (cDay > this.dayStart) {
      // Cambio exacto de día UTC (00:00 UTC): cerrar la sesión anterior y reiniciar acumuladores.
      this.commitOpenCandle();
      const startsAtMidnight = candle.time === cDay;
      this.resetDay(cDay, startsAtMidnight);
      if (!startsAtMidnight) this.hasGaps = true;
      dayRolled = true;
    } else if (this.openCandle) {
      if (candle.time < this.openCandle.time) {
        // Vela repetida o fuera de orden anterior a la vela en curso: ignorar.
        return { point: null, gapDetected: false, dayRolled: false };
      }
      if (candle.time > this.openCandle.time) {
        // La vela abierta anterior cerró definitivamente: consolidar una sola vez.
        if (candle.time - this.openCandle.time > this.barSeconds) {
          this.hasGaps = true;
          gapDetected = true;
        }
        this.commitOpenCandle();
      }
      // Si candle.time === this.openCandle.time, simplemente se sustituye this.openCandle sin duplicar volumen.
    } else if (this.closedLastTime >= 0) {
      if (candle.time <= this.closedLastTime) {
        return { point: null, gapDetected: false, dayRolled: false };
      }
      if (candle.time - this.closedLastTime > this.barSeconds) {
        this.hasGaps = true;
        gapDetected = true;
      }
    }

    // Al recibir el primer volumen positivo de la sesión con quote_volume, adoptar quote_volume;
    // si ya se usaba quote_volume y deja de llegar en una vela con volumen, degradar a typical_price.
    if (this.closedVol === 0 && validNumber(candle.volume) && candle.volume > 0 && validNumber(candle.quote_volume) && candle.quote_volume > 0) {
      this.method = 'quote_volume';
    } else if (this.method === 'quote_volume' && validNumber(candle.volume) && candle.volume > 0 && !(validNumber(candle.quote_volume) && candle.quote_volume > 0)) {
      this.method = 'typical_price';
    }

    this.openCandle = candle;
    const contrib = candleContribution(candle, this.method === 'quote_volume');
    const totalVol = this.closedVol + contrib.vol;
    if (totalVol <= 0) {
      return { point: null, gapDetected, dayRolled };
    }
    const vwap = (this.closedPv + contrib.pv) / totalVol;
    this.recordPoint(candle.time, vwap);
    return { point: { time: candle.time, value: vwap }, gapDetected, dayRolled };
  }

  getSeries(minTime?: number): LinePoint[] {
    const out: LinePoint[] = [];
    for (const t of this.orderedTimes) {
      if (minTime !== undefined && t < minTime) continue;
      const v = this.pointsByTime.get(t);
      if (v !== undefined) out.push({ time: t, value: v });
    }
    return out;
  }

  getLatest(): number | null {
    if (!this.orderedTimes.length) return null;
    const last = this.orderedTimes[this.orderedTimes.length - 1];
    return this.pointsByTime.get(last) ?? null;
  }

  getState(): {
    verified: boolean;
    hasSessionStart: boolean;
    hasGaps: boolean;
    method: VwapMethod;
    dayStart: number;
    processedVolume: number;
  } {
    const openVol = this.openCandle && validNumber(this.openCandle.volume) && this.openCandle.volume > 0
      ? this.openCandle.volume : 0;
    return {
      verified: this.dayStart >= 0 && this.hasSessionStart && !this.hasGaps,
      hasSessionStart: this.hasSessionStart,
      hasGaps: this.hasGaps,
      method: this.method,
      dayStart: this.dayStart,
      processedVolume: this.closedVol + openVol,
    };
  }
}
