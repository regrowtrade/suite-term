"""Comprobación offline y conservadora de una cotización MARKET.

No es una orden, ni garantiza ejecución, precio, stop o pérdida máxima real.
El riesgo calculado es únicamente una estimación geométrica hasta el trigger,
sin comisiones, deslizamiento, gaps ni fallos de ejecución.
"""
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, localcontext
from typing import Sequence


MAX_TOLERANCE_BPS = Decimal("100")
MAX_QUOTE_AGE_SECONDS = Decimal("5")
MAX_LEVELS = 3


@dataclass(frozen=True)
class Level:
    price: Decimal
    quantity: Decimal


@dataclass(frozen=True)
class Assessment:
    reference_price: Decimal
    quote_price: Decimal
    risk_price: Decimal
    original_risk: Decimal
    estimated_risk: Decimal
    movement_bps: Decimal


def _number(value: Decimal, name: str, *, zero: bool = False) -> Decimal:
    # No conversión implícita desde float, int, bool o texto.
    if not isinstance(value, Decimal) or not value.is_finite():
        raise ValueError(f"{name}: se requiere Decimal finito.")
    tup = value.as_tuple()
    if len(tup.digits) > 24 or not -8 <= tup.exponent <= 16:
        raise ValueError(f"{name}: precisión o magnitud fuera de límites.")
    if value < 0 or (not zero and value == 0):
        raise ValueError(f"{name}: valor fuera de límites.")
    return value


def assess_market_tolerance(
    *, direction: str, levels: Sequence[Level], expected_rebuys: int,
    expected_total_qty: Decimal, trigger_price: Decimal, quote_price: Decimal,
    quote_time: Decimal, now: Decimal, tick_size: Decimal, step_size: Decimal,
    max_risk: Decimal, tolerance_bps: Decimal = Decimal("0"),
    enabled: bool = False,
) -> Assessment:
    """Valida una sustitución hipotética del primer nivel por una cotización.

    Solo LONG con cotización no superior al primer nivel, o SHORT no inferior.
    La distancia absoluta debe caber en la tolerancia (máximo 100 bps).
    Los niveles son completos, en orden de ejecución, y el primero corresponde
    a la entrada MARKET. expected_rebuys y expected_total_qty deben proceder
    del plan íntegro y autorizado, no calcularse de los niveles recibidos.
    El llamador debe verificar identidad, integridad, vigencia y procedencia de
    todo el plan, presupuesto, filtros y cotización; no se detecta una
    falsificación coherente. No usar para planes sin cobertura demostrable ni
    cuando falten datos. El trigger no demuestra ejecución de la cobertura.
    Ambos tiempos son segundos Decimal del mismo reloj confiable; su origen no
    puede comprobarse aquí. El resultado tampoco autoriza una orden.
    """
    if enabled is not True:
        raise ValueError("Tolerancia MARKET desactivada.")
    if direction not in ("LONG", "SHORT"):
        raise ValueError("Dirección inválida.")
    if not isinstance(levels, (list, tuple)) or not 1 <= len(levels) <= MAX_LEVELS:
        raise ValueError("Niveles incompletos o fuera de límites.")
    if type(expected_rebuys) is not int or expected_rebuys not in (0, 1, 2):
        raise ValueError("Número de recompras inválido.")
    if len(levels) != expected_rebuys + 1:
        raise ValueError("Faltan o sobran niveles.")
    total_qty = _number(expected_total_qty, "cantidad total esperada")
    trigger = _number(trigger_price, "trigger")
    quote = _number(quote_price, "cotización")
    timestamp = _number(quote_time, "tiempo de cotización", zero=True)
    current = _number(now, "tiempo actual", zero=True)
    tick = _number(tick_size, "tick")
    step = _number(step_size, "step")
    cap = _number(max_risk, "riesgo máximo")
    tolerance = _number(tolerance_bps, "tolerancia", zero=True)
    if tolerance > MAX_TOLERANCE_BPS:
        raise ValueError("Tolerancia superior al máximo.")
    with localcontext() as ctx:
        ctx.prec = 100
        if current < timestamp or current - timestamp > MAX_QUOTE_AGE_SECONDS:
            raise ValueError("Cotización futura o desactualizada.")
        if trigger % tick != 0:
            raise ValueError("Trigger no alineado con tick.")
        checked: list[tuple[Decimal, Decimal]] = []
        for level in levels:
            if not isinstance(level, Level):
                raise ValueError("Nivel inválido.")
            price = _number(level.price, "precio de nivel")
            qty = _number(level.quantity, "cantidad")
            if price % tick != 0 or qty % step != 0:
                raise ValueError("Nivel no alineado con filtros.")
            if (direction == "LONG" and price <= trigger) or (
                direction == "SHORT" and price >= trigger
            ):
                raise ValueError("Trigger incompatible con un nivel.")
            checked.append((price, qty))

        if sum((qty for _, qty in checked), Decimal(0)) != total_qty:
            raise ValueError("Cantidad total incompatible con el plan.")
        base = checked[0][1]
        if any(qty != base * (2 if index == 2 else 1)
               for index, (_, qty) in enumerate(checked)):
            raise ValueError("Cantidades incompatibles con la estrategia.")
        reference = checked[0][0]
        # Recompras deben seguir el orden esperado y permanecer antes del stop.
        prices = [price for price, _ in checked]
        if any((b > a if direction == "LONG" else b < a)
               for a, b in zip(prices, prices[1:])):
            raise ValueError("Orden de niveles incompatible.")
        if (direction == "LONG" and quote > reference) or (
            direction == "SHORT" and quote < reference
        ):
            raise ValueError("Movimiento desfavorable.")
        if (direction == "LONG" and quote <= trigger) or (
            direction == "SHORT" and quote >= trigger
        ):
            raise ValueError("Cotización fuera del trigger.")
        # Comparación por multiplicación: no aproximar el límite de tolerancia.
        if abs(quote - reference) * Decimal("10000") > reference * tolerance:
            raise ValueError("Movimiento superior a la tolerancia.")
        rounding = ROUND_CEILING if direction == "LONG" else ROUND_FLOOR
        risk_price = (quote / tick).to_integral_value(rounding=rounding) * tick
        if (direction == "LONG" and risk_price <= trigger) or (
            direction == "SHORT" and risk_price >= trigger
        ):
            raise ValueError("Precio redondeado fuera del trigger.")
        original = sum((abs(price - trigger) * qty for price, qty in checked), Decimal(0))
        estimate = original - abs(reference - trigger) * checked[0][1]
        estimate += abs(risk_price - trigger) * checked[0][1]
        if original > cap or estimate > cap or estimate > original:
            raise ValueError("Riesgo estimado superior al autorizado.")
        return Assessment(reference, quote, risk_price, original, estimate,
                          abs(quote - reference) * Decimal("10000") / reference)
