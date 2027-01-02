from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR


def round_price(price: float | Decimal, tick_size: Decimal) -> str:
    """Ajusta y redondea un precio al múltiplo exacto de tickSize de Binance."""
    p = Decimal(str(price))
    p_rounded = (p // tick_size) * tick_size
    dec = max(0, -tick_size.as_tuple().exponent)
    return f"{p_rounded:.{dec}f}"


def round_quantity(qty: float | Decimal, step_size: Decimal) -> str:
    """Ajusta y redondea una cantidad al múltiplo exacto de stepSize de Binance."""
    q = Decimal(str(qty))
    q_rounded = (q // step_size) * step_size
    dec = max(0, -step_size.as_tuple().exponent)
    return f"{q_rounded:.{dec}f}"


def validate_notional(qty: float | Decimal, price: float | Decimal, min_notional: Decimal) -> bool:
    """Verifica si el valor nocional de la orden supera el mínimo requerido por Binance."""
    val = Decimal(str(qty)) * Decimal(str(price))
    return val >= min_notional


def distancia_pct(p1: float, p2: float) -> float:
    """Calcula la distancia porcentual entre dos precios de entrada."""
    return abs(p1 - p2) / max(p1, p2) * 100


def calcular_ordenes(start_price: float, initial_qty: float, new_dist: float, direction: str,
                     total_qty: float | None = None):
    """
    Calcula los 4 niveles de la grilla DCA para el desmonte de cobertura.
    direction == 'down': cierre de SHORT (precios decrecientes hacia abajo)
    direction == 'up': cierre de LONG (precios crecientes hacia arriba)
    """
    f = (1 - new_dist / 100) if direction == "down" else (1 + new_dist / 100)
    orders = []
    remaining = Decimal(str(total_qty)) if total_qty is not None else None
    initial = Decimal(str(initial_qty))
    for i, multiplier in enumerate((1, 1, 2, 4)):
        qty = initial * multiplier
        if remaining is not None:
            qty = min(qty, remaining)
            if qty <= 0:
                break
            remaining -= qty
        orders.append({"precio": start_price * f**i, "cantidad": float(qty)})
    return orders


def calcular_sl_conservador(long_qty: float, short_qty: float, orders: list[dict],
                            perdida_max_usd: float, direction: str):
    """SL más restrictivo de los escenarios de ejecución completa de cada nivel.

    Es una estimación, no garantiza el resultado ante deslizamiento, latencia,
    ejecuciones fuera de precio o cambios externos en las posiciones.
    """
    total = 0.0
    value = 0.0
    stops = []
    for order in orders:
        total += order["cantidad"]
        value += order["precio"] * order["cantidad"]
        stop = calcular_sl(long_qty, short_qty, total, value / total, perdida_max_usd, direction)
        if stop is None:
            return None
        stops.append(stop)
    if not stops:
        return None
    return max(stops) if direction == "down" else min(stops)


def calcular_sl(long_qty: float, short_qty: float, total_cerrar: float, ultimo_precio: float,
                perdida_max_usd: float, direction: str):
    """
    Calcula el precio del Stop Loss para limitar la pérdida máxima en dólares (USD).
    Retorna None si la pérdida máxima no es positiva o el precio resultante no es válido (>0).
    """
    if perdida_max_usd <= 0:
        return None
    if direction == "down":
        net = long_qty - (short_qty - total_cerrar)
        if net <= 0:
            return None
        res = ultimo_precio - (perdida_max_usd / net)
        return res if res > 0 else None
    else:
        net = short_qty - (long_qty - total_cerrar)
        if net <= 0:
            return None
        res = ultimo_precio + (perdida_max_usd / net)
        return res if res > 0 else None


# ─── Plan de Protección & Calculadora de Entrada por Riesgo ──────────────────

def build_protection_plan(direction: str, entry_price: float, entry_qty: float,
                          dist_pct: float, num_recompras: int, filters: dict):
    """Calcula niveles (entrada + 0..2 recompras), total y precio promedio redondeados."""
    tick = filters["tickSize"]
    step = filters["stepSize"]

    # La segunda recompra duplica la base negociable, no la cantidad teórica.
    entry_qty = Decimal(round_quantity(entry_qty, step))
    prev = Decimal(round_price(entry_price, tick))
    levels = [(prev, entry_qty)]
    f = 1 + (-1 if direction == "LONG" else 1) * Decimal(str(dist_pct)) / 100
    if num_recompras >= 1:
        prev = prev * f
        levels.append((prev, entry_qty))
    if num_recompras >= 2:
        prev = prev * f
        levels.append((prev, 2 * entry_qty))

    rounded = []
    for p, q in levels:
        rp = float(round_price(p, tick))
        rq = float(round_quantity(q, step))
        rounded.append((rp, rq))

    total_qty = sum(Decimal(str(q)) for _, q in rounded)
    cost = sum(Decimal(str(p)) * Decimal(str(q)) for p, q in rounded)
    return rounded, float(total_qty), float(cost / total_qty) if total_qty else 0.0


def calculate_clean_tp(direction: str, entry_price: float, trigger_price: float, rr: float = 1.5) -> dict | None:
    """Calcula el Take Profit automático 1:1.5 respecto al gatillo de cobertura."""
    risk = entry_price - trigger_price if direction == "LONG" else trigger_price - entry_price
    if entry_price <= 0 or risk <= 0:
        return None
    target = entry_price + rr * risk if direction == "LONG" else entry_price - rr * risk
    if target <= 0:
        return None
    pct = (rr * risk / entry_price) * 100
    return {"price": target, "pct": pct, "risk_distance": risk}


def _weighted_avg_factor(direction: str, dist_pct: float, num_recompras: int) -> tuple[float, int]:
    """Devuelve (factor_promedio_sobre_entrada, multiplicador_stack_total)."""
    f = (1 - dist_pct / 100) if direction == "LONG" else (1 + dist_pct / 100)
    if num_recompras <= 0:
        return 1.0, 1
    if num_recompras == 1:
        return (1.0 + f) / 2.0, 2
    return (1.0 + f + 2.0 * (f ** 2)) / 4.0, 4


def calculate_entry_by_trigger(
    direction: str,
    entry_price: float,
    trigger_price: float,
    risk_usd: float,
    dist_pct: float,
    num_recompras: int,
    filters: dict,
    leverage: int = 10,
) -> dict:
    """Modo A: dado un precio gatillo de cobertura y riesgo en USD, calcula el tamaño exacto de entrada."""
    if entry_price <= 0 or trigger_price <= 0 or risk_usd <= 0:
        raise ValueError("Precio de entrada, gatillo y riesgo USD deben ser positivos.")
    if leverage <= 0:
        raise ValueError("El apalancamiento debe ser mayor a 0.")

    num_recompras = max(0, min(2, int(num_recompras)))
    avg_factor, stack_mult = _weighted_avg_factor(direction, dist_pct, num_recompras)
    est_avg = entry_price * avg_factor

    if direction == "LONG" and trigger_price >= est_avg:
        raise ValueError("En LONG el gatillo debe estar por debajo del precio promedio (y de todas las recompras).")
    if direction == "SHORT" and trigger_price <= est_avg:
        raise ValueError("En SHORT el gatillo debe estar por encima del precio promedio (y de todas las recompras).")

    total_qty_raw = risk_usd / abs(est_avg - trigger_price)
    entry_qty_raw = total_qty_raw / stack_mult
    levels, total_qty, avg = build_protection_plan(
        direction, entry_price, entry_qty_raw, dist_pct, num_recompras, filters
    )
    if total_qty <= 0 or levels[0][1] <= 0:
        raise ValueError("El tamaño calculado es inferior al mínimo permitido por Binance.")

    # Recalcular gatillo y riesgo efectivo tras redondeo stepSize/tickSize
    trigger_rounded = float(round_price(trigger_price, filters["tickSize"]))
    prices = [p for p, _ in levels]
    invalid_trigger = (
        trigger_rounded <= 0
        or (direction == "LONG" and trigger_rounded >= min(prices))
        or (direction == "SHORT" and trigger_rounded <= max(prices))
    )
    effective_risk_usd = abs(avg - trigger_rounded) * total_qty

    min_notional = filters.get("minNotional", Decimal("5.0"))
    notional_errors = []
    for i, (p, q) in enumerate(levels):
        if q < float(filters.get("minQty", Decimal("0"))) or not validate_notional(q, p, min_notional):
            tag = "Entrada" if i == 0 else f"Recompra {i}"
            notional_errors.append(f"{tag} ({q} @ {p}) < mínimo nocional {min_notional} USDT")

    entry_notional = levels[0][0] * levels[0][1]
    total_notional = sum(p * q for p, q in levels)
    clean_tp = calculate_clean_tp(direction, levels[0][0], trigger_rounded, rr=1.5)

    return {
        "mode": "by_trigger",
        "direction": direction,
        "entry_price": levels[0][0],
        "entry_qty": levels[0][1],
        "levels": [
            {"tag": "Entrada" if i == 0 else f"Recompra {i}", "price": p, "qty": q, "notional": round(p * q, 4)}
            for i, (p, q) in enumerate(levels)
        ],
        "total_qty": total_qty,
        "avg_price": avg,
        "trigger_price": trigger_rounded,
        "risk_usd_target": round(risk_usd, 2),
        "risk_usd_effective": round(effective_risk_usd, 2),
        "entry_notional": round(entry_notional, 2),
        "entry_margin": round(entry_notional / leverage, 2),
        "total_notional": round(total_notional, 2),
        "total_margin": round(total_notional / leverage, 2),
        "leverage": leverage,
        "clean_tp": clean_tp,
        "valid": not invalid_trigger and len(notional_errors) == 0,
        "errors": (
            (["El gatillo quedaría antes de completar las recompras."] if invalid_trigger else [])
            + notional_errors
        ),
    }


def calculate_entry_by_size(
    direction: str,
    entry_price: float,
    margin_usdt: float,
    leverage: int,
    risk_usd: float,
    dist_pct: float,
    num_recompras: int,
    filters: dict,
) -> dict:
    """Modo B: dado un margen inicial en USDT y apalancamiento, calcula el gatillo exacto para el riesgo USD."""
    if entry_price <= 0 or margin_usdt <= 0 or leverage <= 0 or risk_usd <= 0:
        raise ValueError("Entrada, margen, apalancamiento y riesgo USD deben ser positivos.")

    num_recompras = max(0, min(2, int(num_recompras)))
    entry_qty_raw = (margin_usdt * leverage) / entry_price
    levels, total_qty, avg = build_protection_plan(
        direction, entry_price, entry_qty_raw, dist_pct, num_recompras, filters
    )
    if total_qty <= 0 or levels[0][1] <= 0:
        raise ValueError("El tamaño resultante es inferior al mínimo permitido por Binance.")

    # Redondear hacia el promedio para no exceder el presupuesto por tickSize.
    cost = sum(Decimal(str(p)) * Decimal(str(q)) for p, q in levels)
    quantity = sum(Decimal(str(q)) for _, q in levels)
    target = Decimal(str(risk_usd))
    tick = filters["tickSize"]
    trigger_raw = (cost - target) / quantity if direction == "LONG" else (cost + target) / quantity
    rounding = ROUND_CEILING if direction == "LONG" else ROUND_FLOOR
    trigger_rounded = float((trigger_raw / tick).to_integral_value(rounding=rounding) * tick) if trigger_raw > 0 else 0.0

    prices = [p for p, _ in levels]
    invalid_trigger = (
        trigger_rounded <= 0
        or (direction == "LONG" and trigger_rounded >= min(prices))
        or (direction == "SHORT" and trigger_rounded <= max(prices))
    )

    min_notional = filters.get("minNotional", Decimal("5.0"))
    notional_errors = []
    for i, (p, q) in enumerate(levels):
        if q < float(filters.get("minQty", Decimal("0"))) or not validate_notional(q, p, min_notional):
            tag = "Entrada" if i == 0 else f"Recompra {i}"
            notional_errors.append(f"{tag} ({q} @ {p}) < mínimo nocional {min_notional} USDT")

    entry_notional = levels[0][0] * levels[0][1]
    total_notional = sum(p * q for p, q in levels)
    clean_tp = calculate_clean_tp(direction, levels[0][0], trigger_rounded, rr=1.5) if not invalid_trigger else None

    return {
        "mode": "by_size",
        "direction": direction,
        "entry_price": levels[0][0],
        "entry_qty": levels[0][1],
        "levels": [
            {"tag": "Entrada" if i == 0 else f"Recompra {i}", "price": p, "qty": q, "notional": round(p * q, 4)}
            for i, (p, q) in enumerate(levels)
        ],
        "total_qty": total_qty,
        "avg_price": avg,
        "trigger_price": trigger_rounded,
        "risk_usd_target": round(risk_usd, 2),
        "risk_usd_effective": round(abs(avg - trigger_rounded) * total_qty, 2) if trigger_rounded > 0 else 0.0,
        "entry_notional": round(entry_notional, 2),
        "entry_margin": round(entry_notional / leverage, 2),
        "total_notional": round(total_notional, 2),
        "total_margin": round(total_notional / leverage, 2),
        "leverage": leverage,
        "clean_tp": clean_tp,
        "valid": not invalid_trigger and len(notional_errors) == 0,
        "errors": (
            (["El riesgo es muy pequeño para ese tamaño: el gatillo queda antes de completar las recompras."] if invalid_trigger else [])
            + notional_errors
        ),
    }


def max_initial_notional_by_risk(direction: str, entry_price: float, risk_usd: float,
                                 dist_pct: float, num_recompras: int, filters: dict) -> float:
    """Límite teórico por riesgo al tick siguiente a la última recompra, no por margen."""
    step = filters["stepSize"]
    levels, _, _ = build_protection_plan(direction, entry_price, float(step), dist_pct, num_recompras, filters)
    tick = filters["tickSize"]
    last = Decimal(str(levels[-1][0]))
    trigger = last - tick if direction == "LONG" else last + tick
    if trigger <= 0:
        return 0.0
    per_step = sum(abs(Decimal(str(p)) - trigger) * Decimal(str(q)) for p, q in levels)
    if per_step <= 0:
        return 0.0
    steps = (Decimal(str(risk_usd)) / per_step).to_integral_value(rounding=ROUND_FLOOR)
    return float(steps * step * Decimal(str(levels[0][0])))
