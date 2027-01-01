import asyncio
import time
import display_reads
from collections import defaultdict
from decimal import Decimal
from binance.exceptions import BinanceAPIException
from config import binance_client, logger
from strategy import round_price, round_quantity

position_order_locks = defaultdict(asyncio.Lock)
OPEN_ORDER_STATUSES = {"NEW", "PARTIALLY_FILLED"}
FINAL_ORDER_STATUSES = {"FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"}


class BinanceCache:
    def __init__(self):
        self._symbols_info: dict[str, dict] = {}
        self._last_update = 0

    def refresh(self):
        logger.info("Cargando y parseando filtros de Binance Futures en caché...")
        info = binance_client.futures_exchange_info()
        parsed = {}
        for s in info["symbols"]:
            if s.get("status") != "TRADING" or not s["symbol"].endswith("USDT"):
                continue
            sym = s["symbol"]
            rules = {r["filterType"]: r for r in s["filters"]}
            if not {"LOT_SIZE", "MARKET_LOT_SIZE", "PRICE_FILTER", "MIN_NOTIONAL"} <= rules.keys():
                continue
            parsed[sym] = {
                **{k: Decimal(rules["PRICE_FILTER"][k]) for k in ("tickSize", "minPrice", "maxPrice")},
                **{k: Decimal(rules["LOT_SIZE"][k]) for k in ("stepSize", "minQty", "maxQty")},
                "market": {k: Decimal(rules["MARKET_LOT_SIZE"][k]) for k in ("stepSize", "minQty", "maxQty")},
                "minNotional": Decimal(rules["MIN_NOTIONAL"]["notional"]),
            }
        self._symbols_info = parsed
        self._last_update = time.monotonic()
        logger.info(f"Caché de filtros cargada con {len(parsed)} símbolos USDT.")

    def get_filters(self, symbol: str) -> dict | None:
        if not self._symbols_info or time.monotonic() - self._last_update > 900:
            self.refresh()
        return self._symbols_info.get(symbol)

    def list_symbols(self) -> list[dict]:
        if not self._symbols_info:
            try:
                self.refresh()
            except Exception:
                return []
        return [
            {
                "symbol": sym,
                "tickSize": str(f["tickSize"]),
                "stepSize": str(f["stepSize"]),
                "minQty": str(f["minQty"]),
                "minNotional": str(f["minNotional"]),
            }
            for sym, f in sorted(self._symbols_info.items())
        ]


binance_cache = BinanceCache()


def order_quantity(filters, qty, *, market=False, exact=True):
    rule = filters["market"] if market else filters
    value = Decimal(str(qty))
    if not value.is_finite() or value <= 0:
        raise ValueError("Cantidad inválida.")
    rounded = Decimal(round_quantity(value, rule["stepSize"]))
    if (exact and value != rounded) or not rule["minQty"] <= rounded <= rule["maxQty"] or not rounded:
        raise ValueError("Cantidad fuera de los límites de Binance. Revisa mínimo, máximo y paso.")
    return format(rounded, "f")


async def position_mode():
    result = await asyncio.to_thread(binance_client.futures_get_position_mode)
    if type(result.get("dualSidePosition")) is not bool:
        raise RuntimeError("Modo de posición sin confirmar.")
    return "HEDGE" if result["dualSidePosition"] else "ONE_WAY"


def normalize_symbol(raw: str) -> str:
    s = raw.strip().upper()
    if not s.endswith("USDT"):
        s += "USDT"
    return s


# ─── Operaciones Síncronas Auxiliares ────────────────────────────────────────

def _sync_get_wallet_balance() -> float:
    try:
        acc = binance_client.futures_account()
        for asset in acc.get("assets", []):
            if asset["asset"] == "USDT":
                return float(asset["walletBalance"])
    except Exception as e:
        logger.error(f"Error consultando balance USDT: {e}")
    raise RuntimeError("Saldo USDT sin confirmar.")


