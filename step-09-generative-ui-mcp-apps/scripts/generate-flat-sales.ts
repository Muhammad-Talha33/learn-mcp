// Writes db/migrations/0001_flat_sales.sql: a year of sales for the demo
// company, shaped like the spreadsheet Stockroom's customers send. Run it with
//   npm run neon:generate-sample
// It uses a fixed seed, so it writes the same file every time. You only rerun
// it if you change the data below; never after 0001 has been applied anywhere
// (the migration runner refuses a migration that changed after it ran).
//
// The flaws are planted on purpose, so the anomalies have something to show:
//   - Karachi Foods has a few rows that say Hyderabad (a typing slip).
//   - Ayesha Traders moved from Lahore to Islamabad in June, but two later
//     rows were copied from an old row and still say Lahore.
//   - Basmati Rice and Sunflower Oil change price part-way through the year.
//   - Saffron is sold once, to a customer who orders once, and is the only
//     product in its category (the delete anomaly).
//   - Quetta Corner Shop stops ordering in May (an inactive customer).
//   - A few orders put several products in one cell, separated by "; ".

import { writeFileSync } from "node:fs";
import { join } from "node:path";

const DEMO_ORG = "demo-stockroom";

const categories = {
  Grains: "0.000",
  Oils: "0.180",
  Beverages: "0.180",
  Dairy: "0.100",
  Cleaning: "0.180",
  Spices: "0.180",
} as const;
type Category = keyof typeof categories;

interface Product {
  name: string;
  category: Category;
  price: number;
  /** A new price from this date on (YYYY-MM-DD), if the price changes. */
  newPrice?: { from: string; price: number };
}

const products: Product[] = [
  { name: "Basmati Rice 5kg", category: "Grains", price: 2450, newPrice: { from: "2026-07-01", price: 2650 } },
  { name: "Whole Wheat Atta 10kg", category: "Grains", price: 1850 },
  { name: "Red Lentils 1kg", category: "Grains", price: 420 },
  { name: "Sunflower Cooking Oil 5L", category: "Oils", price: 3200, newPrice: { from: "2026-04-01", price: 3450 } },
  { name: "Mustard Oil 1L", category: "Oils", price: 690 },
  { name: "Green Tea 100 bags", category: "Beverages", price: 560 },
  { name: "Black Tea 900g", category: "Beverages", price: 1350 },
  { name: "Mango Juice 1L", category: "Beverages", price: 280 },
  { name: "UHT Milk 1L", category: "Dairy", price: 290 },
  { name: "Cheddar Cheese 200g", category: "Dairy", price: 750 },
  { name: "Dishwashing Liquid 1L", category: "Cleaning", price: 480 },
  { name: "Laundry Powder 2kg", category: "Cleaning", price: 980 },
];
const saffron: Product = { name: "Saffron 1g", category: "Spices", price: 1200 };

interface Customer {
  name: string;
  email: string;
  city: string;
  /** How often they order, relative to the others. */
  weight: number;
  /** No orders after this date, if set. */
  lastOrder?: string;
}

const customers: Customer[] = [
  { name: "Karachi Foods", email: "orders@karachifoods.example", city: "Karachi", weight: 9 },
  { name: "Ayesha Traders", email: "ayesha@ayeshatraders.example", city: "Lahore", weight: 7 },
  { name: "Green Valley Mart", email: "buying@greenvalley.example", city: "Islamabad", weight: 6 },
  { name: "Bilal General Store", email: "bilal.store@example.com", city: "Faisalabad", weight: 4 },
  { name: "Crescent Grocers", email: "accounts@crescentgrocers.example", city: "Karachi", weight: 6 },
  { name: "Indus Wholesale", email: "sales@induswholesale.example", city: "Hyderabad", weight: 5 },
  { name: "Mehran Superstore", email: "mehran@superstore.example", city: "Sukkur", weight: 3 },
  { name: "Peshawar Pantry", email: "hello@peshawarpantry.example", city: "Peshawar", weight: 3 },
  { name: "Margalla Minimart", email: "orders@margallamini.example", city: "Islamabad", weight: 4 },
  { name: "Ravi Retail", email: "ravi.retail@example.com", city: "Lahore", weight: 2 },
  { name: "Quetta Corner Shop", email: "corner@quettashop.example", city: "Quetta", weight: 2, lastOrder: "2026-05-15" },
];
const sialkot: Customer = { name: "Sialkot Supplies", email: "team@sialkotsupplies.example", city: "Sialkot", weight: 0 };

// mulberry32: a tiny seeded random number generator, so the output is fixed.
let seed = 20261208;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

function pickCustomer(date: string): Customer {
  const open = customers.filter((c) => !c.lastOrder || date <= c.lastOrder);
  let roll = random() * open.reduce((sum, c) => sum + c.weight, 0);
  for (const c of open) {
    roll -= c.weight;
    if (roll < 0) return c;
  }
  return open[open.length - 1] as Customer;
}

