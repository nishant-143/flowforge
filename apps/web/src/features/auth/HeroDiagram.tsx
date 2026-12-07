/**
 * The page's one orchestrated motion: a small track diagram whose lamps light in run order —
 * white (queued), amber (running), green (done) — once, on load. Under reduced motion the
 * animations are cut to ~0 ms, so the diagram simply appears in its finished state.
 *
 *   Fetch order ──┬── Check stock ──┬── Send receipt
 *                 └── Charge card ──┘
 */
const SECTIONS = [
  { label: 'Fetch order', x: 0, y: 70, step: 0 },
  { label: 'Check stock', x: 190, y: 20, step: 1 },
  { label: 'Charge card', x: 190, y: 120, step: 1 },
  { label: 'Send receipt', x: 380, y: 70, step: 2 },
];
const TRACKS = [
  { d: 'M150 90 H165 V40 H190', step: 1 },
  { d: 'M150 90 H165 V140 H190', step: 1 },
  { d: 'M340 40 H355 V90 H380', step: 2 },
  { d: 'M340 140 H355 V90 H380', step: 2 },
];
const STEP_MS = 900;

export function HeroDiagram() {
  return (
    <svg className="hero-diagram" viewBox="-4 0 540 180" role="img" aria-label="A four-step workflow: fetch an order, check stock and charge the card in parallel, then send a receipt.">
      {TRACKS.map((t, i) => (
        <path key={i} d={t.d} className="hero-diagram__track" style={{ animationDelay: `${t.step * STEP_MS}ms` }} />
      ))}
      {SECTIONS.map((s) => (
        <g key={s.label} transform={`translate(${s.x} ${s.y})`}>
          <rect className="hero-diagram__section" width="150" height="40" rx="2" />
          <circle className="hero-diagram__lamp" cx="20" cy="20" r="7" style={{ animationDelay: `${s.step * STEP_MS}ms` }} />
          <text className="hero-diagram__label" x="36" y="25">
            {s.label}
          </text>
        </g>
      ))}
    </svg>
  );
}
