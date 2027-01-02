// app/actions.ts
'use server';

import { db } from '@/app/lib/db';
// CORRECCIÓN: Quitamos 'user' de los imports. Solo usamos tus tablas de negocio.
import { trades, accounts, capitalMovements, userProfiles, tradeEvents } from '@/db/schema';
import { balanceBefore, isManaging, ledger, overdrawn, realized, summarize, validUSD } from './lib/capital';
import { desc, asc, eq, and, isNotNull, inArray, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { requireSessionUser } from './lib/authServer';

async function requireOwnedAccount(userId: string, accountId: number) {
  const [account] = await db.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.id, accountId)));
  if (!account) throw new Error('Cuenta no autorizada');
}

function ownedTrades(userId: string) {
  return and(
    eq(trades.userId, userId),
    inArray(trades.accountId, db.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, userId))),
  );
}

// --- ACCOUNT ACTIONS ---

export async function getAccounts(userId: string) {
  try {
    await requireSessionUser(userId);
    const data = await db.select().from(accounts).where(eq(accounts.userId, userId));
    return { success: true, data };
  } catch {
    return { success: false, data: [] };
  }
}

export async function createAccount(userId: string, name: string, balance: string) {
  try {
    await requireSessionUser(userId);
    if (!validUSD(balance)) return { success: false, error: 'Capital inicial inválido' };
    const [newAcc] = await db.insert(accounts).values({
      userId,
      name,
      initialBalance: balance
    }).returning();
    revalidatePath('/');
    return { success: true, data: newAcc };
  } catch (error) {
    console.error(error);
    return { success: false, error: 'Failed to create account' };
  }
}

// --- TRADE ACTIONS ---

export async function getTrades(userId: string, accountId: number) {
  try {
    await requireSessionUser(userId);
    const { account, rows, events } = await loadCapital(userId, accountId);
    const data = rows.map(t => ({
      ...t, entryBalance: balanceBefore(events, Number(account.initialBalance), t.entryDate.getTime()).toString(),
    }));
    return { success: true, data };
  } catch {
    return { success: false, data: [] };
  }
}

// Helper to parse numbers safely with comma or dot
function parseNum(val: string | number | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).trim().replace(',', '.');
  const n = parseFloat(cleaned);
  return isNaN(n) ? null : n;
}

