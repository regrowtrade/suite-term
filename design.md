# Design System — Regrow Terminal (Hallmark Console)

Locked design system for every route in `apps/web` (`/` landing, `/login` auth, `/terminal`, `/radar`, `/dashboard`, `/trades`, `/settings`, `/profile`).

- **Theme**: Hallmark `Console` (`console: graphite`, `genre: modern-minimal`, `posture: restrained`)
- **Material**: Graphite ground in three OKLCH lightness steps (`paper`, `paper-2`, `paper-3`), pale ink, hairline `1px` rules (`rule`, `rule-2`), zero shadows, zero glows, zero glass blur, zero surface gradients.
- **Signals**:
  - **Amber (`--color-accent`)**: Human operator action, primary button, active manual trigger, focus ring.
  - **Cool Blue (`--color-cool`)**: Automated instrument, Binance Futures connection, Vigilante engine, active timeframe/tab selection.
  - **Diff Green / Red (`--color-ok`, `--color-bad` + `-soft`)**: Realised/unrealised PnL, LONG/SHORT direction, diff rows, online/error states only.
- **Typography**:
  - `Host Grotesk` (weights `400` and `500` only): headings, body, navigation, labels, table headers, controls — always sentence case, never uppercase tracked caps, never `700`/`800`.
  - `Atkinson Hyperlegible Mono` (weights `400` and `500`, `tabular-nums slashed-zero`): measured values only (prices, PnL, balances, quantities, percentages, timestamps, symbol codes, engine logs). Never on labels, headings, or buttons.
- **Surfaces & Radii**:
  - Joined hairline panels (`.console-panels`) cut from one surface with `1px` `--color-rule` seams (`--radius-card: 10px`).
  - Controls: `--radius-pill: 6px`, height `32px–40px` in app screens (`44px` on marketing/auth).
  - State chips: `--radius-chip: 4px`.
  - One primary amber button (`btn-primary`) per view or dialog; quiet outlined buttons (`btn-quiet`) for secondary actions.
- **Floor invariants**:
  - Every colour and font references `tokens.css` tokens (`@theme static` / `:root`).
  - No `transition: all`, no animating `width`/`height`/`top`/`left`, instant `:focus-visible`, `prefers-reduced-motion: reduce` fallback, `overflow-x: clip` on `html` and `body`, no eyebrows, no tracked-caps labels, no cards inside cards, no emojis as icons, no middle-dot meta strings, no decorative status dots, no hand-drawn browser chrome.
