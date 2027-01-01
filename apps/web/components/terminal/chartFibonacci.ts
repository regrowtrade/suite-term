export const FIB_LEVELS = [
  { ratio: 0, color: 'var(--color-muted)' },
  { ratio: 0.236, color: 'var(--color-bad)' },
  { ratio: 0.382, color: '#f59e0b' },
  { ratio: 0.5, color: '#4caf50' },
  { ratio: 0.618, color: 'var(--fib-gold)' },
  { ratio: 0.66, color: 'var(--fib-gold)' },
  { ratio: 0.786, color: '#13bfc6' },
  { ratio: 1, color: '#467aff' },
  { ratio: 1.272, color: 'var(--color-bad)' },
  { ratio: 1.618, color: 'var(--color-ok)' },
];

export function fibLevels(start: number, end: number, ratios = FIB_LEVELS.map(l => l.ratio), reverse = false) {
  return [...new Set(ratios)].sort((a,b) => a-b).map(ratio => ({
    ratio,
    price: reverse ? start + (end - start) * ratio : end - (end - start) * ratio,
    color: FIB_LEVELS.find(l => l.ratio === ratio)?.color ?? 'var(--color-cool)',
  }));
}
