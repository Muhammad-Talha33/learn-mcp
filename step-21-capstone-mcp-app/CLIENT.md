# Stockroom Inventory: client validation

This file records Stockroom Inventory being tried by a real small business, or a classmate playing one. **Everything the client says goes in their own words, after the conversation.** The sections marked _to fill in_ are left empty on purpose: they must not be guessed. The proposal and price are mine, written before the demo, and are updated if the client's answers change them.

- **Client:** _business name, what they sell, city_ (_real business_ or _classmate playing one: name_)
- **Person interviewed:** _name and role_ (owner, stock keeper, purchasing manager)
- **Interview date:** _date_ · **Demo date:** _date_

## 1. Discovery notes (30-minute interview)

Questions to ask, in order. Write their answers as close to their words as you can.

| # | Question | Their answer |
| --- | --- | --- |
| 1 | How do you know today how much of each product you have? Where is it written down? | _to fill in_ |
| 2 | How many products (SKUs) and suppliers do you have? | _to fill in_ |
| 3 | Who counts stock, and how often? | _to fill in_ |
| 4 | How do you decide when to reorder, and how much? | _to fill in_ |
| 5 | Who places orders with suppliers, and how (phone, WhatsApp, visit)? | _to fill in_ |
| 6 | Does anyone have to agree before an order is placed? Above what amount? | _to fill in_ |
| 7 | When did you last run out of something that was selling? What did it cost you? | _to fill in_ |
| 8 | How do you check that a delivery matches what you ordered? What happens with a short delivery? | _to fill in_ |
| 9 | How many people would use it, and do they already use ChatGPT or Claude? On phone or computer? | _to fill in_ |
| 10 | What would make this worth paying for every month? | _to fill in_ |

**What I took from it:** _to fill in: the two or three problems that matter most to them, and anything that changes the design (for example a different threshold, partial deliveries, more than one location)._

## 2. Proposal (one page)

**For:** _business name_ · **From:** Muhammad Talha, Forward Deployed Engineer · **Date:** _date_

**The problem.** _One or two sentences in the client's terms, from the discovery notes._

**What you get.** Stockroom Inventory, used from the Claude or ChatGPT your team already has:

- **See your stock in one message.** "What's running low?" shows a table of every product below its reorder point; "how is the stockroom doing?" shows stock value, low items, open and overdue orders, and orders waiting for approval.
- **Reorder in one step.** "Reorder whatever is low from Indus Foods" opens a reorder form with suggested quantities. Staff can also build an order over several messages.
- **Spend only what a manager agrees to.** Orders below your threshold (PKR 50,000 to start, you can change it) go through at once; larger ones need the word ORDER typed, then a manager's approval. A manager can't approve their own order.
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

## 5. Acceptance tests

Agree five tests **in the client's own words** before they try the app, then mark each one after they try it themselves. The examples show the kind of test; replace them with theirs.

| # | Test, in the client's words | Steps they took | Result |
| --- | --- | --- | --- |
| 1 | _e.g. "I can see which items are about to run out without opening the register."_ | | _passed or failed_ |
| 2 | _e.g. "My stock keeper can't place a big order without me agreeing."_ | | _passed or failed_ |
| 3 | _e.g. "When the oil delivery comes, the stock goes up by what arrived, once."_ | | _passed or failed_ |
| 4 | _e.g. "I can reorder from one supplier in one message."_ | | _passed or failed_ |
| 5 | _e.g. "Nobody from another shop can see my prices or suppliers."_ | | _passed or failed_ |

**Overall:** _passed / passed with changes / failed_, and what happens next (_signed, trial month, changes first, declined_).