export async function createTrade(formData: FormData) {
  const accountId = Number(formData.get('accountId'));
  const symbol = formData.get('symbol') as string;
  const type = formData.get('type') as string;
  const strategy = formData.get('strategy') as string || null;
  const entryPrice = formData.get('entryPrice') as string;
  const size = formData.get('size') as string;
  
  const exitPrice = formData.get('exitPrice') as string || null;
  const stopLoss = formData.get('stopLoss') as string || null;
  const takeProfit = formData.get('takeProfit') as string || null;

  // Hedge Mode Fields
  const isHedge = formData.get('isHedge') === 'true';
  const riskPercentage = (formData.get('riskPercentage') as string) || null;
  const riskAmount = (formData.get('riskAmount') as string) || null;
  const frozenLossRaw = (formData.get('frozenLoss') as string) || null;
  const hedgeTriggered = isHedge ? formData.get('hedgeTriggered') === 'true' : false;
  const hedgeStatus = isHedge ? ((formData.get('hedgeStatus') as string) || (hedgeTriggered ? 'WIN' : 'NOT_TRIGGERED')) : null;
  const hedgePnlRaw = isHedge && hedgeTriggered ? ((formData.get('hedgePnl') as string) || null) : null;
  const hedgePnlPercentRaw = isHedge && hedgeTriggered ? ((formData.get('hedgePnlPercent') as string) || null) : null;

  // Process hedge PnL and %
  let hedgePnlNum: number | null = null;
  let hedgePnlStr: string | null = null;
  let hedgePnlPercentStr: string | null = null;

  if (isHedge && hedgeTriggered && hedgeStatus && hedgeStatus !== 'MANAGING') {
    const rawPnl = parseNum(hedgePnlRaw);
    const rawPct = parseNum(hedgePnlPercentRaw);

    if (rawPnl !== null) {
      if (hedgeStatus === 'LOSS') hedgePnlNum = -Math.abs(rawPnl);
      else if (hedgeStatus === 'WIN') hedgePnlNum = Math.abs(rawPnl);
      else hedgePnlNum = 0;
      hedgePnlStr = hedgePnlNum.toString();
    } else if (hedgeStatus === 'BREAKEVEN') {
      hedgePnlNum = 0;
      hedgePnlStr = '0';
    }

    if (rawPct !== null) {
      let pct = rawPct;
      if (hedgeStatus === 'LOSS') pct = -Math.abs(rawPct);
      else if (hedgeStatus === 'WIN') pct = Math.abs(rawPct);
      else if (hedgeStatus === 'BREAKEVEN') pct = 0;
      hedgePnlPercentStr = pct.toString();
    } else if (hedgePnlNum !== null) {
      // Cálculo automático si no se ingresó el porcentaje manualmente
      const rAmount = parseNum(riskAmount);
      const rPct = parseNum(riskPercentage);
      if (rAmount && rPct && rAmount > 0) {
        const pct = (hedgePnlNum / rAmount) * rPct;
        hedgePnlPercentStr = pct.toFixed(2);
      }
    }
  }

  // Frozen loss (solo para MANAGING)
  let frozenLossStr: string | null = null;
  if (isHedge && hedgeTriggered && hedgeStatus === 'MANAGING') {
    const flNum = parseNum(frozenLossRaw);
    if (flNum !== null && flNum > 0) {
      frozenLossStr = Math.abs(flNum).toString();
    } else if (parseNum(riskAmount)) {
      frozenLossStr = Math.abs(parseNum(riskAmount)!).toString();
    }
  }

  let pnl: number | null = null;
  let status = 'OPEN';
  let exitDate: Date | null = null;

  if (hedgeStatus === 'MANAGING') {
    status = 'OPEN';
    pnl = null;
    exitDate = null;
  } else if (exitPrice) {
    const entry = parseNum(entryPrice) || 0;
    const exit = parseNum(exitPrice) || 0;
    const positionSize = parseNum(size) || 0;
    let totalPnl = (exit - entry) * positionSize * (type === 'LONG' ? 1 : -1);

    if (hedgePnlNum !== null) {
      totalPnl += hedgePnlNum;
    }
    
    pnl = totalPnl;
    if (pnl > 0) status = 'WIN';
    else if (pnl < 0) status = 'LOSS';
    else status = 'BREAKEVEN';

    exitDate = new Date();
  } else if (isHedge && hedgeTriggered && ['WIN', 'LOSS', 'BREAKEVEN'].includes(hedgeStatus || '')) {
    pnl = hedgePnlNum !== null ? hedgePnlNum : 0;
    status = hedgeStatus!;
    exitDate = new Date();
  }

  try {
    const userId = await requireSessionUser();
    await requireOwnedAccount(userId, accountId);
    await db.insert(trades).values({
      userId,
      accountId,
      symbol: symbol.toUpperCase(),
      type,
      strategy,
      entryPrice,
      exitPrice: hedgeStatus === 'MANAGING' ? null : exitPrice,
      size,
      pnl: hedgeStatus === 'MANAGING' ? null : (pnl !== null ? pnl.toString() : null),
      stopLoss,
      takeProfit,
      status: hedgeStatus === 'MANAGING' ? 'OPEN' : status,
      exitDate: hedgeStatus === 'MANAGING' ? null : exitDate,
      isHedge,
      riskPercentage,
      riskAmount,
      frozenLoss: hedgeStatus === 'MANAGING' ? frozenLossStr : null,
      hedgeTriggered,
      hedgeStatus,
      hedgePnl: hedgeStatus === 'MANAGING' ? null : hedgePnlStr,
      hedgePnlPercent: hedgeStatus === 'MANAGING' ? null : hedgePnlPercentStr,
    });
    revalidatePath('/');
    return { success: true };
  } catch (error) {
    console.error("Create trade error:", error);
    return { success: false, error: 'Failed to create trade' };
  }
}

