import type { capitalMovements, trades } from '@/db/schema';

type Trade = typeof trades.$inferSelect;
type Movement = typeof capitalMovements.$inferSelect;
export type CashEntry = Pick<Movement, 'id' | 'amount' | 'occurredAt' | 'voidedAt'>;

export type LedgerEvent = {
  at: number;
  id: number;
  kind: 'trade' | 'cash';
  amount: number;
  commission: number;
  funding: number;
  balance: number;
};

export function validUSD(value: string) {
  return typeof value === 'string' && /^\d{1,12}(\.\d{1,2})?$/.test(value);
}

// Preserve sub-cent exchange results until display. Cash entries are limited to cents.
const round = (value: number) => Number(value.toFixed(8));

export function isManaging(t: Trade) {
  return t.isHedge && t.hedgeTriggered && t.hedgeStatus === 'MANAGING';
}

export function realized(t: Trade) {
  if (isManaging(t)) return null;
  // journal_sync already includes signed commission and funding in pnl.
  if (t.pnl !== null) return Number(t.pnl);
  if (t.isHedge && t.hedgeTriggered && t.hedgePnl !== null) return Number(t.hedgePnl);
  if (t.exitPrice !== null) {
    return round((Number(t.exitPrice) - Number(t.entryPrice)) * Number(t.size) * (t.type === 'LONG' ? 1 : -1));
  }
  return t.status === 'BREAKEVEN' ? 0 : null;
}

export function ledger(initial: number, trades: Trade[], movements: CashEntry[]) {
  const events: LedgerEvent[] = [];
  for (const t of trades) {
    const amount = realized(t);
    if (amount === null) continue;
    events.push({
      at: (t.exitDate ?? t.entryDate).getTime(), id: t.id, kind: 'trade', amount,
      commission: Number(t.commission ?? 0), funding: Number(t.fundingFee ?? 0), balance: 0,
    });
  }
  for (const m of movements) {
    if (m.voidedAt) continue;
    events.push({
      at: m.occurredAt.getTime(), id: m.id, kind: 'cash', amount: Number(m.amount),
      commission: 0, funding: 0, balance: 0,
    });
  }
  // Same instant: settle trades first, then apply cash in recorded order.
  events.sort((a, b) => a.at - b.at || (a.kind === b.kind ? a.id - b.id : a.kind === 'trade' ? -1 : 1));
  let balance = initial;
  for (const event of events) {
    balance = round(balance + event.amount);
    event.balance = balance;
  }
  return events;
}

export function balanceBefore(events: LedgerEvent[], initial: number, at: number) {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (events[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? initial : events[lo - 1].balance;
}

export function overdrawn(events: LedgerEvent[]) {
  return events.some(e => e.kind === 'cash' && e.amount < 0 && e.balance < 0);
}

export type ChartPoint = {
  at: number | null;
  balance: number;
  pnl: number;
  returnPct: number | null;
  cash: number;
};

export function summarize(opening: number, events: LedgerEvent[]) {
  let balance = opening, pnl = 0, deposits = 0, withdrawals = 0;
  let grossProfit = 0, grossLoss = 0, commission = 0, funding = 0;
  let factor = 1, peak = 1, drawdown = 0, valid = true;
  const chart: ChartPoint[] = [{ at: null, balance, pnl, returnPct: 0, cash: 0 }];
  for (const e of events) {
    if (e.kind === 'cash') {
      if (e.amount > 0) deposits += e.amount;
      else withdrawals -= e.amount;
    } else {
      pnl = round(pnl + e.amount);
      commission += e.commission;
      funding += e.funding;
      const gross = round(e.amount - e.commission - e.funding);
      if (gross > 0) grossProfit += gross;
      else grossLoss += gross;
      // Chain returns on realized capital. Cash changes only the next denominator.
      if (e.amount !== 0 && (balance <= 0 || e.balance < 0 || factor === 0)) valid = false;
      if (valid && balance > 0) {
        factor *= e.balance / balance;
        peak = Math.max(peak, factor);
        drawdown = Math.max(drawdown, 100 * (1 - factor / peak));
      }
    }
    balance = e.balance;
    chart.push({
      at: e.at, balance, pnl, returnPct: valid ? round((factor - 1) * 100) : null,
      cash: e.kind === 'cash' ? e.amount : 0,
    });
  }
  return {
    opening, balance, pnl, deposits: round(deposits), withdrawals: round(withdrawals),
    commission: round(commission), funding: round(funding), grossProfit: round(grossProfit),
    grossLoss: round(grossLoss), returnPct: chart[chart.length - 1].returnPct,
    drawdown: valid ? round(drawdown) : null, chart,
  };
}

// Calendar boundaries use the same local time as the movement input and trade list.
export function localDay(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function dailySessions(initial: number, events: LedgerEvent[]) {
  const groups = new Map<string, LedgerEvent[]>();
  for (const event of events) {
    const date = localDay(event.at);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date)!.push(event);
  }
  let opening = initial;
  return Array.from(groups, ([date, group]) => {
    const { balance, pnl, returnPct, deposits, withdrawals } = summarize(opening, group);
    const day = { date, opening, balance, pnl, returnPct, deposits, withdrawals,
      traded: group.some(e => e.kind === 'trade') };
    opening = balance;
    return day;
  });
}

export function monthReport(initial: number, events: LedgerEvent[], month: string) {
  const start = new Date(`${month}-01T00:00:00`);
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  const entries = events.filter(e => e.at >= +start && e.at < +end);
  const opening = balanceBefore(events, initial, +start);
  const summary = summarize(opening, entries);
  const days = dailySessions(opening, entries);
  const sessions = days.filter(d => d.traded);
  const results = sessions.map(d => d.pnl);
  return {
    ...summary, days, count: sessions.length,
    wins: results.filter(p => p > 0).length, losses: results.filter(p => p < 0).length,
    even: results.filter(p => p === 0).length,
    best: sessions.length ? Math.max(...results) : null,
    worst: sessions.length ? Math.min(...results) : null,
    average: sessions.length ? summary.pnl / sessions.length : null,
  };
}
