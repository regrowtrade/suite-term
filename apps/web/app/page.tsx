import Link from 'next/link';
import { Logo } from '@/components/Logo';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

const SAMPLE_LADDER = [
  { step: '1', label: 'Entrada inicial', detail: 'Limit Long 10x', level: '94,200.0', tone: '' },
  { step: '2', label: 'Recompra 1', detail: '1x a -3.0%', level: '91,374.0', tone: '' },
  { step: '3', label: 'Recompra 2', detail: '2x a -6.0%', level: '88,548.0', tone: '' },
  { step: '4', label: 'Gatillo cobertura', detail: 'Stop Market espejo', level: '86,910.0', tone: 'accent' },
  { step: '5', label: 'Auto-TP limpio', detail: 'Objetivo 1:1.5', level: '96,840.0', tone: 'ok' },
];

const DIFF_ROWS = [
  {
    sign: '−',
    label: 'Sin protección',
    detail: 'Stop manual sin recompras',
    outcome: 'Riesgo expuesto al deslizamiento',
    tone: 'bad',
  },
  {
    sign: '+',
    label: 'Con Vigilante activo',
    detail: 'Recompras escalonadas + STOP_MARKET',
    outcome: 'Pérdida congelada en el porcentaje definido',
    tone: 'ok',
  },
  {
    sign: '+',
    label: 'Grilla de desmonte',
    detail: 'Cierre parcial por niveles + SL nativo',
    outcome: 'Reducción progresiva sin liberar el riesgo',
    tone: 'ok',
  },
];

const MODULES = [
  {
    id: '01',
    name: 'Terminal en vivo',
    role: 'Ejecución',
    summary: 'Velas de Binance Futures por WebSocket, captura de precios con clic y boleta por gatillo o margen.',
  },
  {
    id: '02',
    name: 'Hedge Risk Desk',
    role: 'Coberturas',
    summary: 'Cálculo de pérdida congelada, grillas de desmonte y seguimiento del riesgo real frente al inicial.',
  },
  {
    id: '03',
    name: 'Market Radar',
    role: 'Volatilidad',
    summary: 'Escáner de impulsos a 30m y 2m sobre futuros con distribución por franjas horarias VET.',
  },
  {
    id: '04',
    name: 'Bitácora y rendimiento',
    role: 'Registro',
    summary: 'Sincronización con Neon PostgreSQL, comisiones, funding, calendario de PnL y exportación Excel o CSV.',
  },
];