export async function updateTrade(formData: FormData) {
    const id = Number(formData.get('tradeId'));
    const symbol = formData.get('symbol') as string;
    const type = formData.get('type') as string;
    const strategy = formData.get('strategy') as string || null;
    const entryPrice = formData.get('entryPrice') as string;
    const size = formData.get('size') as string;
    
    const exitPrice = formData.get('exitPrice') as string || null;
    const stopLoss = formData.get('stopLoss') as string || null;
    const takeProfit = formData.get('takeProfit') as string || null;

    // Hedge Mode Fields
    const isHedge = formData.get('isHedge') === 'true';
    const riskPercentage = (formData.get('riskPercentage') as string) || null;
    const riskAmount = (formData.get('riskAmount') as string) || null;
    const frozenLossRaw = (formData.get('frozenLoss') as string) || null;
    const hedgeTriggered = isHedge ? formData.get('hedgeTriggered') === 'true' : false;
    const hedgeStatus = isHedge ? ((formData.get('hedgeStatus') as string) || (hedgeTriggered ? 'WIN' : 'NOT_TRIGGERED')) : null;
    const hedgePnlRaw = isHedge && hedgeTriggered ? ((formData.get('hedgePnl') as string) || null) : null;
    const hedgePnlPercentRaw = isHedge && hedgeTriggered ? ((formData.get('hedgePnlPercent') as string) || null) : null;

    // Process hedge PnL and %
    let hedgePnlNum: number | null = null;
    let hedgePnlStr: string | null = null;
    let hedgePnlPercentStr: string | null = null;

    if (isHedge && hedgeTriggered && hedgeStatus && hedgeStatus !== 'MANAGING') {
      const rawPnl = parseNum(hedgePnlRaw);
      const rawPct = parseNum(hedgePnlPercentRaw);

      if (rawPnl !== null) {
        if (hedgeStatus === 'LOSS') hedgePnlNum = -Math.abs(rawPnl);
        else if (hedgeStatus === 'WIN') hedgePnlNum = Math.abs(rawPnl);
        else hedgePnlNum = 0;
        hedgePnlStr = hedgePnlNum.toString();
      } else if (hedgeStatus === 'BREAKEVEN') {
        hedgePnlNum = 0;
        hedgePnlStr = '0';
      }

      if (rawPct !== null) {
        let pct = rawPct;
        if (hedgeStatus === 'LOSS') pct = -Math.abs(rawPct);
        else if (hedgeStatus === 'WIN') pct = Math.abs(rawPct);
        else if (hedgeStatus === 'BREAKEVEN') pct = 0;
        hedgePnlPercentStr = pct.toString();
      } else if (hedgePnlNum !== null) {
        // Cálculo automático si no se ingresó el porcentaje manualmente
        const rAmount = parseNum(riskAmount);
        const rPct = parseNum(riskPercentage);
        if (rAmount && rPct && rAmount > 0) {
          const pct = (hedgePnlNum / rAmount) * rPct;
          hedgePnlPercentStr = pct.toFixed(2);
        }
      }
    }

    // Frozen loss (solo para MANAGING)
    let frozenLossStr: string | null = null;
    if (isHedge && hedgeTriggered && hedgeStatus === 'MANAGING') {
      const flNum = parseNum(frozenLossRaw);
      if (flNum !== null && flNum > 0) {
        frozenLossStr = Math.abs(flNum).toString();
      } else if (parseNum(riskAmount)) {
        frozenLossStr = Math.abs(parseNum(riskAmount)!).toString();
      }
    }
    
    let pnl: number | null = null;
    let status = 'OPEN';
    let exitDate: Date | null = null;

    if (hedgeStatus === 'MANAGING') {
      status = 'OPEN';
      pnl = null;
      exitDate = null;
    } else if (exitPrice) {
      const entry = parseNum(entryPrice) || 0;
      const exit = parseNum(exitPrice) || 0;
      const positionSize = parseNum(size) || 0;
      let totalPnl = (exit - entry) * positionSize * (type === 'LONG' ? 1 : -1);

      if (hedgePnlNum !== null) {
        totalPnl += hedgePnlNum;
      }

      pnl = totalPnl;
      if (pnl > 0) status = 'WIN';
      else if (pnl < 0) status = 'LOSS';
      else status = 'BREAKEVEN';

      exitDate = new Date();
    } else if (isHedge && hedgeTriggered && ['WIN', 'LOSS', 'BREAKEVEN'].includes(hedgeStatus || '')) {
      pnl = hedgePnlNum !== null ? hedgePnlNum : 0;
      status = hedgeStatus!;
      exitDate = new Date();
    }
  
    try {
      const updateData = {
        symbol: symbol.toUpperCase(),
        type,
        strategy,
        entryPrice,
        exitPrice: hedgeStatus === 'MANAGING' ? null : exitPrice,
        size,
        pnl: hedgeStatus === 'MANAGING' ? null : (pnl !== null ? pnl.toString() : null),
        stopLoss,
        takeProfit,
        status: hedgeStatus === 'MANAGING' ? 'OPEN' : status,
        exitDate: exitDate ? sql`coalesce(${trades.exitDate}, ${exitDate.toISOString()}::timestamp)` : null,
        isHedge,
        riskPercentage,
        riskAmount,
        frozenLoss: hedgeStatus === 'MANAGING' ? frozenLossStr : null,
        hedgeTriggered,
        hedgeStatus,
        hedgePnl: hedgeStatus === 'MANAGING' ? null : hedgePnlStr,
        hedgePnlPercent: hedgeStatus === 'MANAGING' ? null : hedgePnlPercentStr,
      };

      const userId = await requireSessionUser();
      const [updated] = await db.update(trades).set(updateData)
        .where(and(eq(trades.id, id), ownedTrades(userId))).returning({ id: trades.id });
      if (!updated) return { success: false, error: 'Operación no encontrada' };
  
      revalidatePath('/');
      return { success: true };
    } catch (error) {
      console.error('Error updating trade:', error);
      return { success: false, error: 'Failed to update trade' };
    }
}

