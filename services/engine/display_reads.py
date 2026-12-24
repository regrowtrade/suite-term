"""Lecturas compartidas del panel. Nunca se usan para autorizar órdenes reales."""
import asyncio
import time


class DisplayReads:
    def __init__(self, ttl, capacity):
        self.ttl = ttl
        self.capacity = capacity
        self.generation = 0
        self._values = {}
        self._running = {}
        self.loads = self.hits = self.joined = self.failures = 0

    def invalidate(self):
        self.generation += 1
        self._values.clear()

    def stats(self):
        return dict(loads=self.loads, hits=self.hits, joined=self.joined,
                    failures=self.failures, pending=len(self._running))

    async def read(self, key, load):
        now = time.monotonic()
        cached = self._values.get(key)
        if cached and now < cached[0]:
            self.hits += 1
            return cached[1]
        self._values.pop(key, None)
        token = (self.generation, key)
        task = self._running.get(token)
        if task is None:
            if len(self._running) >= self.capacity:
                raise RuntimeError("Demasiadas lecturas simultáneas.")
            self.loads += 1
            task = asyncio.create_task(load())
            self._running[token] = task

            def completed(done):
                self._running.pop(token, None)
                if done.cancelled() or done.exception() is not None:
                    self.failures += 1
                    return
                if self.generation != token[0] or time.monotonic() >= now + self.ttl:
                    return
                if len(self._values) >= self.capacity:
                    del self._values[next(iter(self._values))]
                self._values[key] = (now + self.ttl, done.result())

            task.add_done_callback(completed)
        else:
            self.joined += 1
        # Cerrar una pestaña no interrumpe a las demás.
        value = await asyncio.shield(task)
        if self.generation != token[0]:
            raise RuntimeError("Lectura invalidada durante la consulta.")
        return value


quotes = DisplayReads(ttl=1.5, capacity=1)
orders = DisplayReads(ttl=2.5, capacity=16)


def stats():
    return {"quotes": quotes.stats(), "orders": orders.stats()}
