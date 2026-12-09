// Small formatting helpers shared by the widgets.

const money = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const exact = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** "PKR 12,345", rounded for tables and charts. */
export const pkr = (n: number) => `PKR ${money.format(n)}`;

/** "PKR 12,345.50", for prices and order lines. */
export const pkrExact = (n: number) => `PKR ${exact.format(n)}`;

/** "1,234". */
export const count = (n: number) => money.format(n);