export async function deleteTrade(id: number) {
    try {
        const userId = await requireSessionUser();
        const [deleted] = await db.delete(trades)
          .where(and(eq(trades.id, id), ownedTrades(userId))).returning({ id: trades.id });
        if (!deleted) return { success: false, error: 'Operación no encontrada' };
        revalidatePath('/');
        return { success: true };
    } catch {
        return { success: false, error: 'Failed to delete' };
    }
}

async function loadCapital(userId: string, accountId: number) {
  const owner = and(eq(accounts.id, accountId), eq(accounts.userId, userId));
  const [[account], rows, movements] = await db.batch([
    db.select().from(accounts).where(owner),
    db.select().from(trades).where(and(ownedTrades(userId), eq(trades.accountId, accountId)))
      .orderBy(desc(trades.entryDate)),
    db.select().from(capitalMovements)
      .where(inArray(capitalMovements.accountId, db.select({ id: accounts.id }).from(accounts).where(owner)))
      .orderBy(desc(capitalMovements.occurredAt), desc(capitalMovements.id)),
  ]);
  if (!account) throw new Error('Cuenta no autorizada');
  return { account, rows, movements, events: ledger(Number(account.initialBalance), rows, movements) };
}

export async function getCurrentBalance(userId: string, accountId: number) {
  await requireSessionUser(userId);
  const { account, events } = await loadCapital(userId, accountId);
  return (events.at(-1)?.balance ?? Number(account.initialBalance)).toFixed(2);
}

export async function getStats(userId: string, accountId: number, daysRange?: number) {
  try {
    await requireSessionUser(userId);
    const { account, rows, movements, events } = await loadCapital(userId, accountId);
    const initialBalance = Number(account.initialBalance);
    const cutoff = daysRange && Number.isFinite(daysRange) && daysRange > 0
      ? Date.now() - daysRange * 86_400_000 : -Infinity;
    const period = summarize(balanceBefore(events, initialBalance, cutoff), events.filter(e => e.at >= cutoff));
    const managingTrades = rows.filter(isManaging);
    const closedTrades = rows.filter(t => (t.exitDate ?? t.entryDate).getTime() >= cutoff && realized(t) !== null);
    let grossProfit = 0;
    let grossLoss = 0;
    let wins = 0;
    let losses = 0;

    const rebuyBuckets = {
      clean0: { label: '0 Recompras (Limpio)', total: 0, wins: 0, pnl: 0 },
      rebuy1: { label: '1 Recompra', total: 0, wins: 0, pnl: 0 },
      rebuy2: { label: '2 Recompras', total: 0, wins: 0, pnl: 0 },
      hedged: { label: 'Cobertura Activada', total: 0, wins: 0, pnl: 0 },
    };
    
    closedTrades.forEach(trade => {
      const pnl = realized(trade)!;
      if (pnl > 0) { grossProfit += pnl; wins++; } 
      else if (pnl < 0) { grossLoss += Math.abs(pnl); losses++; }

      const bucketKey = trade.hedgeTriggered
        ? 'hedged'
        : (trade.rebuyCount || 0) >= 2
          ? 'rebuy2'
          : (trade.rebuyCount || 0) === 1
            ? 'rebuy1'
            : 'clean0';
      rebuyBuckets[bucketKey].total += 1;
      if (pnl > 0) rebuyBuckets[bucketKey].wins += 1;
      rebuyBuckets[bucketKey].pnl += pnl;
    });

    // Calcular la cantidad congelada que se está perdiendo en coberturas en gestión (flotante pendiente)
    let totalFrozenLoss = 0;
    managingTrades.forEach(trade => {
      let loss = 0;
      if (trade.frozenLoss && !isNaN(Number(trade.frozenLoss)) && Number(trade.frozenLoss) > 0) {
        loss = Number(trade.frozenLoss);
      } else if (trade.riskAmount && !isNaN(Number(trade.riskAmount)) && Number(trade.riskAmount) > 0) {
        loss = Number(trade.riskAmount);
      } else if (trade.hedgePnl && !isNaN(Number(trade.hedgePnl)) && Number(trade.hedgePnl) !== 0) {
        loss = Math.abs(Number(trade.hedgePnl));
      } else if (trade.entryPrice && trade.stopLoss && trade.size) {
        const entry = Number(trade.entryPrice);
        const sl = Number(trade.stopLoss);
        const sz = Number(trade.size);
        if (!isNaN(entry) && !isNaN(sl) && !isNaN(sz)) {
          loss = Math.abs(entry - sl) * sz;
        }
      }
      totalFrozenLoss += loss;
    });

    const totalTrades = closedTrades.length;
    const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
    const profitFactor = grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? '∞' : '—';

    return {
      success: true,
      data: {
        totalTrades,
        accountId, events, movements, version: account.capitalVersion, target: account.targetBalance,
        createdAt: account.createdAt,
        netPnL: period.pnl.toFixed(2),
        winRate: winRate.toFixed(1),
        profitFactor,
        currentBalance: period.balance.toFixed(2),
        estimatedEquity: (period.balance - totalFrozenLoss).toFixed(2),
        opening: period.opening, returnPct: period.returnPct,
        deposits: period.deposits, withdrawals: period.withdrawals,
        initialBalance: account.initialBalance,
        chartData: period.chart,
        wins,
        losses,
        totalFrozenLoss: totalFrozenLoss.toFixed(2),
        managingCount: managingTrades.length,
        totalCommission: period.commission.toFixed(2),
        totalFundingFee: period.funding.toFixed(2),
        maxDrawdown: period.drawdown?.toFixed(2) ?? null,
        rebuyBreakdown: Object.values(rebuyBuckets).map((b) => ({
          ...b,
          pnl: Number(b.pnl.toFixed(2)),
          winRate: b.total > 0 ? Number(((b.wins / b.total) * 100).toFixed(1)) : 0,
        })),
      }
    };
  } catch (error) {
    console.error(error);
    return { success: false, data: null };
  }
}