def _sync_get_account_summary() -> dict:
    try:
        acc = binance_client.futures_account()
        asset = next(a for a in acc["assets"] if a["asset"] == "USDT")
        margin_balance = float(asset["marginBalance"])
        maint_margin = float(asset["maintMargin"])
        margin_ratio = round(maint_margin / margin_balance * 100, 2) if margin_balance > 0 else None
        return {
            **{k: float(asset[k]) for k in ("walletBalance", "availableBalance", "unrealizedProfit",
                                           "marginBalance", "initialMargin")},
            "availableExact": asset["availableBalance"],
            "walletExact": asset["walletBalance"],
            "marginBalanceExact": asset["marginBalance"],
            "unrealizedExact": asset["unrealizedProfit"],
            "multiAssetsMargin": acc.get("multiAssetsMargin"),
            "maintMargin": maint_margin,
            "marginRatio": margin_ratio,
        }
    except Exception as e:
        logger.error(f"Error consultando resumen de cuenta Binance: {e}")
        raise


def _sync_get_positions(symbol: str):
    pos_long = pos_short = None
    for pos in binance_client.futures_position_information(symbol=symbol):
        amt = float(pos["positionAmt"])
        entry = float(pos["entryPrice"])
        leg = {
            "cantidad": abs(amt), "precio_entrada": entry,
            "mark_price": pos.get("markPrice"), "break_even": pos.get("breakEvenPrice"),
            "position_side": pos["positionSide"], "exact_qty": str(abs(Decimal(pos["positionAmt"]))),
            "update_time": pos.get("updateTime"),
        }
        if amt > 0:
            pos_long = leg
        elif amt < 0:
            pos_short = leg
    return pos_long, pos_short


def _sync_get_all_active_positions() -> list[dict]:
    active = []
    try:
        for pos in binance_client.futures_position_information():
            amt = float(pos["positionAmt"])
            if amt != 0:
                active.append({
                    "symbol": pos["symbol"],
                    "side": "LONG" if amt > 0 else "SHORT",
                    "positionSide": pos["positionSide"],
                    "exact_qty": str(abs(Decimal(pos["positionAmt"]))),
                    "updateTime": pos.get("updateTime"),
                    "amount": abs(amt),
                    "entryPrice": float(pos["entryPrice"]),
                    "markPrice": float(pos["markPrice"]),
                    "liquidationPrice": float(pos["liquidationPrice"]) or None,
                    "unrealizedProfit": float(pos["unRealizedProfit"]),
                    "leverage": int(pos["leverage"]) if pos.get("leverage") else None,
                    "notional": abs(float(pos["notional"])),
                    "notionalExact": str(abs(Decimal(pos["notional"]))),
                })
    except Exception as e:
        logger.error(f"Error obteniendo posiciones activas: {e}")
        raise
    return active


def _sync_create_limit_order(symbol: str, side: str, qty: float, price: float, pos_side: str,
                             client_id: str | None = None, time_in_force: str = "GTC"):
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_qty = order_quantity(filters, qty)
    formatted_price = round_price(price, filters["tickSize"])

    params = {
        "symbol": symbol,
        "side": side,
        "positionSide": pos_side,
        "type": "LIMIT",
        "quantity": formatted_qty,
        "price": formatted_price,
        "timeInForce": time_in_force,
    }
    if client_id:
        params["newClientOrderId"] = client_id
    return binance_client.futures_create_order(**params)


def _sync_create_market_order(symbol: str, side: str, qty: float, pos_side: str, client_id=None):
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_qty = order_quantity(filters, qty, market=True)
    params = {
        "symbol": symbol,
        "side": side,
        "positionSide": pos_side,
        "type": "MARKET",
        "quantity": formatted_qty,
    }
    if client_id:
        params["newClientOrderId"] = client_id
        params["newOrderRespType"] = "RESULT"
    return binance_client.futures_create_order(**params)


def _sync_create_sl_market_order(symbol: str, side: str, pos_side: str, stop_price: float, client_id=None):
    """Coloca una orden condicional STOP_MARKET en Binance con closePosition=True (Algo Order)."""
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_stop = round_price(stop_price, filters["tickSize"])
    params = {
        "symbol": symbol,
        "side": side,
        "positionSide": pos_side,
        "type": "STOP_MARKET",
        "algoType": "CONDITIONAL",
        "triggerPrice": formatted_stop,
        "closePosition": "true",
    }
    if client_id:
        params["clientAlgoId"] = client_id
    return binance_client.futures_create_algo_order(**params)


