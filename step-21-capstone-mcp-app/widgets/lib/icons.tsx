// Small inline icons (SVG drawn in the page, no image files), in the
// current text colour so they follow the theme. Decorative only: the text
// beside each one says what it means, so they are hidden from screen readers.

export type IconName = "box" | "alert" | "cart" | "clock" | "truck" | "turns" | "coins";

const PATHS: Record<IconName, string> = {
  box: "M3 7.5 12 3l9 4.5v9L12 21l-9-4.5zM3 7.5 12 12l9-4.5M12 12v9",
  alert: "M12 3 2 20h20zM12 9v5M12 17v.5",
  cart: "M3 4h2l2.5 11h11L21 7H6.5M9 20h.5M17 20h.5",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
  truck: "M2 6h12v10H2zM14 10h4l3 3v3h-7M6 19.5h.5M17 19.5h.5",
  turns: "M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4",
  coins: "M12 4c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5",
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The product label at the top of every screen, under the navy bar. */
export function Brand() {
  return (
    <div className="brand">
      <Icon name="box" size={14} />
      <span>Stockroom Inventory</span>
    </div>
  );
}
