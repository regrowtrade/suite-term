import asyncio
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
            tick_size = Decimal("0.01")
            step_size = Decimal("0.001")
            min_qty = Decimal("0.001")
            min_notional = Decimal("5.0")

            for f in s.get("filters", []):
                if f["filterType"] == "PRICE_FILTER":
                    tick_size = Decimal(str(f["tickSize"]))
                elif f["filterType"] == "LOT_SIZE":
                    step_size = Decimal(str(f["stepSize"]))
                    min_qty = Decimal(str(f["minQty"]))
                elif f["filterType"] == "MIN_NOTIONAL":
                    min_notional = Decimal(str(f.get("notional", 5.0)))

            parsed[sym] = {
                "tickSize": tick_size,
                "stepSize": step_size,
                "minQty": min_qty,
                "minNotional": min_notional,
            }
        self._symbols_info = parsed
        logger.info(f"Caché de filtros cargada con {len(parsed)} símbolos USDT.")

    def get_filters(self, symbol: str) -> dict | None:
        if not self._symbols_info:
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
    return 0.0


def _sync_get_account_summary() -> dict:
    try:
        acc = binance_client.futures_account()
        wallet = 0.0
        available = 0.0
        unrealized = 0.0
        margin_balance = 0.0
        maint_margin = 0.0
        for asset in acc.get("assets", []):
            if asset["asset"] == "USDT":
                wallet = float(asset.get("walletBalance", 0.0))
                available = float(asset.get("availableBalance", 0.0))
                unrealized = float(asset.get("unrealizedProfit", 0.0))
                margin_balance = float(asset.get("marginBalance", wallet + unrealized))
                maint_margin = float(asset.get("maintMargin", 0.0))
                break
        margin_ratio = (maint_margin / margin_balance * 100) if margin_balance > 0 else 0.0
        return {
            "walletBalance": round(wallet, 4),
            "availableBalance": round(available, 4),
            "unrealizedProfit": round(unrealized, 4),
            "marginBalance": round(margin_balance, 4),
            "marginRatio": round(margin_ratio, 2),
        }
    except Exception as e:
        logger.error(f"Error consultando resumen de cuenta Binance: {e}")
        return {
            "walletBalance": 0.0,
            "availableBalance": 0.0,
            "unrealizedProfit": 0.0,
            "marginBalance": 0.0,
            "marginRatio": 0.0,
        }


def _sync_get_positions(symbol: str):
    pos_long = pos_short = None
    for pos in binance_client.futures_position_information(symbol=symbol):
        amt = float(pos["positionAmt"])
        entry = float(pos["entryPrice"])
        leg = {
            "cantidad": abs(amt), "precio_entrada": entry,
            "mark_price": pos.get("markPrice"), "break_even": pos.get("breakEvenPrice"),
            "position_side": pos.get("positionSide"),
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
                    "positionSide": pos.get("positionSide", "BOTH"),
                    "amount": abs(amt),
                    "entryPrice": float(pos["entryPrice"]),
                    "markPrice": float(pos.get("markPrice", 0.0)),
                    "liquidationPrice": float(pos.get("liquidationPrice", 0.0)),
                    "unrealizedProfit": float(pos.get("unRealizedProfit", 0.0)),
                    "leverage": int(pos.get("leverage", 1)),
                    "notional": abs(float(pos.get("notional", 0.0))),
                })
    except Exception as e:
        logger.error(f"Error obteniendo posiciones activas: {e}")
    return active


def _sync_create_limit_order(symbol: str, side: str, qty: float, price: float, pos_side: str,
                             client_id: str | None = None, time_in_force: str = "GTC"):
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_qty = round_quantity(qty, filters["stepSize"])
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

    formatted_qty = round_quantity(qty, filters["stepSize"])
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


def _sync_create_sl_market_order(symbol: str, side: str, pos_side: str, stop_price: float):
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
    return binance_client.futures_create_algo_order(**params)