export default function LandingPage() {
  return (
    <div className="min-h-screen bg-paper text-ink">
      {/* NAV (Edge-aligned hairline bar) */}
      <header className="sticky top-0 z-[300] bg-paper border-b border-rule">
        <div className="max-w-[1360px] mx-auto px-6 h-16 flex items-center justify-between gap-6">
          <div className="flex items-center gap-8 min-w-0">
            <Link href="/" aria-label="Inicio Regrow Terminal" className="shrink-0">
              <Logo size="sm" />
            </Link>
            <nav aria-label="Secciones" className="hidden md:flex items-center gap-6 text-sm text-muted">
              <a href="#cobertura" className="hover:text-ink transition-colors whitespace-nowrap">
                Coberturas
              </a>
              <a href="#panel" className="hover:text-ink transition-colors whitespace-nowrap">
                Panel
              </a>
              <a href="#modulos" className="hover:text-ink transition-colors whitespace-nowrap">
                Módulos
              </a>
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <ThemeToggle />
            <Link href="/login" className="btn-quiet min-h-[38px]">
              Iniciar sesión
            </Link>
          </div>
        </div>
      </header>

      <main>
        {/* HERO (Console Stage posture: fits inside 1280 x 800 without scroll) */}
        <section className="max-w-[1360px] mx-auto px-6 py-14 lg:py-20">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
            {/* Left: Heading, one sentence, actions */}
            <div className="lg:col-span-5 space-y-5 min-w-0">
              <h1 className="text-[clamp(2.25rem,4.2vw,3.5rem)] font-medium text-ink leading-[1.04] tracking-[-0.03em]">
                Control de riesgo en vivo para futuros.
              </h1>

              <p className="text-base text-ink-2 leading-relaxed max-w-[42ch]">
                Ejecuta en Binance Futures, automatiza coberturas y audita cada operación en una sola terminal.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Link href="/terminal" className="btn-primary min-h-[44px] px-5 text-sm">
                  Abrir terminal
                </Link>
                <Link href="/login?view=register" className="btn-quiet min-h-[44px] px-5 text-sm">
                  Crear cuenta
                </Link>
              </div>
            </div>

            {/* Right: Console native hairline protection plan record */}
            <div className="lg:col-span-7 min-w-0">
              <div className="console-panel overflow-hidden">
                <div className="px-5 py-3.5 border-b border-rule flex items-center justify-between gap-3">
                  <span className="measured text-sm text-ink">BTCUSDT</span>
                  <span className="text-xs text-muted">Plan de protección de ejemplo</span>
                </div>

                <div className="divide-y divide-rule bg-paper-2">
                  <div className="grid grid-cols-12 px-5 py-2 text-xs text-muted bg-paper-3">
                    <span className="col-span-5">Nivel</span>
                    <span className="col-span-4">Regla</span>
                    <span className="col-span-3 text-right">Precio (USDT)</span>
                  </div>

                  {SAMPLE_LADDER.map((row) => (
                    <div
                      key={row.step}
                      className={`grid grid-cols-12 items-center px-5 py-3 text-xs ${
                        row.tone === 'ok'
                          ? 'row-ok'
                          : row.tone === 'accent'
                            ? 'bg-accent-soft'
                            : ''
                      }`}
                    >
                      <span className="col-span-5 flex items-center gap-2.5 text-ink">
                        <span className="measured text-muted">{row.step}</span>
                        <span className="font-medium">{row.label}</span>
                      </span>
                      <span className="col-span-4 text-ink-2">{row.detail}</span>
                      <span
                        className={`col-span-3 text-right measured ${
                          row.tone === 'ok'
                            ? 'text-ok'
                            : row.tone === 'accent'
                              ? 'text-accent'
                              : 'text-ink'
                        }`}
                      >
                        {row.level}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="px-5 py-3 border-t border-rule bg-paper-3 grid grid-cols-3 gap-4 text-xs">
                  <div>
                    <span className="text-muted block">Operador</span>
                    <span className="text-accent font-medium">Simulación o Real</span>
                  </div>
                  <div>
                    <span className="text-muted block">Motor</span>
                    <span className="measured text-cool">Vigilante activo</span>
                  </div>
                  <div>
                    <span className="text-muted block">Registro</span>
                    <span className="text-ink-2">Bitácora Neon</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 2: CONSOLE DIFF BAND */}
        <section id="cobertura" className="bg-paper-3 border-y border-rule py-16 lg:py-24">
          <div className="max-w-[1360px] mx-auto px-6 space-y-8">
            <div className="max-w-[54ch] space-y-2">
              <h2 className="text-[clamp(1.75rem,3vw,2.5rem)] font-medium text-ink">
                Qué cambia cuando la cobertura está armada.
              </h2>
              <p className="text-sm text-muted">
                Cada entrada se calcula desde el riesgo máximo de la cuenta antes de llegar al libro de órdenes.
              </p>
            </div>

            <div className="console-panel overflow-hidden">
              <div className="grid grid-cols-12 px-5 py-2.5 bg-paper-2 border-b border-rule text-xs text-muted">
                <span className="col-span-4">Escenario</span>
                <span className="col-span-4">Mecánica</span>
                <span className="col-span-4">Resultado operativo</span>
              </div>
              <div className="divide-y divide-rule">
                {DIFF_ROWS.map((row) => (
                  <div
                    key={row.label}
                    className={`grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-4 px-5 py-4 text-xs md:items-center ${
                      row.tone === 'ok' ? 'row-ok' : 'row-bad'
                    }`}
                  >
                    <div className="md:col-span-4 flex items-center gap-3">
                      <span
                        className={`measured text-sm ${
                          row.tone === 'ok' ? 'text-ok' : 'text-bad'
                        }`}
                      >
                        {row.sign}
                      </span>
                      <span className="font-medium text-ink">{row.label}</span>
                    </div>
                    <div className="md:col-span-4 text-ink-2">{row.detail}</div>
                    <div
                      className={`md:col-span-4 measured ${
                        row.tone === 'ok' ? 'text-ok' : 'text-bad'
                      }`}
                    >
                      {row.outcome}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* SECTION 3: PRODUCT CAPTURE */}
        <section id="panel" className="max-w-[1360px] mx-auto px-6 py-16 lg:py-24 space-y-6">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
            <div className="space-y-2">
              <h2 className="text-[clamp(1.75rem,3vw,2.5rem)] font-medium text-ink">
                Analítica conectada a cada cierre.
              </h2>
              <p className="text-sm text-muted max-w-[54ch]">
                Curva de capital, calendario diario de PnL y desglose por estrategia sobre tus cuentas contables.
              </p>
            </div>
            <Link href="/dashboard" className="btn-quiet self-start md:self-auto">
              Ir a rendimiento
            </Link>
          </div>

          <figure className="m-0 space-y-2.5">
            <div className="console-panel overflow-hidden bg-paper-3">
              <img
                src="/dashboard-mockup.png"
                alt="Panel de rendimiento y métricas de Regrow Terminal"
                width={1440}
                height={900}
                className="w-full h-auto block"
              />
            </div>
            <figcaption className="text-xs text-muted">
              Vista de rendimiento con seguimiento de saldo, métricas de cobertura y calendario mensual.
            </figcaption>
          </figure>
        </section>

        {/* SECTION 4: AUDIT TRAIL OF MODULES */}
        <section id="modulos" className="bg-paper-2 border-t border-rule py-16 lg:py-24">
          <div className="max-w-[1360px] mx-auto px-6 space-y-10">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="space-y-2">
                <h2 className="text-[clamp(1.75rem,3vw,2.5rem)] font-medium text-ink">
                  Cuatro módulos en una sola superficie.
                </h2>
                <p className="text-sm text-muted">
                  Sin cambiar de pestaña entre la ejecución en vivo y la bitácora.
                </p>
              </div>
              <Link href="/login?view=register" className="btn-primary min-h-[44px] px-5 text-sm self-start md:self-auto">
                Crear cuenta
              </Link>
            </div>

            <div className="border-t border-rule divide-y divide-rule">
              {MODULES.map((m) => (
                <div
                  key={m.id}
                  className="py-5 grid grid-cols-1 md:grid-cols-12 gap-3 md:items-baseline"
                >
                  <span className="md:col-span-1 measured text-xs text-cool">{m.id}</span>
                  <h3 className="md:col-span-3 text-base font-medium text-ink">{m.name}</h3>
                  <span className="md:col-span-2 text-xs text-accent font-medium">{m.role}</span>
                  <p className="md:col-span-6 text-sm text-ink-2 leading-relaxed">{m.summary}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      {/* FOOTER */}
      <footer className="border-t border-rule bg-paper py-8">
        <div className="max-w-[1360px] mx-auto px-6 flex flex-col sm:flex-row justify-between items-center gap-4 text-xs text-muted">
          <div className="flex items-center gap-4">
            <Logo size="xs" />
            <span>Regrow Trade Terminal</span>
          </div>
          <div className="flex items-center gap-6">
            <Link href="/terminal" className="hover:text-ink transition-colors">
              Terminal
            </Link>
            <Link href="/dashboard" className="hover:text-ink transition-colors">
              Rendimiento
            </Link>
            <Link href="/login" className="hover:text-ink transition-colors">
              Iniciar sesión
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