def _sync_create_stop_market_qty_order(symbol: str, side: str, pos_side: str, stop_price: float, qty: float,
                                       working_type: str = "MARK_PRICE", client_id: str | None = None):
    """Coloca una orden condicional STOP_MARKET que ABRE la posición contraria (cobertura de protección)."""
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_stop = round_price(stop_price, filters["tickSize"])
    formatted_qty = order_quantity(filters, qty, market=True)
    params = {
        "symbol": symbol,
        "side": side,
        "positionSide": pos_side,
        "type": "STOP_MARKET",
        "algoType": "CONDITIONAL",
        "triggerPrice": formatted_stop,
        "quantity": formatted_qty,
        "workingType": working_type,
    }
    if client_id:
        params["clientAlgoId"] = client_id
    return binance_client.futures_create_algo_order(**params)


def _sync_cancel_algo_order(symbol: str, algo_id: int):
    try:
        return binance_client.futures_cancel_algo_order(symbol=symbol, algoId=algo_id)
    except Exception as e:
        logger.warning(f"Aviso cancelando orden algo {algo_id} en {symbol}: {e}")
        return None


def _sync_cancel_order(symbol: str, order_id: int):
    try:
        return binance_client.futures_cancel_order(symbol=symbol, orderId=order_id)
    except Exception as e:
        logger.warning(f"Aviso cancelando orden {order_id} en {symbol}: {e}")
        return None


def _sync_get_all_open_orders(symbol: str | None = None) -> list:
    try:
        params = {"symbol": symbol} if symbol else {}
        return binance_client.futures_get_open_orders(**params)
    except Exception as e:
        logger.warning(f"Error consultando órdenes abiertas: {e}")
        raise


def _sync_get_all_orders(symbol: str, limit: int = 20) -> list:
    return binance_client.futures_get_all_orders(symbol=symbol, limit=limit)


def _sync_get_all_algo_orders(symbol: str, limit: int = 20) -> list:
    return binance_client.futures_get_all_algo_orders(symbol=symbol, limit=limit)


async def reduce_market(symbol, leg, qty, mode, client_id):
    filters = await asyncio.to_thread(binance_cache.get_filters, symbol)
    if not filters or mode not in ("HEDGE", "ONE_WAY") or leg not in ("LONG", "SHORT"):
        raise ValueError("Símbolo, pata o modo no válido para el cierre.")
    params = dict(symbol=symbol, side="SELL" if leg == "LONG" else "BUY", type="MARKET",
                  quantity=order_quantity(filters, qty, market=True), newClientOrderId=client_id,
                  newOrderRespType="RESULT", positionSide=leg if mode == "HEDGE" else "BOTH")
    if mode == "ONE_WAY":
        params["reduceOnly"] = "true"
    return await _trade(binance_client.futures_create_order, **params)


def _sync_set_leverage(symbol: str, leverage: int):
    return binance_client.futures_change_leverage(symbol=symbol, leverage=int(leverage))


INTERVAL_SECONDS = {
    "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "2h": 7200, "4h": 14400, "1d": 86400,
    "1w": 604800, "1M": 2592000,
}