type CapitalChange =
  | { type: 'deposit' | 'withdraw'; amount: string; at: number; note: string }
  | { type: 'void'; id: number }
  | { type: 'settings'; initial: string; target: string; confirmed: boolean };

export async function saveCapital(accountId: number, version: number, change: CapitalChange) {
  try {
    const userId = await requireSessionUser();
    const { account, rows, movements } = await loadCapital(userId, accountId);
    const conflict = 'La cuenta cambió. Actualiza la página antes de volver a intentarlo.';
    if (version !== account.capitalVersion) return { error: conflict };
    const invalid = 'Revisa el importe, la fecha y los datos del movimiento.';
    const insufficient = 'El saldo sería insuficiente para este retiro o uno posterior.';
    const initial = Number(account.initialBalance);
    // Compare and increment in the same statement as the write, including double submits.
    const owner = sql`id = ${accountId} AND user_id = ${userId} AND capital_version = ${version}`;
    const claim = sql`UPDATE accounts SET capital_version = capital_version + 1 WHERE ${owner} RETURNING id`;
    let statement;
    if (change.type === 'settings') {
      const corrected = Number(change.initial) !== initial;
      if (typeof change.initial !== 'string' || !change.initial) return { error: invalid };
      if ((corrected && (!validUSD(change.initial) || change.confirmed !== true)) ||
          (change.target !== '' && (!validUSD(change.target) || Number(change.target) <= 0))) {
        return { error: 'Revisa el capital y confirma cualquier corrección del importe inicial.' };
      }
      if (corrected && overdrawn(ledger(Number(change.initial), rows, movements))) return { error: insufficient };
      statement = sql`UPDATE accounts SET initial_balance = ${corrected ? change.initial : account.initialBalance}, target_balance = ${change.target || null},
        capital_version = capital_version + 1 WHERE ${owner} RETURNING id`;
    } else if (change.type === 'void') {
      if (!movements.some(m => m.id === change.id && !m.voidedAt)) return { error: conflict };
      if (overdrawn(ledger(initial, rows, movements.filter(m => m.id !== change.id)))) return { error: insufficient };
      statement = sql`WITH owned AS (${claim})
        UPDATE capital_movements SET voided_at = now()
        WHERE id = ${change.id} AND account_id IN (SELECT id FROM owned) AND voided_at IS NULL RETURNING id`;
    } else {
      if (!['deposit', 'withdraw'].includes(change.type) || !validUSD(change.amount) || Number(change.amount) <= 0 ||
          typeof change.note !== 'string' || change.note.length > 240 || !Number.isSafeInteger(change.at) ||
          change.at <= 0 || change.at > Date.now()) return { error: invalid };
      const amount = change.type === 'withdraw' ? `-${change.amount}` : change.amount;
      const occurredAt = new Date(change.at);
      const candidate = { id: Number.MAX_SAFE_INTEGER, amount, occurredAt, voidedAt: null };
      if (change.type === 'withdraw' && overdrawn(ledger(initial, rows, [...movements, candidate]))) {
        return { error: insufficient };
      }
      statement = sql`WITH owned AS (${claim})
        INSERT INTO capital_movements (account_id, amount, occurred_at, note)
        SELECT id, ${amount}, ${occurredAt.toISOString()}, ${change.note.trim()} FROM owned RETURNING id`;
    }
    const result = await db.execute(statement);
    if (!result.rows.length) return { error: conflict };
    revalidatePath('/dashboard');
    return { error: null };
  } catch {
    return { error: 'No se pudo confirmar el cambio. Verifica el historial antes de reintentar.' };
  }
}