function priceOn(product: Product, date: string): number {
  return product.newPrice && date >= product.newPrice.from ? product.newPrice.price : product.price;
}

interface Line {
  product: Product;
  quantity: number;
}
interface Order {
  ref: string;
  date: string;
  customer: Customer;
  city: string;
  lines: Line[];
}

// About 12 orders a month from December 2025 to November 2026.
const dates: string[] = [];
for (let month = 0; month < 12; month++) {
  const year = month === 0 ? 2025 : 2026;
  const m = month === 0 ? 12 : month;
  const count = 10 + Math.floor(random() * 5);
  for (let i = 0; i < count; i++) {
    const day = 1 + Math.floor(random() * 28);
    dates.push(`${year}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
}
dates.sort();

const orders: Order[] = dates.map((date, i) => {
  const customer = pickCustomer(date);
  const lineCount = 1 + Math.floor(random() * 3);
  const chosen = new Set<Product>();
  while (chosen.size < lineCount) chosen.add(pick(products));
  let city = customer.city;
  if (customer.name === "Ayesha Traders" && date >= "2026-06-01") city = "Islamabad";
  return {
    ref: `SO-${1001 + i}`,
    date,
    customer,
    city,
    lines: [...chosen].map((product) => ({ product, quantity: 1 + Math.floor(random() * 12) })),
  };
});

// The planted city mistakes.
const karachi = orders.filter((o) => o.customer.name === "Karachi Foods" && o.date < "2026-11-01");
for (const o of [karachi[3], karachi[8], karachi[14]]) if (o) o.city = "Hyderabad";
const ayeshaAfterMove = orders.filter((o) => o.customer.name === "Ayesha Traders" && o.date >= "2026-07-01" && o.date < "2026-10-01");
for (const o of ayeshaAfterMove.slice(0, 2)) o.city = "Lahore";

// The one saffron sale.
orders.push({
  ref: `SO-${1001 + orders.length}`,
  date: "2026-03-18",
  customer: sialkot,
  city: sialkot.city,
  lines: [{ product: saffron, quantity: 2 }],
});
orders.sort((a, b) => (a.date === b.date ? a.ref.localeCompare(b.ref) : a.date.localeCompare(b.date)));

// Every 25th order with more than one line goes in as one row with several
// products in a cell, as a hurried spreadsheet would.
const multiCell = new Set(orders.filter((o) => o.lines.length > 1).filter((_, i) => i % 25 === 0).map((o) => o.ref));

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const rows: string[] = [];
for (const o of orders) {
  const c = o.customer;
  const head = `${quote(DEMO_ORG)}, ${quote(o.ref)}, DATE ${quote(o.date)}, ${quote(c.name)}, ${quote(c.email)}, ${quote(o.city)}`;
  const cells = (lines: Line[]) =>
    [
      lines.map((l) => l.product.name),
      lines.map((l) => l.product.category),
      lines.map((l) => categories[l.product.category]),
      lines.map((l) => priceOn(l.product, o.date).toFixed(2)),
      lines.map((l) => String(l.quantity)),
    ]
      .map((values) => quote(values.join("; ")))
      .join(", ");
  if (multiCell.has(o.ref)) rows.push(`(${head}, ${cells(o.lines)})`);
  else for (const line of o.lines) rows.push(`(${head}, ${cells([line])})`);
}

const sql = `-- 0001: the flat sales spreadsheet, loaded as it arrives.
--
-- Generated by scripts/generate-flat-sales.ts (fixed seed). Do not edit by
-- hand: change the generator and regenerate before this has run anywhere.
--
-- One row per order line, and every row repeats the order's date, the
-- customer's name, email and city, and the product's name, category, the
-- category's tax rate and the price. A few rows put several products in one
-- cell, separated by "; ". Prices and quantities are text, because that is how
-- a spreadsheet import lands; later migrations turn them into numbers.
--
-- It lives in a separate "staging" schema, so it is never mistaken for the
-- real tables, and it stays after normalization so compare_designs can show
-- what the flat design gets wrong. Every row belongs to a company (org_id).
-- The sample belongs to the demo company "${DEMO_ORG}"; no person is a member
-- of it, so nobody sees it until it is copied into their company (0005).

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id            text NOT NULL,
  order_ref         text NOT NULL,
  order_date        date NOT NULL,
  customer_name     text NOT NULL,
  customer_email    text NOT NULL,
  customer_city     text NOT NULL,
  product_name      text NOT NULL,
  category          text NOT NULL,
  category_tax_rate text NOT NULL,
  unit_price        text NOT NULL,
  quantity          text NOT NULL
);

CREATE INDEX flat_sales_org_idx ON staging.flat_sales (org_id);

INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, category_tax_rate, unit_price, quantity)
VALUES
${rows.join(",\n")};
`;

writeFileSync(join(import.meta.dirname, "..", "db", "migrations", "0001_flat_sales.sql"), sql);
console.log(`Wrote ${rows.length} rows for ${orders.length} orders (${multiCell.size} with several products in one cell).`);