def _parse_kline_row(k) -> dict:
    return {
        "time": int(k[0] // 1000),
        "open": float(k[1]),
        "high": float(k[2]),
        "low": float(k[3]),
        "close": float(k[4]),
        "volume": float(k[5]),
        "quote_volume": float(k[7]) if len(k) > 7 and k[7] is not None else 0.0,
    }


def _sync_get_klines(symbol: str, interval: str = "15m", limit: int = 200, *,
                     start_time: int | None = None, end_time: int | None = None) -> list[dict]:
    params: dict = {"symbol": symbol, "interval": interval, "limit": limit}
    if start_time is not None:
        params["startTime"] = int(start_time)
    if end_time is not None:
        params["endTime"] = int(end_time)
    raw = binance_client.futures_klines(**params)
    return [_parse_kline_row(k) for k in raw]


def _sync_get_session_klines(symbol: str, interval: str = "15m", *, limit: int = 240,
                             session_start_ms: int | None = None, end_time_ms: int | None = None,
                             max_pages: int = 4) -> dict:
    """Obtiene velas visuales + historial completo desde 00:00 UTC paginado respetando límites de Binance."""
    bar_sec = INTERVAL_SECONDS.get(interval, 900)
    now_sec = int((end_time_ms // 1000) if end_time_ms is not None else time.time())
    session_start_sec = int(session_start_ms // 1000) if session_start_ms is not None else (now_sec // 86400) * 86400
    visual = _sync_get_klines(symbol, interval=interval, limit=limit, end_time=end_time_ms)
    by_time: dict[int, dict] = {c["time"]: c for c in visual}
    earliest_visual = min(by_time.keys()) if by_time else None

    truncated = False
    if earliest_visual is None or earliest_visual > session_start_sec:
        cursor_ms = session_start_sec * 1000
        stop_ms = (earliest_visual * 1000 - 1) if earliest_visual is not None else (end_time_ms or int(time.time() * 1000))
        pages = 0
        while cursor_ms <= stop_ms and pages < max_pages:
            batch = _sync_get_klines(symbol, interval=interval, limit=1500, start_time=cursor_ms, end_time=stop_ms)
            pages += 1
            if not batch:
                break
            for candle in batch:
                by_time[candle["time"]] = candle
            last_ts = max(c["time"] for c in batch)
            if len(batch) < 1500 or (last_ts + bar_sec) * 1000 > stop_ms:
                break
            next_cursor = (last_ts + bar_sec) * 1000
            if next_cursor <= cursor_ms:
                truncated = True
                break
            cursor_ms = next_cursor
        else:
            if cursor_ms <= stop_ms:
                truncated = True

    merged = [by_time[t] for t in sorted(by_time.keys())]
    session_candles = [c for c in merged if c["time"] >= session_start_sec]
    has_start = bool(session_candles and session_candles[0]["time"] <= session_start_sec + bar_sec)
    has_gaps = any(
        session_candles[i]["time"] - session_candles[i - 1]["time"] > bar_sec
        for i in range(1, len(session_candles))
    )
    pos_vol = [c for c in session_candles if c["volume"] > 0]
    method = "quote_volume" if pos_vol and all(c.get("quote_volume", 0.0) > 0 for c in pos_vol) else "typical_price"
    return {
        "candles": visual if len(visual) <= len(merged) else merged[-limit:],
        "session_candles": session_candles,
        "session_start": session_start_sec,
        "session_complete": bool(has_start and not has_gaps and not truncated),
        "has_gaps": has_gaps,
        "vwap_method": method,
    }


def _sync_get_income_history(symbol: str, start_time_ms: int, end_time_ms: int) -> dict:
    """Consolida Realized PnL, comisiones y funding fees para un símbolo desde start_time_ms."""
    realized = 0.0
    commission = 0.0
    funding = 0.0
    page = 1
    while True:
        rows = binance_client.futures_income_history(
            symbol=symbol, startTime=start_time_ms, endTime=end_time_ms, limit=1000, page=page,
        )
        for r in rows:
            val = float(r.get("income", 0.0))
            inc_type = r.get("incomeType")
            if inc_type == "REALIZED_PNL":
                realized += val
            elif inc_type == "COMMISSION":
                commission += val
            elif inc_type == "FUNDING_FEE":
                funding += val
        if len(rows) < 1000:
            break
        page += 1
    net = realized + commission + funding
    return {
        "realized_pnl": round(realized, 4),
        "commission": round(commission, 4),
        "funding_fee": round(funding, 4),
        "net_pnl": round(net, 4),
    }


def _sync_get_income_events(start_time_ms: int, end_time_ms: int, *, max_pages: int = 10) -> list[dict]:
    """Consulta paginada por ventana temporal en GET /fapi/v1/income (sin parámetro deprecado page)."""
    if start_time_ms < 0 or end_time_ms < start_time_ms:
        raise ValueError("Ventana temporal de ingresos inválida.")
    events: list[dict] = []
    seen: set[tuple] = set()
    cursor = int(start_time_ms)
    for _ in range(max_pages):
        rows = binance_client.futures_income_history(
            startTime=cursor, endTime=int(end_time_ms), limit=1000,
        )
        if not isinstance(rows, list):
            raise RuntimeError("Historial de movimientos de Binance con formato inesperado.")
        if not rows:
            return events
        times: list[int] = []
        for row in rows:
            if not isinstance(row, dict):
                raise RuntimeError("Registro de movimientos de Binance inválido.")
            inc_type = row.get("incomeType")
            asset = row.get("asset")
            income = row.get("income")
            ts = row.get("time")
            tran_id = row.get("tranId")
            if (not isinstance(inc_type, str) or not inc_type
                    or not isinstance(asset, str) or not asset
                    or income is None or not isinstance(ts, int) or tran_id is None):
                raise RuntimeError("Registro de movimientos de Binance incompleto.")
            key = (str(tran_id), ts, inc_type, asset, str(income))
            if key not in seen:
                seen.add(key)
                events.append({
                    "tranId": str(tran_id),
                    "symbol": str(row.get("symbol") or ""),
                    "incomeType": inc_type,
                    "income": str(income),
                    "asset": asset,
                    "time": ts,
                })
            times.append(ts)
        if len(rows) < 1000:
            return events
        min_ts, max_ts = min(times), max(times)
        if max_ts <= min_ts or max_ts >= end_time_ms:
            raise RuntimeError("Historial de movimientos truncado en la misma ventana temporal.")
        cursor = max_ts + 1
    raise RuntimeError("Historial de movimientos excedió el límite de páginas verificables.")


async def async_get_income_events(start_time_ms: int, end_time_ms: int) -> list[dict]:
    return await asyncio.to_thread(_sync_get_income_events, start_time_ms, end_time_ms)


# ─── Wrappers Asíncronos Seguros ─────────────────────────────────────────────

async def async_get_wallet_balance() -> float:
    return await asyncio.to_thread(_sync_get_wallet_balance)


async def async_get_account_summary() -> dict:
    return await asyncio.to_thread(_sync_get_account_summary)


async def async_get_positions(symbol: str):
    return await asyncio.to_thread(_sync_get_positions, symbol)


async def async_get_all_open_orders(symbol: str | None = None) -> list:
    return await asyncio.to_thread(_sync_get_all_open_orders, symbol)


async def async_get_all_orders(symbol: str, limit: int = 20) -> list:
    return await asyncio.to_thread(_sync_get_all_orders, symbol, limit)


async def async_get_all_algo_orders(symbol: str, limit: int = 20) -> list:
    return await asyncio.to_thread(_sync_get_all_algo_orders, symbol, limit)


async def async_get_all_active_positions() -> list[dict]:
    return await asyncio.to_thread(_sync_get_all_active_positions)


def checked_price(symbol, result):
    age = time.time() * 1000 - int(result["time"])
    price = Decimal(result["price"])
    if result["symbol"] != symbol or not -1500 <= age < 10000 or not price.is_finite() or price <= 0:
        raise ValueError("Cotización caducada o inválida. Verifica el mercado y el reloj.")
    return float(price)


async def ticker(symbol):
    row = await asyncio.to_thread(binance_client.futures_symbol_ticker, symbol=symbol)
    price = checked_price(symbol, row)
    return {"symbol": symbol, "price": price, "priceExact": str(Decimal(row["price"])), "time": int(row["time"])}


def _read_tickers():
    rows = binance_client.futures_symbol_ticker()
    if not isinstance(rows, list):
        raise RuntimeError("Cotizaciones sin confirmar.")
    return int(time.time() * 1000), {
        row["symbol"]: row for row in rows
        if isinstance(row, dict) and isinstance(row.get("symbol"), str)
    }


def _select_quotes(symbols, tickers):
    as_of, by_symbol = tickers
    wanted = list(dict.fromkeys(symbols))
    quotes, missing = [], []
    for symbol in wanted:
        row = by_symbol.get(symbol)
        if row is None:
            missing.append(symbol)
            continue
        try:
            price = checked_price(symbol, row)
            quotes.append({"symbol": symbol, "price": price, "time": int(row["time"])})
        except (KeyError, TypeError, ValueError, ArithmeticError):
            missing.append(symbol)
    return {"quotes": quotes, "missing": missing, "as_of": as_of}


def _sync_get_quotes(symbols: list[str]) -> dict:
    return _select_quotes(symbols, _read_tickers())


async def async_get_quotes(symbols: list[str]) -> dict:
    tickers = await display_reads.quotes.read("USDT", lambda: asyncio.to_thread(_read_tickers))
    # Revalidar la hora de cada transacción incluso en un acierto de caché.
    return _select_quotes(symbols, tickers)


async def async_get_ticker_price(symbol: str) -> float:
    return (await ticker(symbol))["price"]


async def mark_price(symbol):
    row = await asyncio.to_thread(binance_client.futures_mark_price, symbol=symbol)
    return checked_price(symbol, {**row, "price": row["markPrice"]})


async def async_get_exit_quote(symbol: str, direction: str):
    book = await asyncio.to_thread(binance_client.futures_orderbook_ticker, symbol=symbol)
    price = book["bidPrice" if direction == "LONG" else "askPrice"]
    checked_price(symbol, {**book, "price": price})
    return price


async def async_get_taker_rate(symbol: str):
    rates = await asyncio.to_thread(binance_client.futures_commission_rate, symbol=symbol)
    return rates["takerCommissionRate"]


async def async_open_algos(symbol: str | None = None):
    return await asyncio.to_thread(binance_client.futures_get_open_algo_orders, **({"symbol": symbol} if symbol else {}))


async def async_checked_open_orders(symbol: str):
    """Una lectura fallida no equivale a una lista vacía para una descarga."""
    return await asyncio.to_thread(binance_client.futures_get_open_orders, symbol=symbol)


async def async_get_klines(symbol: str, interval: str = "15m", limit: int = 200, *,
                           start_time: int | None = None, end_time: int | None = None) -> list[dict]:
    return await asyncio.to_thread(_sync_get_klines, symbol, interval, limit, start_time=start_time, end_time=end_time)


async def async_get_session_klines(symbol: str, interval: str = "15m", limit: int = 240, *,
                                   session_start_ms: int | None = None, end_time_ms: int | None = None) -> dict:
    return await asyncio.to_thread(
        _sync_get_session_klines, symbol, interval, limit=limit,
        session_start_ms=session_start_ms, end_time_ms=end_time_ms,
    )


async def async_set_leverage(symbol: str, leverage: int):
    return await _trade(_sync_set_leverage, symbol, leverage)


async def async_get_income_history(symbol: str, start_time_ms: int, *, end_time_ms: int) -> dict:
    return await asyncio.to_thread(_sync_get_income_history, symbol, start_time_ms, end_time_ms)


async def async_get_order(symbol: str, order_id: int):
    return await asyncio.to_thread(binance_client.futures_get_order, symbol=symbol, orderId=order_id)


async def async_find_order(symbol: str, order_id: int | None = None, *, client_id: str | None = None):
    try:
        if client_id is None:
            return await async_get_order(symbol, order_id)
        return await asyncio.to_thread(
            binance_client.futures_get_order, symbol=symbol, origClientOrderId=client_id
        )
    except BinanceAPIException as exc:
        if exc.code == -2013:
            return None
        raise


async def async_cancel_tracked_order(symbol: str, order_id: int):
    order = await async_cancel_order(symbol, order_id)
    if not order or order.get("status") not in FINAL_ORDER_STATUSES:
        order = await async_find_order(symbol, order_id)
    if not order or order.get("status") not in FINAL_ORDER_STATUSES:
        raise RuntimeError(f"No se confirmó la cancelación de la orden #{order_id}")
    return order


async def async_get_sl_order(symbol: str, order_id: int):
    return await asyncio.to_thread(binance_client.futures_get_algo_order, symbol=symbol, algoId=order_id)


async def async_find_algo_order(symbol: str, *, client_id: str):
    try:
        return await asyncio.to_thread(
            binance_client.futures_get_algo_order, symbol=symbol, clientAlgoId=client_id
        )
    except BinanceAPIException as exc:
        if exc.code == -2013:
            return None
        raise


async def async_cancel_sl_order(symbol: str, order_id: int):
    return await _trade(binance_client.futures_cancel_algo_order, symbol=symbol, algoId=order_id)


async def async_manual_exit(symbol, direction, mode, order_type, quantity, price, working_type, client_id):
    if mode not in (direction, "BOTH") or direction not in ("LONG", "SHORT"):
        raise ValueError("Modo de cierre inválido.")
    return await _trade(
        binance_client.futures_create_algo_order, symbol=symbol, algoType="CONDITIONAL",
        side="SELL" if direction == "LONG" else "BUY", positionSide=mode,
        type=order_type, quantity=quantity, triggerPrice=price, workingType=working_type,
        clientAlgoId=client_id, **({"reduceOnly": "true"} if mode == "BOTH" else {}),
    )


async def async_amend_limit(symbol, order_id, side, quantity, price):
    """Modificar el precio conservando ID, lado y cantidad de la orden límite."""
    return await _trade(binance_client.futures_modify_order, symbol=symbol, orderId=order_id,
                        side=side, quantity=quantity, price=price)


async def _trade(action, *args, **kwargs):
    import config as cfg
    from database import is_dry_run_mode

    if is_dry_run_mode(cfg.DRY_RUN):
        raise RuntimeError("Las escrituras a Binance están deshabilitadas en simulación.")
    if cfg.EXECUTION_ENV == "TESTNET":
        if not cfg.ALLOW_TESTNET_TRADING or not cfg.BINANCE_TESTNET_CONFIGURED:
            raise RuntimeError("Las escrituras en Binance Testnet requieren ALLOW_TESTNET_TRADING y credenciales Testnet.")
        fapi = str(getattr(binance_client, "FUTURES_URL", ""))
        if "fapi.binance.com" in fapi and "demo-fapi.binance.com" not in fapi:
            raise RuntimeError("Bloqueo de seguridad: cliente en modo TESTNET apunta a producción.")
        return await asyncio.to_thread(action, *args, **kwargs)
    if not cfg.ALLOW_LIVE_TRADING or not cfg.BINANCE_CONFIGURED:
        raise RuntimeError("Las escrituras a Binance están deshabilitadas en simulación.")
    return await asyncio.to_thread(action, *args, **kwargs)


async def async_create_limit_order(symbol: str, side: str, qty: float, price: float, pos_side: str,
                                   *, client_id: str | None = None, time_in_force: str = "GTC"):
    if not client_id:
        return await _managed_send(symbol, "limit", _sync_create_limit_order, side, qty, price, pos_side)
    return await _trade(_sync_create_limit_order, symbol, side, qty, price, pos_side, client_id, time_in_force)


async def async_create_market_order(symbol: str, side: str, qty: float, pos_side: str, *, client_id=None):
    return await _trade(_sync_create_market_order, symbol, side, qty, pos_side, client_id)


async def async_create_sl_market_order(symbol: str, side: str, pos_side: str, stop_price: float, *, client_id=None):
    if not client_id:
        return await _managed_send(symbol, "sl", _sync_create_sl_market_order, side, pos_side, stop_price)
    return await _trade(_sync_create_sl_market_order, symbol, side, pos_side, stop_price, client_id)


async def _managed_send(symbol, kind, action, *args):
    """SL y límites del desmonte: ante un acuse perdido sólo consultar por ID."""
    from uuid import uuid4
    import json
    import database as db
    import risk_manager as risk
    key = risk.hedge_key(symbol, kind)
    hedge = db.get_hedge(symbol)
    if not hedge or hedge["status"] != "ACTIVE":
        raise RuntimeError("Desmonte sin registro activo.")
    pending = json.loads(db.get_setting(key, "null"))
    if pending:
        client = pending["id"]
        if pending.get("generation") != hedge["created_at"] or pending["args"] != list(args):
            raise RuntimeError(f"Orden {client} pendiente de revisión en Binance. No se reenviará.")
        lookup = async_find_algo_order if kind == "sl" else async_find_order
        result = await lookup(symbol, client_id=client)
    else:
        client = uuid4().hex
        db.set_setting(key, json.dumps({"id": client, "args": args, "generation": hedge["created_at"]}))
        result = await _trade(action, symbol, *args, client_id=client)
    id_field, client_field = ("algoId", "clientAlgoId") if kind == "sl" else ("orderId", "clientOrderId")
    if (not result or not result.get(id_field) or result.get(client_field) != client
            or result.get("symbol") != symbol or result.get("side") != args[0]
            or result.get("positionSide") != (args[1] if kind == "sl" else args[3])):
        raise RuntimeError(f"Orden {client} sin confirmar. No se reenviará.")
    # El gestor retira la intención al persistir el ID del exchange en la misma transacción.
    return result


async def async_create_stop_market_qty_order(symbol: str, side: str, pos_side: str, stop_price: float, qty: float,
                                             working_type: str = "MARK_PRICE", *, client_id: str | None = None):
    return await _trade(
        _sync_create_stop_market_qty_order, symbol, side, pos_side, stop_price, qty, working_type, client_id
    )


async def async_cancel_algo_order(symbol: str, algo_id: int):
    return await _trade(_sync_cancel_algo_order, symbol, algo_id)


async def async_cancel_order(symbol: str, order_id: int):
    return await _trade(_sync_cancel_order, symbol, order_id)


async def cancel_checked_algo(symbol, algo_id):
    await async_cancel_algo_order(symbol, algo_id)
    state = await async_get_sl_order(symbol, algo_id)
    if state.get("algoStatus") not in ("CANCELED", "EXPIRED", "REJECTED") or str(state.get("actualOrderId") or "0") != "0":
        raise RuntimeError("Cancelación condicional sin verificar. Consulta la orden y sus ejecuciones.")