export async function getStrategyStats(userId: string, accountId: number) {
  try {
    await requireSessionUser(userId);
    const accountTrades = await db.select({
      strategy: trades.strategy,
      pnl: trades.pnl,
      isHedge: trades.isHedge,
      hedgeTriggered: trades.hedgeTriggered,
      hedgePnl: trades.hedgePnl,
      hedgeStatus: trades.hedgeStatus
    })
    .from(trades)
    .where(and(
      ownedTrades(userId),
      eq(trades.accountId, accountId),
      isNotNull(trades.strategy)
    ));

    const strategyMap: Record<string, number> = {};

    accountTrades.forEach(t => {
      let pnl = 0;
      if (t.pnl !== null) pnl = Number(t.pnl);
      else if (t.isHedge && t.hedgeTriggered && t.hedgePnl !== null) pnl = Number(t.hedgePnl);
      if (pnl <= 0) return; 
      const strat = t.strategy || "Unknown";
      if (!strategyMap[strat]) strategyMap[strat] = 0;
      strategyMap[strat] += pnl;
    });

    const result = Object.entries(strategyMap)
      .map(([name, value]) => ({
        name,
        value: Number(value.toFixed(2))
      }))
      .sort((a, b) => b.value - a.value);

    return { success: true, data: result };

  } catch (error) {
    console.error("Strategy stats error:", error);
    return { success: false, data: [] };
  }
}

