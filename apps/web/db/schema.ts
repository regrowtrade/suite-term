// db/schema.ts
import { pgTable, serial, text, numeric, timestamp, varchar, integer, boolean, index } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// -----------------------------------------------------------------------------
// 1. BUSINESS TABLES (Retrocompatibles con trading-journal + campos Terminal)
// -----------------------------------------------------------------------------

export const accounts = pgTable('accounts', {
  id: serial('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: varchar('name', { length: 50 }).notNull(),
  initialBalance: numeric('initial_balance').notNull().default('0'),
  targetBalance: numeric('target_balance', { precision: 14, scale: 2 }),
  capitalVersion: integer('capital_version').notNull().default(0),
  isBinanceSynced: boolean('is_binance_synced').default(false),
  exchange: varchar('exchange', { length: 24 }).default('MANUAL'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const capitalMovements = pgTable('capital_movements', {
  id: serial('id').primaryKey(),
  accountId: integer('account_id').references(() => accounts.id, { onDelete: 'cascade' }).notNull(),
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  note: varchar('note', { length: 240 }).notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
}, (t) => [
  index('capital_movements_account_date_idx').on(t.accountId, t.occurredAt, t.id),
]);

export const trades = pgTable('trades', {
  id: serial('id').primaryKey(),
  userId: text('user_id').notNull(),
  accountId: integer('account_id').references(() => accounts.id, { onDelete: 'cascade' }).notNull(),

  symbol: varchar('symbol', { length: 20 }).notNull(),
  type: varchar('type', { length: 5 }).notNull(),
  status: varchar('status', { length: 10 }).default('OPEN'),
  strategy: varchar('strategy', { length: 50 }),

  entryPrice: numeric('entry_price').notNull(),
  exitPrice: numeric('exit_price'),
  size: numeric('size').notNull(),
  pnl: numeric('pnl'),

  stopLoss: numeric('stop_loss'),
  takeProfit: numeric('take_profit'),

  entryDate: timestamp('entry_date').defaultNow().notNull(),
  exitDate: timestamp('exit_date'),

  // HEDGE MODE & RISK MANAGEMENT FIELDS
  isHedge: boolean('is_hedge').default(false),
  riskPercentage: numeric('risk_percentage'),
  riskAmount: numeric('risk_amount'),
  hedgeTriggered: boolean('hedge_triggered').default(false),
  hedgeStatus: varchar('hedge_status', { length: 20 }), // 'NOT_TRIGGERED' | 'WIN' | 'LOSS' | 'BREAKEVEN' | 'MANAGING'
  hedgePnl: numeric('hedge_pnl'),
  hedgePnlPercent: numeric('hedge_pnl_percent'),
  frozenLoss: numeric('frozen_loss'),

  // AUTO-SYNC ENGINE FIELDS
  source: varchar('source', { length: 20 }).default('MANUAL'), // 'MANUAL' | 'BINANCE_BOT'
  externalCycleId: varchar('external_cycle_id', { length: 64 }).unique(),
  rebuyCount: integer('rebuy_count').default(0),
  commission: numeric('commission'),
  fundingFee: numeric('funding_fee'),
  notes: text('notes'),
  tags: text('tags'),
}, (t) => [
  index('trades_user_account_effective_date_idx')
    .on(t.userId, t.accountId, sql`coalesce(${t.exitDate}, ${t.entryDate})`),
]);

export const tradeEvents = pgTable('trade_events', {
  id: serial('id').primaryKey(),
  tradeId: integer('trade_id').references(() => trades.id, { onDelete: 'cascade' }).notNull(),
  eventType: varchar('event_type', { length: 32 }).notNull(),
  price: numeric('price'),
  qty: numeric('qty'),
  details: text('details'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const marketAlerts = pgTable('market_alerts', {
  id: serial('id').primaryKey(),
  symbol: varchar('symbol', { length: 20 }).notNull(),
  alertType: varchar('alert_type', { length: 24 }).notNull(),
  var30m: numeric('var_30m'),
  var2m: numeric('var_2m'),
  quoteVolume: numeric('quote_volume').notNull(),
  price: numeric('price').notNull(),
  vetBucket: varchar('vet_bucket', { length: 32 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const engineSyncReceipts = pgTable('engine_sync_receipts', {
  eventId: text('event_id').primaryKey(),
});

// -----------------------------------------------------------------------------
// 2. USER PROFILES
// -----------------------------------------------------------------------------

export const userProfiles = pgTable('user_profiles', {
  userId: text('user_id').primaryKey(),
  bio: text('bio'),
  tradingStyle: varchar('trading_style', { length: 50 }).default('Day Trader'),
  location: varchar('location', { length: 100 }),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// -----------------------------------------------------------------------------
// 3. RELATIONS
// -----------------------------------------------------------------------------

export const accountsRelations = relations(accounts, ({ many }) => ({
  trades: many(trades),
  movements: many(capitalMovements),
}));

export const capitalRelations = relations(capitalMovements, ({ one }) => ({
  account: one(accounts, { fields: [capitalMovements.accountId], references: [accounts.id] }),
}));

export const tradesRelations = relations(trades, ({ one, many }) => ({
  account: one(accounts, {
    fields: [trades.accountId],
    references: [accounts.id],
  }),
  events: many(tradeEvents),
}));

export const tradeEventsRelations = relations(tradeEvents, ({ one }) => ({
  trade: one(trades, {
    fields: [tradeEvents.tradeId],
    references: [trades.id],
  }),
}));
