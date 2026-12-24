"""Cálculos puros para la gestión automática de salidas.

Este módulo no envía órdenes ni activa monitores. Los precios calculados son
objetivos, no garantías de ejecución.
"""

from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal, InvalidOperation


def _number(value, name, *, positive=False):
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError(f"{name} no es un número válido") from exc
    if not result.is_finite() or (positive and result <= 0):
        raise ValueError(f"{name} no es válido")
    return result


def trailing_stop(direction, entry_price, initial_trigger, best_price, current_price,
                  tick_size, previous_stop=None):
    """Devuelve el stop candidato al alcanzar 1,2R, o None si no es colocable.

    1R es la distancia entre la entrada y el gatillo inicial. El mejor precio y
    el stop anterior deben persistirse y reconciliarse con Binance por el llamador.
    """
    if direction not in ("LONG", "SHORT"):
        raise ValueError("Dirección inválida")
    entry = _number(entry_price, "entrada", positive=True)
    trigger = _number(initial_trigger, "gatillo", positive=True)
    best = _number(best_price, "mejor precio", positive=True)
    current = _number(current_price, "precio actual", positive=True)
    tick = _number(tick_size, "tick", positive=True)
    sign = Decimal(1) if direction == "LONG" else Decimal(-1)
    risk = sign * (entry - trigger)
    if risk <= 0:
        raise ValueError("El gatillo inicial debe estar en el lado de pérdida")
    if sign * (best - entry) < Decimal("1.2") * risk:
        return None
    candidate = best - sign * Decimal("0.2") * risk
    rounding = ROUND_CEILING if direction == "LONG" else ROUND_FLOOR
    candidate = (candidate / tick).to_integral_value(rounding=rounding) * tick
    if previous_stop is not None:
        previous = _number(previous_stop, "stop anterior", positive=True)
        candidate = max(candidate, previous) if direction == "LONG" else min(candidate, previous)
    # No sustituir una orden válida por un stop que ya se dispararía.
    if candidate <= 0 or sign * (current - candidate) <= 0:
        return None
    return float(candidate)


def break_even_price(direction, entry_price, position_qty, net_cost_usdt, exit_fee_rate):
    """Umbral económico estimado de la posición completa.

    net_cost_usdt es el coste neto conocido (positivo si es gasto), incluidos
    comisiones, funding y PnL realizado atribuibles al ciclo. exit_fee_rate es
    una estimación decimal de la comisión de salida sobre el nocional completo.
    """
    if direction not in ("LONG", "SHORT"):
        raise ValueError("Dirección inválida")
    entry = _number(entry_price, "entrada", positive=True)
    qty = _number(position_qty, "cantidad", positive=True)
    cost = _number(net_cost_usdt, "coste neto")
    fee = _number(exit_fee_rate, "comisión")
    if fee < 0 or fee >= 1:
        raise ValueError("La comisión debe estar entre 0 y 1")
    sign = Decimal(1) if direction == "LONG" else Decimal(-1)
    price = (sign * entry + cost / qty) / (sign - fee)
    if price <= 0:
        raise ValueError("El break even calculado no es positivo")
    return float(price)


def rebuy_unload_quantity(executed_quantities, position_qty, base_qty):
    """Cantidad ejecutada de recompras, limitada al exceso sobre la base."""
    position = _number(position_qty, "posición", positive=True)
    base = _number(base_qty, "base", positive=True)
    quantities = [_number(qty, "recompra") for qty in executed_quantities]
    if any(qty < 0 for qty in quantities):
        raise ValueError("La cantidad ejecutada no puede ser negativa")
    return float(min(sum(quantities, Decimal(0)), max(Decimal(0), position - base)))


def plan_rebuy_unload(direction, entry_price, position_qty, base_qty, executed_quantities,
                      current_price, net_cost_usdt, exit_fee_rate, step_size,
                      min_qty=0, min_notional=0):
    """Calcula una posible descarga, sin enviar órdenes ni reservar cantidades.

    El llamador debe aportar datos confirmados del ciclo, reconciliar órdenes y
    volver a validar posición y precio antes de cualquier ejecución.
    """
    current = _number(current_price, "precio actual", positive=True)
    step = _number(step_size, "paso de cantidad", positive=True)
    minimum = _number(min_qty, "cantidad mínima")
    notional = _number(min_notional, "nocional mínimo")
    if minimum < 0 or notional < 0:
        raise ValueError("Los mínimos no pueden ser negativos")
    threshold = break_even_price(direction, entry_price, position_qty, net_cost_usdt, exit_fee_rate)
    qty = Decimal(str(rebuy_unload_quantity(executed_quantities, position_qty, base_qty)))
    qty = (qty / step).to_integral_value(rounding=ROUND_FLOOR) * step
    reached = current >= Decimal(str(threshold)) if direction == "LONG" else current <= Decimal(str(threshold))
    if not reached or qty <= 0 or qty < minimum or qty * current < notional:
        return None
    return {"quantity": float(qty), "break_even_price": threshold}