// 9. Get Hedge Analytics
export async function getHedgeStats(userId: string, accountId: number) {
  try {
    await requireSessionUser(userId);
    const hedgeTrades = await db.select()
      .from(trades)
      .where(and(
        ownedTrades(userId),
        eq(trades.accountId, accountId),
        eq(trades.isHedge, true)
      ))
      .orderBy(desc(trades.entryDate));

    const totalHedgeTrades = hedgeTrades.length;
    let notTriggeredCount = 0;
    let notTriggeredPnl = 0;
    let triggeredCount = 0;
    let winCount = 0;
    let lossCount = 0;
    let breakevenCount = 0;
    let managingCount = 0;
    let totalHedgePnl = 0;
    let totalHedgeWinsPnl = 0;
    let totalHedgeLossesPnl = 0;
    let totalManagingFrozenLoss = 0;
    let sumRiskPercent = 0;
    let countRiskPercent = 0;
    let sumInitialRiskPercent = 0;
    let countInitialRiskPercent = 0;

    hedgeTrades.forEach(trade => {
      // Registrar riesgo inicial teórico de cada trade
      if (trade.riskPercentage) {
        const initR = parseFloat(trade.riskPercentage);
        if (!isNaN(initR)) {
          sumInitialRiskPercent += initR;
          countInitialRiskPercent++;
        }
      }

      if (!trade.hedgeTriggered || trade.hedgeStatus === 'NOT_TRIGGERED') {
        notTriggeredCount++;
        // No tocó cobertura: se resolvió directamente (ej. se fue directo a Take Profit)
        const pnl = trade.pnl ? parseFloat(trade.pnl) : 0;
        notTriggeredPnl += pnl;
        totalHedgePnl += pnl;

        // Si fue ganador o breakeven directo, el riesgo perdido fue 0%
        if (trade.pnl !== null && trade.pnl !== undefined && parseFloat(trade.pnl) >= 0) {
          sumRiskPercent += 0;
          countRiskPercent++;
        } else if (trade.riskPercentage) {
          const r = parseFloat(trade.riskPercentage);
          if (!isNaN(r)) {
            sumRiskPercent += r;
            countRiskPercent++;
          }
        }
      } else {
        triggeredCount++;

        if (trade.hedgeStatus === 'MANAGING') {
          managingCount++;
          // En gestión activa: cobertura abierta, se mantiene el riesgo inicial
          if (trade.riskPercentage) {
            const r = parseFloat(trade.riskPercentage);
            if (!isNaN(r)) {
              sumRiskPercent += r;
              countRiskPercent++;
            }
          }

          let loss = 0;
          if (trade.frozenLoss && !isNaN(Number(trade.frozenLoss)) && Number(trade.frozenLoss) > 0) {
            loss = Number(trade.frozenLoss);
          } else if (trade.riskAmount && !isNaN(Number(trade.riskAmount)) && Number(trade.riskAmount) > 0) {
            loss = Number(trade.riskAmount);
          } else if (trade.hedgePnl && !isNaN(Number(trade.hedgePnl)) && Number(trade.hedgePnl) !== 0) {
            loss = Math.abs(Number(trade.hedgePnl));
          } else if (trade.entryPrice && trade.stopLoss && trade.size) {
            const entry = Number(trade.entryPrice);
            const sl = Number(trade.stopLoss);
            const sz = Number(trade.size);
            if (!isNaN(entry) && !isNaN(sl) && !isNaN(sz)) {
              loss = Math.abs(entry - sl) * sz;
            }
          }
          totalManagingFrozenLoss += loss;
        } else {
          // Status diferente al de gestionando (WIN, LOSS, BREAKEVEN)
          const pnl = trade.hedgePnl ? parseFloat(trade.hedgePnl) : (trade.pnl ? parseFloat(trade.pnl) : 0);
          totalHedgePnl += pnl;

          if (trade.hedgeStatus === 'WIN') {
            winCount++;
            totalHedgeWinsPnl += Math.max(0, pnl);
            // Cobertura ganada: 0% de riesgo perdido
            sumRiskPercent += 0;
            countRiskPercent++;
          } else if (trade.hedgeStatus === 'LOSS') {
            lossCount++;
            totalHedgeLossesPnl += Math.abs(Math.min(0, pnl));

            // Cobertura perdida: tomar en cuenta el porcentaje que se terminó perdiendo (pnl cobertura %)
            let lostPct = 0;
            if (trade.hedgePnlPercent && !isNaN(parseFloat(trade.hedgePnlPercent))) {
              lostPct = Math.abs(parseFloat(trade.hedgePnlPercent));
            } else if (trade.hedgePnl && trade.riskAmount && trade.riskPercentage && parseFloat(trade.riskAmount) > 0) {
              lostPct = (Math.abs(parseFloat(trade.hedgePnl)) / parseFloat(trade.riskAmount)) * parseFloat(trade.riskPercentage);
            } else if (trade.riskPercentage) {
              lostPct = parseFloat(trade.riskPercentage);
            }
            sumRiskPercent += lostPct;
            countRiskPercent++;
          } else if (trade.hedgeStatus === 'BREAKEVEN') {
            breakevenCount++;
            // Cobertura a Breakeven: 0% de riesgo perdido
            sumRiskPercent += 0;
            countRiskPercent++;
          }
        }
      }
    });

    // Tasas porcentuales sobre el universo total de operaciones con modo cobertura
    const notTriggeredRate = totalHedgeTrades > 0 ? (notTriggeredCount / totalHedgeTrades) * 100 : 0;
    const triggeredRate = totalHedgeTrades > 0 ? (triggeredCount / totalHedgeTrades) * 100 : 0;
    const winRate = totalHedgeTrades > 0 ? (winCount / totalHedgeTrades) * 100 : 0;
    const lossRate = totalHedgeTrades > 0 ? (lossCount / totalHedgeTrades) * 100 : 0;
    const breakevenRate = totalHedgeTrades > 0 ? (breakevenCount / totalHedgeTrades) * 100 : 0;
    const managingRate = totalHedgeTrades > 0 ? (managingCount / totalHedgeTrades) * 100 : 0;
    
    // Riesgo promedio efectivo tomando en cuenta el % real perdido en coberturas cerradas
    const avgRiskPercent = countRiskPercent > 0 ? sumRiskPercent / countRiskPercent : 0;
    // Riesgo inicial teórico promedio
    const initialAvgRiskPercent = countInitialRiskPercent > 0 ? sumInitialRiskPercent / countInitialRiskPercent : 0;

    return {
      success: true,
      data: {
        totalHedgeTrades,
        notTriggeredCount,
        notTriggeredRate: notTriggeredRate.toFixed(2),
        notTriggeredPnl: notTriggeredPnl.toFixed(2),
        triggeredCount,
        triggeredRate: triggeredRate.toFixed(2),
        winCount,
        lossCount,
        breakevenCount,
        managingCount,
        managingRate: managingRate.toFixed(2),
        winRate: winRate.toFixed(2),
        lossRate: lossRate.toFixed(2),
        breakevenRate: breakevenRate.toFixed(2),
        totalHedgePnl: totalHedgePnl.toFixed(2),
        totalHedgeWinsPnl: totalHedgeWinsPnl.toFixed(2),
        totalHedgeLossesPnl: totalHedgeLossesPnl.toFixed(2),
        totalManagingFrozenLoss: totalManagingFrozenLoss.toFixed(2),
        avgRiskPercent: avgRiskPercent.toFixed(2),
        initialAvgRiskPercent: initialAvgRiskPercent.toFixed(2),
      }
    };
  } catch (error) {
    console.error("Hedge stats error:", error);
    return { success: false, data: null };
  }
}

