// app/lib/engineClient.ts

export interface WatchdogState {
  status: 'ok' | 'degraded' | 'down' | 'unknown';
  latency_ms: number | null;
  error_type: string | null;
  reason: string | null;
  hint: string | null;
  last_ok_at: string | null;
  down_since: string | null;
  checked_at: string | null;
}

export interface BinanceAccountSummary {
  initialMargin: number;
  walletBalance: number;
  availableBalance: number;
  unrealizedProfit: number;
  marginBalance: number;
  maintMargin?: number | null;
  marginRatio: number | null;
}

export interface BinancePositionLeg {
  symbol: string;
  side: 'LONG' | 'SHORT';
  positionSide: string;
  amount: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  unrealizedProfit: number;
  leverage: number | null;
  notional: number;
}

export interface ExitOptions {
  trailing: boolean;
  unload: boolean;
}

export interface ExitStrategy extends ExitOptions {
  phase: string;
  initial_entry: number;
  initial_trigger: number;
  best: number;
  rebought?: boolean;
  target?: number | null;
  target_qty?: number | null;
  break_even?: number | null;
  remaining?: number | null;
  reason?: string | null;
  pending?: { kind: 'grid' | 'unload'; client_id: string } | null;
}

export interface ActiveProtection {
  confirmed: boolean;
  exit_strategy?: ExitStrategy | null;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  risk_pct: number;
  risk_usd: number;
  dist_pct: number;
  num_recompras: number;
  entry_price: number;
  entry_qty: number;
  total_qty: number;
  avg_price: number;
  trigger_price: number;
  entry_order_ids: number[];
  recompra_order_ids: number[];
  protection_order_id: number | null;
  working_type: string | null;
  rearm_pending: number;
  clean_tp_enabled: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ActiveHedge {
  sl_confirmed: boolean;
  symbol: string;
  lado: 'short' | 'long';
  direction: 'down' | 'up';
  new_dist: number;
  sl_price: number | null;
  tp_side: string;
  tp_pos_side: string;
  order_ids: number[];
  tp_order_id: number | null;
  sl_order_id: number | null;
  filled_count?: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ActiveTpMonitor {
  confirmed: boolean;
  symbol: string;
  side: 'LONG' | 'SHORT';
  take_profit: number;
  order_id: number | null;
  entry_price: number | null;
  mode: 'clean' | 'manual';
  status: string;
}

export type OperationalPhase =
  | 'REVIEW'
  | 'PENDING_ENTRY'
  | 'UNPROTECTED'
  | 'PROTECTED'
  | 'HEDGED'
  | 'DISMANTLING';

export interface PositionGroup {
  manual_exits?: ManualOrder[];
  symbol: string;
  long: BinancePositionLeg | null;
  short: BinancePositionLeg | null;
  unrealizedProfit: number;
  markPrice: number | null;
  leverage: number | null;
  phase: OperationalPhase;
  protection: ActiveProtection | null;
  hedge: ActiveHedge | null;
  tp: ActiveTpMonitor | null;
  openOrdersCount: number;
  simulated?: boolean;
}

export type OrderRole =
  | 'entry' | 'rebuy' | 'coverage' | 'grid' | 'hedge_tp' | 'hedge_sl'
  | 'tp' | 'manual_tp' | 'manual_sl' | 'external' | 'unknown';

export interface ManualOrder {
  id: string;
  direction: 'LONG' | 'SHORT';
  role: 'tp' | 'sl';
  price: string;
  quantity: string;
  working_type: 'MARK_PRICE' | 'CONTRACT_PRICE';
}

export function manualStopStatus(pos: PositionGroup) {
  const leg = pos.long ?? pos.short;
  if (pos.phase !== 'UNPROTECTED' || !leg || (pos.long && pos.short)) return null;
  const stops = pos.manual_exits?.filter(order=>order.role==='sl') ?? [];
  if (!stops.length) return null;
  if (stops.length!==1 || stops[0].direction!==leg.side) return 'review';
  const size = Number(stops[0].quantity);
  if (size===Math.abs(leg.amount) && size>0) return 'full';
  return size>0 && size<Math.abs(leg.amount) ? 'partial' : 'review';
}

export interface ManualLevel {
  unit: 'price' | 'pct' | 'usdt' | 'be' | 'fees' | 'cancel';
  value?: string;
  order_id?: string;
}

export interface ManualRequest {
  symbol: string;
  direction: ManualOrder['direction'];
  dry_run: boolean;
  percent: 25 | 50 | 75 | 100;
  working_type: ManualOrder['working_type'];
  tp?: ManualLevel;
  sl?: ManualLevel;
}

export interface ManualPlan {
  plan_id: string;
  expires_at: number;
  symbol: string;
  direction: ManualOrder['direction'];
  dry_run: boolean;
  entry: string;
  size: string;
  changes: (Pick<ManualOrder, 'quantity' | 'role' | 'price' | 'working_type'> & {
    id: string | null; action: 'create' | 'replace' | 'cancel'; pnl: string | null;
  })[];
}

export interface SymbolOrder {
  kind: 'order' | 'algo';
  id: number;
  client_id: string | null;
  symbol: string;
  side: string | null;
  position_side: string | null;
  type: string | null;
  status: string | null;
  price: string | null;
  trigger_price: string | null;
  quantity: string | null;
  executed_qty: string | null;
  average_price: string | null;
  reduce_only: boolean | null;
  close_position: boolean | null;
  created_at: number | null;
  updated_at: number | null;
  owner: 'own' | 'external';
  role: OrderRole;
  role_label: string;
}

export interface ExitMove {
  symbol: string;
  order_id: number;
  role: 'tp' | 'sl' | 'hedge_tp' | 'hedge_sl';
  direction: 'LONG' | 'SHORT';
  previous: string;
  price: string;
  dry_run: boolean;
}

export interface ExitPreview extends ExitMove {
  plan_id: string;
  expires_at: number;
  entry: string;
  quantity: string;
  pnl: string;
}

export interface EntryOperationSummary {
  client_id: string | null;
  status: string | null;
  updated_at: string | null;
  order_id: number | null;
  order_status: string | null;
  executed_qty: string | null;
  quantity: string | null;
}

export interface SymbolOrdersResponse {
  context?: string;
  symbol: string;
  dry_run: boolean;
  as_of: number;
  open_orders: SymbolOrder[];
  open_algos: SymbolOrder[];
  history: SymbolOrder[];
  entries: EntryOperationSummary[];
}

export interface MarketQuote {
  symbol: string;
  price: number;
  time: number;
}

export interface MarketQuotesResponse {
  quotes: MarketQuote[];
  missing: string[];
  as_of: number;
}

export interface SymbolInfo {
  symbol: string;
  tickSize: string;
  stepSize: string;
  minQty: string;
  minNotional: string;
}

export interface EngineNotification {
  id: string;
  category: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  symbol: string | null;
  title: string;
  message: string;
  payload: Record<string, unknown>;
  is_read: boolean;
  created_at: string;
}

export interface EngineConfig {
  risk_pct: number;
  dist_pct: number;
  num_recompras: number;
  working_type: 'MARK_PRICE' | 'CONTRACT_PRICE';
}

export interface RadarConfig {
  enabled: boolean;
  variacion_30m: number;
  variacion_30m_lowvol: number;
  variacion_fast_2m: number;
  min_quote_vol: number;
  top_simbolos: number;
  sleep_ciclo: number;
}

export interface MarketAlertItem {
  id: string;
  symbol: string;
  alert_type: string;
  var_30m: number | null;
  var_2m: number | null;
  quote_volume: number;
  price: number;
  vet_bucket: string;
  created_at: string;
}

export interface VetStats {
  timezone: string;
  current_bucket: string;
  total: number;
  buckets: { slot: string; count: number }[];
}

export interface EngineLogEntry {
  timestamp: string;
  level: string;
  logger: string;
  message: string;
}

export type Side = 'LONG' | 'SHORT';
export type SafetyTarget = {
  scope: 'LEG' | 'SYMBOL' | 'ACCOUNT' | 'CANCEL';
  symbol?: string;
  leg?: Side;
  percent?: number;
  quantity?: string;
};
export type RiskLimits = Record<
  'trade' | 'aggregate' | 'exposure' | 'positions' | 'leverage' | 'daily_loss' | 'equity_loss' | 'daily_trades' | 'balance_reserve',
  string | number | null
>;

export interface EquityLossStatus {
  status: 'disabled' | 'incomplete' | 'verified';
  baseline_equity: string | null;
  current_equity: string | null;
  loss: string | null;
  net_external_flow?: string | null;
  adjusted_baseline?: string | null;
  started_at: string | null;
  as_of?: number | null;
  reason: string | null;
}

export interface SessionStatus {
  status: 'active' | 'unverified' | 'uninitialized' | 'corrupt';
  error: string | null;
  id: string | null;
  date: string | null;
  started_at: string | null;
  baseline_wallet: string | null;
  current_wallet: string | null;
  pnl: string | null;
  loss: string | null;
  entries: number | null;
  blocked: string[];
}

export interface SimulationOrder {
  id: number;
  symbol: string;
  kind: 'order' | 'algo';
  role: string;
  role_label: string;
  side: string | null;
  position_side: string | null;
  type: string | null;
  status: string | null;
  price: string | null;
  trigger_price: string | null;
  quantity: string | null;
  executed_qty: string | null;
  average_price: string | null;
  reduce_only: boolean;
  close_position: boolean;
  created_at: number | null;
  updated_at: number | null;
}

export interface SimulationTrade {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  qty: string;
  entry_price: string;
  exit_price: string;
  gross_pnl: string;
  fees: string;
  net_pnl: string;
  reason: string;
  opened_at: string;
  closed_at: string;
}

export interface SimulationConfig {
  preset?: 'default' | 'strategy' | 'custom';
  pending_limit: boolean;
  hedge_mode: boolean;
  slippage_bps: string;
  partial_fill_pct: number;
  preserve_residual_coverage: boolean;
  funding_rate_bps?: string;
  latency_ms?: number;
}

export interface SimulationSnapshot {
  stale_symbols?: string[];
  awaiting_quotes?: string[];
  oldest_price_at?: number | null;
  error?: string | null;
  initial_balance?: string;
  balance?: string;
  equity?: string;
  available?: string;
  fee_rate?: string;
  config?: SimulationConfig;
  open_orders?: SimulationOrder[];
  history?: SimulationOrder[];
  trades?: SimulationTrade[];
}

export interface SimulationCloseRow {
  symbol: string;
  leg: Side;
  before: string;
  close: string;
  after: string;
  mark_price: string;
  average_price: string;
  estimated_pnl: string;
  estimated_fee: string;
  entry_fee?: string;
}

export interface SimulationClosePlan {
  plan_id: string;
  expires_at: number;
  mode: 'SIM';
  rows: SimulationCloseRow[];
  total_estimated_pnl: string;
}

export interface SimulationCloseResult {
  status: string;
  updated_at: string;
  message: string;
  rows: { symbol: string; leg: Side; close: string; after: string; realized_pnl: string; message: string }[];
}

export interface JournalEntry {
  id: string;
  account: string;
  category: string;
  severity: string;
  symbol: string | null;
  title: string;
  detail: string;
  payload: Record<string, unknown>;
  created_at: string;
}
export interface ResidualCoverageDetails {
  direction: Side | null;
  registered_qty: string | null;
  registered_trigger: string | null;
  registered_algo_id: number | null;
  working_type: 'MARK_PRICE' | 'CONTRACT_PRICE' | null;
  observed_algo: {
    algo_id: number | null;
    quantity: string | null;
    trigger_price: string | null;
    working_type: string | null;
    side: string | null;
    position_side: string | null;
    status: string | null;
  } | null;
  observed_algos_count: number;
  open_rebuys: string[];
  open_tp: string | null;
  has_hedge: boolean;
  remaining_qty: string | null;
  required_qty: string | null;
  excess_qty: string | null;
  excess_source: 'observed' | 'registered' | null;
  blockers: string[];
  checked_at: string | null;
}

export interface SafetyPlan {
  plan_id: string;
  expires_at: number;
  mode: 'HEDGE' | 'ONE_WAY';
  target: SafetyTarget;
  phrase: string;
  costs: Record<string, {fee: string; slippage: string; time: number} | null>;
  untouched: string[];
  pending_symbols?: string[];
  rows: {
    symbol: string;
    before: Record<string, { qty: string }>;
    close: Record<string, string>;
    after: Record<string, string>;
    cancel: number[];
    cleanup: string[];
    covered: number | null;
    trigger: number | null;
    tp: number | null;
    hedge: boolean;
    external: string[];
    remaining?: Record<string, string>;
    sent?: Record<string, { id: string; filled?: string; status?: string }>;
    orders_left?: string[];
    message?: string;
    required_qty?: string;
    residual?: ResidualCoverageDetails | null;
  }[];
}
export type SafetyAction = Pick<SafetyPlan, 'rows'> & {
  id: string;
  outstanding?: string[];
  pending_symbols?: string[];
  status: 'EXECUTING' | 'REVIEW' | 'PARTIAL' | 'VERIFIED' | 'SKIPPED' | 'RECONCILED';
  updated_at: string;
};
export interface EngineSnapshot {
  display_reads?: Record<'quotes' | 'orders', {
    loads: number; hits: number; joined: number; failures: number; pending: number;
  }>;
  profiles?: EntryProfiles | null;
  as_of: number | null;
  sent_at: number;
  fresh: boolean;
  safety: {
    account: string;
    context: string;
    limits: RiskLimits;
    equity_loss?: EquityLossStatus;
    exposure: { gross: string | null; net: string | null; open: string | null } | null;
    entries: boolean;
    automation: boolean;
    actions: SafetyAction[];
  };
  dry_run: boolean;
  execution_env?: 'SIMULATION' | 'TESTNET' | 'PRODUCTION';
  execution_env_info?: {
    env: 'SIMULATION' | 'TESTNET' | 'PRODUCTION';
    configured_env: 'SIMULATION' | 'TESTNET' | 'PRODUCTION';
    testnet: boolean;
    fapi_url: string;
    trading_enabled: boolean;
    db_isolated: boolean;
  };
  watchdog: WatchdogState;
  account: BinanceAccountSummary | null;
  vigilante_enabled: boolean;
  config: EngineConfig;
  radar_config: RadarConfig;
  journal_link: { user_id: string | null; account_id: number | null };
  positions: PositionGroup[];
  active_counts: {
    positions: number | null;
    protections: number | null;
    hedges: number | null;
    tp_monitors: number | null;
  };
  notifications: EngineNotification[];
  pending_entries: { client_id: string; symbol: string; status: string }[];
  working_entries: { client_id: string; symbol: string; status: string; executed: string; quantity: string }[];
  session?: SessionStatus | null;
  simulation?: SimulationSnapshot | null;
  journal?: JournalEntry[];
}

export interface PriceLevelItem {
  tag: string;
  price: number;
  qty: number;
  notional: number;
}

export type RiskUnit = 'PERCENT' | 'USDT';

export interface EntryPreferences extends ExitOptions {
  order_type: 'MARKET' | 'LIMIT';
  sizing_mode: 'by_trigger' | 'by_size' | 'by_notional';
  risk_unit?: RiskUnit;
  risk_value?: number | null;
  risk_pct?: number | null;
  dist_pct: number;
  num_recompras: number;
  leverage: number;
  working_type: 'MARK_PRICE' | 'CONTRACT_PRICE';
}

export function normalizeProfileRisk(prefs: Pick<EntryPreferences, 'risk_unit' | 'risk_value' | 'risk_pct'>): {
  risk_unit: RiskUnit;
  risk_value: number;
} {
  if (prefs.risk_unit === 'USDT' && typeof prefs.risk_value === 'number' && Number.isFinite(prefs.risk_value) && prefs.risk_value > 0) {
    return { risk_unit: 'USDT', risk_value: prefs.risk_value };
  }
  const pct = typeof prefs.risk_value === 'number' && Number.isFinite(prefs.risk_value) && prefs.risk_value > 0
    ? prefs.risk_value
    : typeof prefs.risk_pct === 'number' && Number.isFinite(prefs.risk_pct) && prefs.risk_pct > 0
      ? prefs.risk_pct
      : 1;
  return { risk_unit: 'PERCENT', risk_value: pct };
}

export type EntryProfile = EntryPreferences & { id: string; name: string };
export type EntryProfiles = { revision: number; items: EntryProfile[]; default_id?: string | null };
export type EntryInputs = EntryPreferences & {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  auto_protect: boolean;
  entry_price: number | null;
  trigger_price?: number;
  margin_usdt?: number;
  notional_usdt?: number;
  risk_usdt?: number | null;
  market_tolerance_bps?: number | null;
};
export interface EntryPlanPreview extends EntryEstimate {
  plan_id: string;
  expires_at: number;
}
export interface EntryEstimate extends ExitOptions {
  risk_unit?: RiskUnit;
  risk_usdt?: number | null;
  market_tolerance_bps?: number | null;
  summary: {
    gross: string;
    initial_margin: string;
    margin: string;
    target: string;
    risk: string | null;
    over_target: boolean;
    rounding_diff?: string | null;
    risk_unit?: RiskUnit;
  } | null;
  symbol: string;
  order_type: 'MARKET' | 'LIMIT';
  mode: 'by_trigger' | 'by_size' | 'by_notional';
  max_initial_notional_by_risk?: number | null;
  direction: 'LONG' | 'SHORT';
  balance: number;
  risk_pct: number;
  dist_pct: number;
  num_recompras: number;
  auto_protect: boolean;
  working_type: string;
  entry_price: number;
  entry_qty: number;
  levels: PriceLevelItem[];
  total_qty: number;
  avg_price: number;
  trigger_price: number;
  risk_usd_target: number;
  risk_usd_effective: number;
  entry_notional: number;
  entry_margin: number;
  total_notional: number;
  total_margin: number;
  leverage: number;
  clean_tp: { price: number; pct: number; risk_distance: number } | null;
  valid: boolean;
  errors: string[];
}

export interface ProtectionPlanPreview extends ExitOptions {
  plan_id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  balance: number;
  risk_pct: number;
  risk_usd: number;
  dist_pct: number;
  num_recompras: number;
  working_type: string;
  levels: PriceLevelItem[];
  total_qty: number;
  avg_price: number;
  trigger_price: number;
  clean_tp: { price: number; pct: number; risk_distance: number } | null;
  valid: boolean;
  errors: string[];
}

export interface HedgePlanPreview {
  plan_id: string;
  symbol: string;
  lado: 'short' | 'long';
  direction: 'down' | 'up';
  pct: number;
  hedge_dist: number;
  mult_distancia: number;
  new_dist: number;
  precio_inicio: number;
  perdida_max_usd: number;
  wallet_balance: number;
  orders: { level: number; cantidad: number; precio: number; notional: number; valid: boolean }[];
  total_cerrar: number;
  total_cerrar_pct: number;
  sl_price: number | null;
  valid: boolean;
  errors: string[];
}

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume?: number;
}

export interface KlinesResponse {
  symbol: string;
  interval: string;
  tick_size?: string | null;
  candles: CandleBar[];
  session_candles?: CandleBar[];
  session_start?: number;
  session_complete?: boolean;
  has_gaps?: boolean;
  vwap_method?: 'quote_volume' | 'typical_price';
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/engine/${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(Array.isArray(data.detail) ? 'Parámetros inválidos. Revisa cantidades y límites.' :
      data.detail || data.error || `Error ${res.status}. Verifica el resultado antes de repetir.`);
  }
  return data as T;
}

function write(context: string | undefined, body?: unknown, method = 'POST'): RequestInit {
  if (!context) throw new Error('Sin sesión del motor. Actualiza antes de continuar.');
  return { method, headers: { 'X-Execution-Context': context }, body: JSON.stringify(body) };
}

export const engineApi = {
  getState: () => request<EngineSnapshot>('api/state'),
  getSymbols: () => request<{ symbols: SymbolInfo[] }>('api/symbols'),
  getTicker: (symbol: string) => request<{ symbol: string; price: number; time: number }>(`api/ticker/${encodeURIComponent(symbol)}`),
  getKlines: (
    symbol: string,
    interval = '15m',
    limit = 200,
    options?: { sessionUtc?: boolean; startTime?: number; endTime?: number },
  ) => {
    const params = new URLSearchParams({ interval, limit: String(limit) });
    if (options?.sessionUtc) params.set('session_utc', 'true');
    if (options?.startTime != null) params.set('start_time', String(options.startTime));
    if (options?.endTime != null) params.set('end_time', String(options.endTime));
    return request<KlinesResponse>(`api/klines/${encodeURIComponent(symbol)}?${params.toString()}`);
  },
  getQuotes: (symbols: string[], signal?: AbortSignal) =>
    request<MarketQuotesResponse>(`api/market/quotes?symbols=${encodeURIComponent(symbols.join(','))}`, { signal }),
  getSymbolOrders: (symbol: string, signal?: AbortSignal) =>
    request<SymbolOrdersResponse>(`api/orders/${encodeURIComponent(symbol)}`, { signal }),
  previewManual: (payload: ManualRequest, ctx: string) =>
    request<ManualPlan>('api/exits/manual/preview', write(ctx, payload)),
  executeManual: (payload: ManualRequest & {plan_id: string}, ctx: string) =>
    request<{ok: boolean; symbol: string; dry_run: boolean}>('api/exits/manual/execute', write(ctx, payload)),
  previewExit: (payload: ExitMove, ctx: string) =>
    request<ExitPreview>('api/exits/preview', write(ctx, payload)),
  executeExit: (payload: ExitMove & {plan_id: string}, ctx: string) =>
    request<{ok: boolean; symbol: string; order_id: number; price: string; dry_run: boolean}>(
      'api/exits/execute', write(ctx, payload)),

  saveProfiles: (profiles: EntryProfiles, ctx: string) =>
    request<EntryProfiles>('api/entry/profiles', write(ctx, profiles, 'PUT')),
  estimateEntry: (payload: EntryInputs, ctx: string, signal: AbortSignal) =>
    request<EntryEstimate>('api/entry/estimate', { ...write(ctx, payload), signal }),
  previewEntry: (payload: EntryInputs, ctx?: string) =>
    request<EntryPlanPreview>('api/entry/preview', write(ctx, payload)),
  executeEntry: (payload: Record<string, unknown>, ctx?: string) =>
    request<Record<string, unknown>>('api/entry/execute', write(ctx, payload)),
  resolveEntry: (id: string, ctx?: string) =>
    request<{ status: string }>(`api/entry/${encodeURIComponent(id)}/resolve`, write(ctx)),

  previewProtection: (payload: Record<string, unknown>, ctx?: string) =>
    request<ProtectionPlanPreview>('api/protection/preview', write(ctx, payload)),
  placeProtection: (payload: Record<string, unknown>, ctx?: string) =>
    request<Record<string, unknown>>('api/protection/place', write(ctx, payload)),
  cancelProtection: (symbol: string, ctx?: string) =>
    request<Record<string, unknown>>(`api/protection/${encodeURIComponent(symbol)}`, write(ctx, undefined, 'DELETE')),

  previewHedge: (payload: Record<string, unknown>, ctx?: string) =>
    request<HedgePlanPreview>('api/hedge/preview', write(ctx, payload)),
  startHedge: (payload: Record<string, unknown>, ctx?: string) =>
    request<Record<string, unknown>>('api/hedge/start', write(ctx, payload)),
  abortHedge: (symbol: string, ctx?: string) =>
    request<{ failures: string[] }>(`api/hedge/${encodeURIComponent(symbol)}`, write(ctx, undefined, 'DELETE')),
  safetyPreview: (target: SafetyTarget, ctx: string) =>
    request<SafetyPlan>('api/safety/preview', write(ctx, target)),
  safetyExecute: (plan_id: string, confirmation: string, ctx: string) =>
    request<SafetyAction>('api/safety/execute', write(ctx, { plan_id, confirmation })),
  recheck: (id: string, ctx: string) => request<SafetyAction>(`api/safety/recheck/${id}`, write(ctx)),
  pause: (control: 'entries' | 'automation', enabled: boolean, ctx: string) =>
    request('api/safety/pause', write(ctx, { control, enabled })),
  limits: (limits: RiskLimits, ctx: string) => request('api/safety/limits', write(ctx, limits, 'PUT')),
  startEquityBaseline: (confirmation: string, ctx: string) =>
    request<EquityLossStatus>('api/safety/equity-baseline', write(ctx, { confirmation })),
  resetSession: (confirmation: string, ctx: string) =>
    request<{ ok: boolean; session: SessionStatus }>('api/session/reset', write(ctx, { confirmation })),
  previewSimClose: (target: SafetyTarget, ctx: string) =>
    request<SimulationClosePlan>('api/simulation/close/preview', write(ctx, target)),
  executeSimClose: (plan_id: string, ctx: string) =>
    request<SimulationCloseResult>('api/simulation/close/execute', write(ctx, { plan_id })),
  resetSimulation: (confirmation: string, ctx: string) =>
    request<{ ok: boolean; simulation: SimulationSnapshot; session: SessionStatus }>(
      'api/simulation/reset', write(ctx, { confirmation })),

  startTp: (symbol: string, take_profit_pct: number, ctx?: string) =>
    request<Record<string, unknown>>('api/tp/start', write(ctx, { symbol, take_profit_pct })),
  updateSimConfig: (
    params: Partial<{
      preset: 'default' | 'strategy';
      fee_rate: number;
      slippage_bps: number;
      partial_fill_pct: number;
      pending_limit: boolean;
      hedge_mode: boolean;
      preserve_residual_coverage: boolean;
      funding_rate_bps: number;
      latency_ms: number;
    }>,
    ctx: string,
  ) => request<{ ok: boolean; simulation: SimulationSnapshot }>('api/simulation/config', write(ctx, params, 'PUT')),
  cancelSimOrder: (orderId: number, ctx: string) =>
    request<{ ok: boolean; order_id: number; message: string }>(`api/simulation/orders/${orderId}/cancel`, write(ctx, {})),
  syncSimResidual: (symbol: string, ctx: string) =>
    request<{ ok: boolean; symbol: string; message: string }>(`api/simulation/residual/${encodeURIComponent(symbol)}/sync`, write(ctx, {})),
  cancelTp: (symbol: string, ctx?: string) =>
    request<Record<string, unknown>>(`api/tp/${encodeURIComponent(symbol)}`, write(ctx, undefined, 'DELETE')),

  getRadar: () => request<{ config: RadarConfig; stats: VetStats; alerts: MarketAlertItem[] }>('api/radar'),
  updateRadarConfig: (payload: Partial<RadarConfig>) =>
    request<{ config: RadarConfig }>('api/radar/config', { method: 'PUT', body: JSON.stringify(payload) }),

  updateConfig: (payload: Partial<EngineConfig>, ctx?: string) =>
    request<{ config: EngineConfig }>('api/config', write(ctx, payload, 'PUT')),
  toggleVigilante: (enabled: boolean, ctx?: string) =>
    request<{ vigilante_enabled: boolean }>('api/vigilante', write(ctx, { enabled })),
  setDryRun: (dry_run: boolean, ctx?: string) =>
    request<{ dry_run: boolean }>('api/mode/dry-run', write(ctx, { dry_run })),
  updateJournalLink: (account_id: number) =>
    request<{ journal_link: { user_id: string | null; account_id: number | null } }>('api/journal-link', {
      method: 'PUT',
      body: JSON.stringify({ account_id }),
    }),
  markNotificationsRead: (ids?: string[]) =>
    request<{ ok: boolean }>('api/notifications/read', { method: 'POST', body: JSON.stringify({ ids: ids ?? null }) }),
  getLogs: () => request<{ logs: EngineLogEntry[] }>('api/logs'),
  safeShutdown: (force = false, ctx?: string) =>
    request<{ status: string; can_force?: boolean; errors: string[]; warnings: string[] }>('api/system/shutdown', write(ctx, { force })),
};
