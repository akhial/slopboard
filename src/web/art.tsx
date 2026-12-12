// Small line icons share a 24px grid. The helmet uses the same colour as its driver's charts.
const ICONS = {
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0zM16 16l5.5 5.5",
  close: "m6 6 12 12M6 18 18 6",
  pause: "M8.5 5v14M15.5 5v14",
  play: "M6 4l13 8-13 8z",
  flag: "m4 21 3-18m0 1c5-4 8 4 15 0l-2 10c-6 4-10-4-15 0",
  people:
    "M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM17 4a3.5 3.5 0 0 1 0 6.5M18 15c3 0 4 2 4 4v2",
  display: "M3 4h18v13H3zM8 21h8m-4-4v4",
  time: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2",
  board: "M3 20V10h6v10H3ZM9 20V4h6v16M15 13h6v7h-6",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  wallet:
    "M20 8V5a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H5a2 2 0 0 1 0-4M21 12h-4a2 2 0 0 0 0 4h4",
  trophy: "M6 3h12v5c0 5-3 7-6 7s-6-2-6-7zM6 5H2v2a5 5 0 0 0 5 5m11-7h4v2a5 5 0 0 1-5 5M12 15v5M8 21h8",
  layers: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  gauge: "M3.4 18a10 10 0 1 1 17.2 0zM12 14l5-6m-5 6h.01",
  coin: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zM15 8h-4.5a2 2 0 1 0 0 4h3a2 2 0 1 1 0 4H9m3-10v2m0 8v2",
  requests: "M3 7h17m-4-4 4 4-4 4m5 6H4m4 4-4-4 4-4",
  thread: "M21 13a3 3 0 0 1-3 3H9l-6 5V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3zM8 8h8m-8 4h5",
  robot: "M4 10q0-2 2-2h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2zM12 4v4M10 4h2M9 13v1m6-1v1M2 12v3m20-3v3",
  flame: "M12 22c4 0 7-2.7 7-6.8 0-3.6-2.4-5.9-4.3-8.2-.5 2.2-1.8 3.4-3 3.9C12 7.7 11 4.5 8.5 2 8.7 5.5 5 8.3 5 13.3 5 18.9 8 22 12 22z",
  chevron: "M9 6l6 6-6 6",
  down: "M12 4v16M6 14l6 6 6-6",
  open: "M6 18 18 6M7 6h11v11",
  check: "m5 12 4 4L19 6",
  back: "M20 12H4m7 7-7-7 7-7",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  moon: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z",
  auto: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 3v18",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6",
  filter: "M3 7h9m4 0h5M3 17h4m4 0h10M12 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  compact: "M3 12h18M8 3l4 4 4-4M8 21l4-4 4 4",
  expand: "M3 12h18M8 7l4-4 4 4M8 17l4 4 4-4",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, className = "" }: { name: IconName; className?: string }) {
  return (
    <svg
      className={`icon ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export function Helmet() {
  return (
    <svg viewBox="0 0 48 44" fill="none" stroke="#211e19" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path fill="var(--pc)" d="M5 31C-1 16 9 3 24 3c12 0 20 9 20 20l-1 5 2 8-11 5-24-3z" />
      <path fill="#fffcf1" stroke="none" d="M5 29c13-.5 15-10 19-17 2-4 4-6 7-7l4 2c-5 2-6 6-8 10C22 28 16 32 7 33zM7 35l37-2 .5 2-36 2z" />
      <path fill="#211e19" d="M22 20c1-4 6-5 13-6l8-.5 2 5-1 8-14 1c-6 0-9-3-8-7Z" />
      <path fill="#fff" stroke="none" d="m29 18 11-2-6 8h-5l5-6-5 1zm9 5 5-6v3l-2 3z" opacity=".55" />
      <path fill="#fff" stroke="none" d="M8 18c2-9 10-13 19-12-6 2-12 5-15 11z" opacity=".56" />
      <path strokeWidth="1.6" d="m36 30 6-1m-12 1h2M8 37l33-1" />
      <circle cx="21" cy="21" r="3.5" fill="#fff8e8" />
      <circle cx="21" cy="21" r="1.4" fill="#211e19" stroke="none" />
    </svg>
  );
}