// --- PROFILE ACTIONS (SIN TABLA USER) ---

// 10. Get User Profile (SOLO PERFIL EXTENDIDO)
export async function getUserProfile(userId: string) {
  try {
    await requireSessionUser(userId);
    // Solo consultamos userProfiles. 
    // El nombre y email los debes sacar de useAuth() en el cliente.
    const [profile] = await db.select().from(userProfiles)
      .where(eq(userProfiles.userId, userId));

    // Devolvemos lo que encontramos (o null si es nuevo)
    // El cliente mezclará esto con los datos de la sesión.
    if (!profile) return { success: false, data: null };

    return { success: true, data: profile };
  } catch (error) {
    console.error("Get profile error:", error);
    return { success: false, data: null };
  }
}

// 11. Update User Profile (SOLO PERFIL EXTENDIDO)
export async function updateUserProfile(formData: FormData) {
  // Nota: Ya no actualizamos el 'name' aquí porque está en la tabla 'user' que no importamos.
  // Si quieres cambiar el nombre, usa authClient.updateUser() en el cliente.
  const bio = formData.get('bio') as string;
  const tradingStyle = formData.get('tradingStyle') as string;
  const location = formData.get('location') as string;

  try {
    const userId = await requireSessionUser();
    // Solo hacemos Upsert en userProfiles
    await db.insert(userProfiles).values({
      userId: userId,
      bio,
      tradingStyle,
      location,
      updatedAt: new Date()
    })
    .onConflictDoUpdate({
      target: userProfiles.userId,
      set: {
        bio,
        tradingStyle,
        location,
        updatedAt: new Date()
      }
    });

    revalidatePath('/profile');
    return { success: true };
  } catch (error) {
    console.error("Update profile error:", error);
    return { success: false, error: "Failed to update profile" };
  }
}

// --- TERMINAL SYNC & TRADE DETAIL ACTIONS ---

export async function setBinanceSyncedAccount(userId: string, accountId: number) {
  try {
    await requireSessionUser(userId);
    if (userId !== process.env.ENGINE_OPERATOR_USER_ID) throw new Error('Operador no autorizado');
    await requireOwnedAccount(userId, accountId);
    await db.update(accounts)
      .set({
        isBinanceSynced: sql`${accounts.id} = ${accountId}`,
        exchange: sql`case when ${accounts.id} = ${accountId} then 'BINANCE_FUTURES' else ${accounts.exchange} end`,
      })
      .where(eq(accounts.userId, userId));
    revalidatePath('/');
    return { success: true };
  } catch (error) {
    console.error('Error linking Binance account:', error);
    return { success: false, error: 'No se pudo vincular la cuenta de Binance' };
  }
}

export async function getTradeEvents(tradeId: number) {
  try {
    const userId = await requireSessionUser();
    const data = await db.select()
      .from(tradeEvents)
      .where(inArray(tradeEvents.tradeId, db.select({ id: trades.id }).from(trades)
        .where(and(eq(trades.id, tradeId), ownedTrades(userId)))))
      .orderBy(asc(tradeEvents.createdAt));
    return { success: true, data };
  } catch (error) {
    console.error('Error fetching trade events:', error);
    return { success: false, data: [] };
  }
}

export async function updateTradeJournalMeta(
  tradeId: number,
  meta: { strategy?: string | null; notes?: string | null; tags?: string | null }
) {
  try {
    const userId = await requireSessionUser();
    const [updated] = await db.update(trades)
      .set({
        strategy: meta.strategy ?? null,
        notes: meta.notes ?? null,
        tags: meta.tags ?? null,
      })
      .where(and(eq(trades.id, tradeId), ownedTrades(userId))).returning({ id: trades.id });
    if (!updated) return { success: false, error: 'Operación no encontrada' };
    revalidatePath('/trades');
    revalidatePath('/dashboard');
    return { success: true };
  } catch (error) {
    console.error('Error updating trade journal metadata:', error);
    return { success: false, error: 'No se pudieron guardar las notas' };
  }
}
