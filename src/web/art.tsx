// Small line icons share a 24px grid.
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
  bell: "M18 9a6 6 0 0 0-12 0c0 5-2.5 5-2.5 8h17C20.5 14 18 14 18 9ZM10 20a2.5 2.5 0 0 0 4 0",
  alert: "M12 9v4m0 4h.01M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
  board: "M3 20V10h6v10H3ZM9 20V4h6v16M15 13h6v7h-6",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  wallet:
    "M20 8V5a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H5a2 2 0 0 1 0-4M21 12h-4a2 2 0 0 0 0 4h4",
  card: "M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Zm0 3h20M6 15h4",
  trophy: "M6 3h12v5c0 5-3 7-6 7s-6-2-6-7zM6 5H2v2a5 5 0 0 0 5 5m11-7h4v2a5 5 0 0 1-5 5M12 15v5M8 21h8",
  layers: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  gauge: "M3.4 18a10 10 0 1 1 17.2 0zM12 14l5-6m-5 6h.01",
  coin: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zM15 8h-4.5a2 2 0 1 0 0 4h3a2 2 0 1 1 0 4H9m3-10v2m0 8v2",
  requests: "M3 7h17m-4-4 4 4-4 4m5 6H4m4 4-4-4 4-4",
  thread: "M21 13a3 3 0 0 1-3 3H9l-6 5V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3zM8 8h8m-8 4h5",
  robot: "M4 10q0-2 2-2h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2zM12 4v4M10 4h2M9 13v1m6-1v1M2 12v3m20-3v3",
  flame:
    "M12 22c4 0 7-2.7 7-6.8 0-3.6-2.4-5.9-4.3-8.2-.5 2.2-1.8 3.4-3 3.9C12 7.7 11 4.5 8.5 2 8.7 5.5 5 8.3 5 13.3 5 18.9 8 22 12 22z",
  chevron: "M9 6l6 6-6 6",
  download: "M12 3v12M6 9l6 6 6-6M4 15v5h16v-5",
  copy: "M9 9h11v12H9zM5 15H3V3h11v2",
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
  logout: "M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m0-8h11m-4-4 4 4-4 4",
  lock: "M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm1 0V8a5 5 0 0 1 10 0v2m-5 5v2",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  eyeOff:
    "M3 3l18 18M9 5.5A10 10 0 0 1 12 5c6.5 0 10 7 10 7s-1 2-3 3.9M6 6.8A17 17 0 0 0 2 12s3.5 7 10 7c1.9 0 3.6-.6 5-1.4M10 10a3 3 0 0 0 4 4",
  key: "M13 15a6 6 0 1 0-4-4L3 17v4h4v-3h3v-2l2-1Zm3-7h.01",
  database: "M20 6c0 4.4-16 4.4-16 0s16-4.4 16 0Zm0 0v12c0 4.4-16 4.4-16 0V6m0 6c0 4.4 16 4.4 16 0",
  undo: "M4 5v6h6M4 11a8.5 8.5 0 1 1 2 7",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  edit: "m15 5 4 4M3 21l5-1L20 8a2.8 2.8 0 0 0-4-4L4 16z",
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
