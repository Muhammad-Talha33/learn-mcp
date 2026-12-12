# Stockroom Inventory: client validation

- **Client:** Mahasit Fragrance, a perfume and fragrance brand (real business)
- **Person interviewed:** Basit Javed, Founder & CEO
- **Interview:** WhatsApp call, 11 Dec 2026, in Urdu, translated by me · **Demo date:** _to fill in_
- **Note:** I (Muhammad Talha) am a co-founder of Mahasit Fragrance and built the app; Basit's answers are his own.

## 1. Discovery notes (interview)

My seven questions, and Basit's answers in his own words (translated from Urdu; only spelling and grammar fixed).

**1. Which items do we need to keep in stock to make and sell our perfumes?**

> We need to maintain stock of several things. First, fragrance oils and perfume ingredients, because they're the main components of our products. Then we need perfume base, depending on the formulation.
>
> We also need empty perfume and tester bottles in different sizes, caps, labels, packaging boxes, and other materials required to prepare the final product.
>
> I would also like to track finished perfumes separately, because those are ready to sell. Running out of packaging or even a particular bottle can stop us from fulfilling customer orders.

**2. How do we know how much of each scent, oil or bottle we have right now?**

> Currently, we mainly depend on manual stock checking and whatever records we maintain. We need to check the available quantities before preparing or accepting larger orders.
>
> The problem is that we don't always have one centralized place showing the exact available stock.
>
> Ideally, I want to see the quantity of every fragrance oil, bottle and packaging material in one place, without having to ask someone to physically check everything.

**3. When something is running low, who decides to buy more, and how much can be spent without asking you?**

> I want purchasing decisions to remain under my and Talha's supervision, especially when we're spending a significant amount.
>
> The person managing inventory should be able to identify low-stock items and prepare purchase orders. Smaller purchases can be handled within an agreed budget, but larger purchases should require my or Talha's approval.
>
> For example, we could establish an initial approval limit of PKR 50,000. Anything above that should come to me or Talha before the order is finalized.
>
> I also want to know what we're purchasing, from whom, and how much we're spending.

**4. Which perfume or material has run out recently, and what happened because of it?**

> One of the situations I want to avoid is running out of a popular fragrance oil or its corresponding packaging material.
>
> Even if we have the fragrance oil available, we might not be able to prepare the finished perfume if bottles, spray pumps or boxes are unavailable.
>
> This can delay customer orders, affect delivery commitments, and potentially result in lost sales.
>
> I want the inventory system to alert us before essential materials run out.

**5. Where do we buy our oils, bottles and packaging from, and how many days does each take to arrive?**

> We purchase different materials from different suppliers. Fragrance oils may come from specialized suppliers, while bottles and packaging materials can come from separate vendors.
>
> Their delivery times aren't necessarily the same.
>
> I want to maintain a supplier directory where we can record:
>
> - Supplier name and contact information.
> - Products they provide.
> - Previous purchase orders.
> - Expected delivery time.
> - Payment terms.
>
> For example, if a supplier usually takes three to five days to deliver, the system should help us reorder early rather than waiting until stock is completely finished.
>
> I would need to provide the actual supplier names and delivery timelines.

**6. Are there times of the year when sales jump and stock runs out faster?**

> Yes, fragrance sales can be seasonal.
>
> We should pay particular attention to:
>
> - Eid seasons.
> - Ramadan.
> - Wedding seasons.
> - Winter months.
> - Special promotional campaigns.
> - Major sale events.
>
> During these periods, demand for certain fragrances and gift packaging can increase.
>
> I want to prepare inventory ahead of these periods instead of purchasing everything at the last minute.
>
> It would also be useful to identify which perfumes sell faster, so we can maintain sufficient stock of our best-selling products.

**7. If an assistant could manage our stock for us, what is the one thing it must do well?**

> The most important thing is that it should give us accurate, real-time visibility of our inventory and help us avoid running out of essential products.
>
> We don't want to manually check every fragrance oil, bottle or finished perfume.
>
> We should be able to ask the assistant something and immediately receive a clear answer.
>
> It should also recommend what needs to be reordered, from which supplier, and in what quantity.
>
> And most importantly, it should never place a large purchase order without my approval.

**His final comment:**

> I don't want a complicated inventory system that I have to spend hours learning how to use. I want something simple. If I can communicate with an AI assistant in normal language, check my stock, understand what needs purchasing, and approve orders without going through unnecessary steps, that would genuinely help our business.

**What I took from it:**

- **Covered by the app:** stock in one place; low-stock alerts; a reorder form with supplier and quantity; the PKR 50,000 approval limit, with larger orders approved by Basit or Talha; a supplier directory with past orders; spend and an audit log.
- **Partly covered:** each supplier's lead time is stored, but the reorder point is set by hand; stock movement history is recorded, but there is no best-sellers ranking; perfume production is recorded item by item.
- **Out of scope:** seasonal planning; recipes (a bill of materials); syncing online sales.