def _sync_create_stop_market_qty_order(symbol: str, side: str, pos_side: str, stop_price: float, qty: float,
                                       working_type: str = "MARK_PRICE", client_id: str | None = None):
    """Coloca una orden condicional STOP_MARKET que ABRE la posición contraria (cobertura de protección)."""
    filters = binance_cache.get_filters(symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para el símbolo {symbol}")

    formatted_stop = round_price(stop_price, filters["tickSize"])
    formatted_qty = round_quantity(qty, filters["stepSize"])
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


def _sync_cancel_all_algo_open_orders(symbol: str):
    try:
        return binance_client.futures_cancel_all_algo_open_orders(symbol=symbol)
    except Exception as e:
        logger.warning(f"Aviso cancelando órdenes algo abiertas en {symbol}: {e}")
        return None


def _sync_cancel_order(symbol: str, order_id: int):
    try:
        return binance_client.futures_cancel_order(symbol=symbol, orderId=order_id)
    except Exception as e:
        logger.warning(f"Aviso cancelando orden {order_id} en {symbol}: {e}")
        return None


def _sync_cancel_all_open_orders(symbol: str):
    try:
        return binance_client.futures_cancel_all_open_orders(symbol=symbol)
    except Exception as e:
        logger.warning(f"Aviso cancelando todas las órdenes abiertas en {symbol}: {e}")
        return None


def _sync_get_all_open_orders(symbol: str | None = None) -> list:
    try:
        params = {"symbol": symbol} if symbol else {}
        return binance_client.futures_get_open_orders(**params)
    except Exception as e:
        logger.warning(f"Error consultando órdenes abiertas: {e}")
        return []


def _sync_close_all_positions(symbol: str):
    try:
        binance_client.futures_cancel_all_open_orders(symbol=symbol)
    except Exception as e:
        logger.error(f"Error cancelando órdenes previas en {symbol}: {e}")

    pos_long, pos_short = _sync_get_positions(symbol)
    if pos_long and pos_long["cantidad"] > 0:
        _sync_create_market_order(symbol, "SELL", pos_long["cantidad"], "LONG")
    if pos_short and pos_short["cantidad"] > 0:
        _sync_create_market_order(symbol, "BUY", pos_short["cantidad"], "SHORT")


def _sync_set_leverage(symbol: str, leverage: int):
    return binance_client.futures_change_leverage(symbol=symbol, leverage=int(leverage))


def _sync_get_klines(symbol: str, interval: str = "15m", limit: int = 200) -> list[dict]:
    raw = binance_client.futures_klines(symbol=symbol, interval=interval, limit=limit)
    return [
        {
            "time": int(k[0] // 1000),
            "open": float(k[1]),
            "high": float(k[2]),
            "low": float(k[3]),
            "close": float(k[4]),
            "volume": float(k[5]),
        }
        for k in raw
    ]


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


# ─── Wrappers Asíncronos Seguros ─────────────────────────────────────────────

async def async_get_wallet_balance() -> float:
    return await asyncio.to_thread(_sync_get_wallet_balance)


async def async_get_account_summary() -> dict:
    return await asyncio.to_thread(_sync_get_account_summary)


async def async_get_positions(symbol: str):
    return await asyncio.to_thread(_sync_get_positions, symbol)


async def async_get_all_open_orders(symbol: str | None = None) -> list:
    return await asyncio.to_thread(_sync_get_all_open_orders, symbol)


async def async_get_all_active_positions() -> list[dict]:
    return await asyncio.to_thread(_sync_get_all_active_positions)


async def async_get_ticker_price(symbol: str) -> float:
    def _get():
        return float(binance_client.futures_symbol_ticker(symbol=symbol)["price"])
    return await asyncio.to_thread(_get)


async def async_get_exit_quote(symbol: str, direction: str):
    book = await asyncio.to_thread(binance_client.futures_orderbook_ticker, symbol=symbol)
    return book["bidPrice" if direction == "LONG" else "askPrice"]


async def async_get_taker_rate(symbol: str):
    rates = await asyncio.to_thread(binance_client.futures_commission_rate, symbol=symbol)
    return rates["takerCommissionRate"]


async def async_open_algos(symbol: str):
    return await asyncio.to_thread(binance_client.futures_get_open_algo_orders, symbol=symbol)


async def async_checked_open_orders(symbol: str):
    """Una lectura fallida no equivale a una lista vacía para una descarga."""
    return await asyncio.to_thread(binance_client.futures_get_open_orders, symbol=symbol)


async def async_get_klines(symbol: str, interval: str = "15m", limit: int = 200) -> list[dict]:
    return await asyncio.to_thread(_sync_get_klines, symbol, interval, limit)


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


async def _trade(action, *args, **kwargs):
    from config import ALLOW_LIVE_TRADING, BINANCE_CONFIGURED, DRY_RUN
    from database import is_dry_run_mode

    if not ALLOW_LIVE_TRADING or not BINANCE_CONFIGURED or is_dry_run_mode(DRY_RUN):
        raise RuntimeError("Las escrituras a Binance están deshabilitadas en simulación.")
    return await asyncio.to_thread(action, *args, **kwargs)


async def async_create_limit_order(symbol: str, side: str, qty: float, price: float, pos_side: str,
                                   *, client_id: str | None = None, time_in_force: str = "GTC"):
    return await _trade(_sync_create_limit_order, symbol, side, qty, price, pos_side, client_id, time_in_force)


async def async_create_market_order(symbol: str, side: str, qty: float, pos_side: str, *, client_id=None):
    return await _trade(_sync_create_market_order, symbol, side, qty, pos_side, client_id)


async def async_create_sl_market_order(symbol: str, side: str, pos_side: str, stop_price: float):
    return await _trade(_sync_create_sl_market_order, symbol, side, pos_side, stop_price)


async def async_create_stop_market_qty_order(symbol: str, side: str, pos_side: str, stop_price: float, qty: float,
                                             working_type: str = "MARK_PRICE", *, client_id: str | None = None):
    return await _trade(
        _sync_create_stop_market_qty_order, symbol, side, pos_side, stop_price, qty, working_type, client_id
    )


async def async_cancel_algo_order(symbol: str, algo_id: int):
    return await _trade(_sync_cancel_algo_order, symbol, algo_id)


async def async_cancel_all_algo_open_orders(symbol: str):
    return await _trade(_sync_cancel_all_algo_open_orders, symbol)


async def async_cancel_order(symbol: str, order_id: int):
    return await _trade(_sync_cancel_order, symbol, order_id)


async def async_cancel_all_open_orders(symbol: str):
    return await _trade(_sync_cancel_all_open_orders, symbol)


async def async_close_all_positions(symbol: str):
    return await _trade(_sync_close_all_positions, symbol)
