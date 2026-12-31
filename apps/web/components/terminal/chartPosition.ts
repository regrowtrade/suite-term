export interface PositionDrawing {
  kind: 'long' | 'short';
  entry: number;
  stop: number;
  target: number;
  start: number;
  end: number;
  mode: 'stop' | 'coverage';
  riskPct: number;
  riskUsdt?: number;
  initialStop?: number;
  leverage: number;
  capital?: number;
  rebuys: number;
  distance: number;
}

export interface ChartDraft {
  symbol: string;
  context: string;
  drawing: PositionDrawing;
  riskUsdt: number;
}

export function roundLevel(value: number, tick: string | null) {
  const step = Number(tick);
  return Number((step > 0 ? Math.round(value / step) * step : value).toPrecision(14));
}

export function positionError(d: PositionDrawing) {
  const sign = d.kind === 'long' ? 1 : -1;
  if (![d.entry, d.target, d.stop, d.start, d.end].every(v => Number.isFinite(v) && v > 0) || d.start >= d.end)
    return 'Revisa los precios y el rango temporal.';
  if (d.initialStop != null && (d.mode !== 'stop' || !Number.isFinite(d.initialStop) || d.initialStop <= 0 ||
      (d.entry - d.initialStop) * sign <= 0 || (d.stop - d.entry) * sign < 0))
    return 'Revisa el stop inicial usado para calcular la cantidad.';
  if ((d.entry - (d.initialStop ?? d.stop)) * sign <= 0 || (d.target - d.entry) * sign <= 0 || (d.target-d.stop)*sign <= 0)
    return d.kind === 'long' ? 'Long: riesgo < entrada < objetivo.' : 'Short: objetivo < entrada < riesgo.';
  if (d.riskUsdt != null) {
    if (!Number.isFinite(d.riskUsdt) || d.riskUsdt <= 0) return 'Indica un riesgo positivo en USDT.';
  } else if (!Number.isFinite(d.riskPct) || !(d.riskPct > 0 && d.riskPct <= 50)) return 'El riesgo debe ser positivo y como máximo 50 %.';
  if (!Number.isInteger(d.leverage) || d.leverage < 1 || d.leverage > 125) return 'Apalancamiento entero de 1 a 125.';
  if (d.capital != null && !(Number.isFinite(d.capital) && d.capital > 0)) return 'Indica un capital positivo.';
  if (d.mode !== 'coverage' && d.mode !== 'stop') return 'Selecciona el tipo de protección.';
  if (![0, 1, 2].includes(d.rebuys) || !Number.isFinite(d.distance) || !(d.distance > 0 && d.distance <= 50)) return 'Revisa las recompras y su distancia (0–50 %).';
  if (d.mode === 'coverage' && sign * (d.entry * (1 - sign * d.distance / 100) ** d.rebuys - d.stop) <= 0)
    return 'El gatillo debe quedar más allá de todas las recompras.';
  return '';
}

// Una vez alcanzada la entrada, el stop original sigue definiendo el tamaño.
export function movePosition<T extends PositionDrawing>(d: T, patch: Partial<PositionDrawing>): T {
  const next = { ...d, ...patch };
  const sign = next.kind === 'long' ? 1 : -1;
  next.initialStop = next.mode === 'stop' && (next.stop - next.entry) * sign >= 0
    ? d.initialStop ?? d.stop : undefined;
  return next;
}

// Estimación lineal USDT previa al redondeo del contrato. Pesos del motor: 1, 1, 2.
export function positionScenario(d: PositionDrawing) {
  const sign = d.kind === 'long' ? 1 : -1;
  const count = d.mode === 'coverage' ? d.rebuys : 0;
  const factor = 1 - sign * d.distance / 100;
  const levels = Array.from({ length: count }, (_, i) => d.entry * factor ** (i + 1));
  const weight = 2 ** count;
  const avg = (d.entry + (levels[0] ?? 0) + 2 * (levels[1] ?? 0)) / weight;
  // El objetivo directo solo incluye la entrada. En el gatillo ya se llenaron todas las recompras.
  const reference = d.initialStop ?? d.stop;
  const riskPerUnit = Math.abs(avg - reference) * weight;
  const rr = Math.abs(d.target - d.entry) / riskPerUnit;
  const priceRatio = Math.abs(d.target - d.entry) / Math.abs(reference - d.entry);
  return { levels, weight, avg, riskPerUnit, rr, priceRatio };
}

export function positionStats(d: PositionDrawing, wallet?: number | null) {
  const capital = d.capital ?? wallet;
  if (positionError(d) || (d.riskUsdt == null && (!capital || capital <= 0 || !Number.isFinite(capital)))) return null;
  const { levels, weight, avg, riskPerUnit, rr, priceRatio } = positionScenario(d);
  const risk = Number((d.riskUsdt ?? ((capital ?? 0) * d.riskPct / 100)).toFixed(8));
  const qty = risk / riskPerUnit;
  const reward = qty * Math.abs(d.target - d.entry);
  const notional = qty * d.entry;
  const margin = notional / d.leverage;
  const totalMargin = qty * weight * avg / d.leverage;
  if (![risk, qty, reward, notional, margin, totalMargin].every(n => n > 0 && Number.isFinite(n))) return null;
  const cleanTarget = d.entry + (d.entry - d.stop) * 1.5;
  const stopPnl = (d.stop - avg) * (d.kind === 'long' ? 1 : -1) * qty * weight;
  return { risk, qty, reward, stopPnl, notional, margin, totalMargin, levels, avg, totalQty: qty * weight,
    rr, priceRatio, cleanTarget: cleanTarget > 0 ? cleanTarget : null };
}