## 2. Proposal (one page)

**For:** Mahasit Fragrance · **From:** Muhammad Talha, Forward Deployed Engineer · **Date:** 12 Dec 2026

**The problem.** "We don't always have one centralized place showing the exact available stock," so shortages of oils, bottles, pumps or boxes are found too late: "this can delay customer orders, affect delivery commitments, and potentially result in lost sales." And larger purchases "should require my or Talha's approval."

**What you get.** Stockroom Inventory, used from the Claude or ChatGPT your team already has:

- **See your stock in one message.** "What's running low?" shows a table of every product below its reorder point; "how is the stockroom doing?" shows stock value, low items, open and overdue orders, and orders waiting for approval.
- **Reorder in one step.** "Reorder whatever is low from your bottle supplier" opens a reorder form with suggested quantities. Staff can also build an order over several messages.
- **Spend only what Basit or Talha agrees to.** Orders below your threshold (PKR 50,000 to start, you can change it) go through at once; larger ones need the word ORDER typed, then Basit's or Talha's approval. A manager can't approve their own order; Basit, as owner, can, and it is recorded in the audit log.
- **Nothing forgotten.** Waiting orders are reminded after 1 and 3 days and cancelled after 7; late deliveries are marked overdue.
- **Stock that adds up.** Every sale, delivery, count and adjustment is recorded with who did it, and a delivery can't be counted twice.
- **Your data is yours.** No other business can see it; every change is in an audit log your admin can read.

**Setup (week 1).** I create your company, add your team with their roles, load your suppliers and products, do the first stock count with you, and train your team in one visit.

**Out of scope** (can be quoted separately later):

- More than one warehouse or shop location
- Partial deliveries tracked against the order (a short delivery is recorded as an adjustment)
- Sending orders to suppliers by email or WhatsApp (the app records that an order was sent; you send it as today)
- Sales, invoices, customer accounts or accounting (FBR) integration
- Barcode scanning, and importing a catalog from a spreadsheet
- A separate database for your business (you share secure, separated storage with other clients)
- Company sign-in (single sign-on)
- Seasonal planning (preparing stock ahead of Eid, Ramadan, wedding seasons and sale events)
- Recipes (a bill of materials for each perfume)
- Syncing online sales

**Acceptance.** The app is accepted when the five tests in section 5 pass with your team.

## 3. Price

| | Price | What it covers |
| --- | --- | --- |
| Setup (once) | PKR 30,000 | Company and team setup, loading suppliers and products, first count, one training visit |
| Monthly | PKR 12,000 per company, up to 10 users | The app, hosting, updates, backups and support by WhatsApp in working hours |

**Costs behind it.** Hosting is on Cloudflare (Workers Paid plan, USD 5 a month) and Neon Postgres (usage-based, about USD 3 to 6 a month for production), about USD 10 a month in total, shared by all clients; your team uses its own Claude or ChatGPT plan. The price is set by what the app saves you (stock-outs and double orders), not by hosting costs. Full reasoning in `NOTES.md`, section Price.

**Client's reaction to the price:** _to fill in_

## 4. Live demo notes

Follow the demo script in `NOTES.md`, using their own products if they were loaded, then let them drive.

| What they tried | What happened | Their words |
| --- | --- | --- |
| _to fill in_ | | |
| _to fill in_ | | |
| _to fill in_ | | |

**Feedback:**

- **Liked:** _to fill in_
- **Confusing or missing:** _to fill in_
- **Would they pay for it? At what price?** _to fill in_

**What I will change because of it:** _to fill in_

Also planned: a demo to a software agency owner in Houston, USA, who has a potential client for this app. I will record his view on the price and whether agencies would sell it. Feedback: to fill in after the demo.

## 5. Acceptance tests

Drafted from the interview; Basit confirms or rewrites each in his own words and tries it in the live demo.

| # | Test, in the client's words | Steps they took | Result |
| --- | --- | --- | --- |
| 1 | "I can ask how much of any fragrance oil, perfume base, bottle, pump or box we have, and get a clear answer without anyone checking by hand." | | Result: not yet tried |
| 2 | "The assistant warns me which essential materials are running low before they run out." | | Result: not yet tried |
| 3 | "It recommends what needs to be reordered, from which supplier and in what quantity." | | Result: not yet tried |
| 4 | "A purchase above PKR 50,000 is not placed until I or Talha approve it." | | Result: not yet tried |
| 5 | "I can see a supplier's contact details, delivery time, payment terms and previous orders in one place." | | Result: not yet tried |

**Overall:** Not yet tried.
