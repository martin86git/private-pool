# Private Pool — decisions so far

## Payment approach (approved)

**Option B: charge full price at checkout, refund the difference when the pool unlocks.**

- The shopper checks out normally at full price. A real, paid Shopify order is created, so stock is committed and can't be oversold.
- The pool ID travels as a hidden line-item property (`_private_pool_id`). A webhook validates it against a live pool and tags the order `private-pool` and `pool-<id>`.
- At close:
  - **Unlocked:** refund each order down to the highest tier reached. Preferred method: order edit to add a line-item discount, then refund the balance (shows as a discount in reports). Fallback: plain partial refund. To be verified on the dev store.
  - **Failed, "charge full price":** no money moves.
  - **Failed, "cancel and release":** cancel the order, refund in full, restock.
- Every refund uses Shopify's required idempotency key (`refundCreate` with `@idempotent`, API 2026-04+) and is also logged in our database against the order.
- Pool orders ship only after the pool closes, so "cancel and release" is always possible.

### Why not deferred payment (Option A)
- Shopify's selling-plan / payment-mandate APIs need protected-scope approval, and their terms list **crowdfunding** as an unsupported use. A pool that unlocks at a threshold is close enough to risk refusal.
- Order edits can't discount pre-order lines, and charging less than the balance needs the `amount` field, which is Shopify Plus only. MISHA is not on Plus.
- Charging full price after a failed pool would count as overbilling.

### Store facts
- MISHA: not Shopify Plus; uses Shopify Payments.
- Card fees on the refunded part are accepted.

## Product decisions
- Shopper-facing name: **Private Pool** (renameable per brand in the theme block settings).
- Joined count: shown **from halfway** (setting per pool: from halfway / always / never). The bar always shows.
- Emails: joined, **one** reminder 2 days before close, unlocked, didn't fill.
- Progress indicator: bar and ball, in a brand accent colour set in the theme editor. Button text switches to dark automatically if the colour is light.
- Shoppers can leave a pool before close for a full refund.
- App logo: **D · Water line** (navy `#23415A`) in the admin and App Store.
- Storefront: the water-line logo in the Join button, plus a small grey text-only "Powered by Private Pool" line under it. A theme-editor setting can switch it off. Never in shopper emails.

## Design
The approved screens are in `design/canvas/` (exported from the design canvas).

## Website
- Domain: **joinprivatepool.com**. Audience: brands.
- MISHA may be named in marketing, as a testimonial. Draft quote written at Michelle's request: “We’ve never put MISHA on sale. Private Pool lets our customers earn a better price together — without us ever running a markdown.” — Michelle, MISHA. Michelle to sign off the wording before launch.
- Website colours: muted palettes (default "Bone & Ink"; also "Dusk Pool" and "Clay"), switchable in the design canvas.
- Pricing: free to install, no monthly fee; a per-transaction fee on pool sales. Proposed: 3% of the final pool price, nothing on cancelled/refunded orders. Not final.
- Sign-ups and contact: join@ address (domain to confirm).

## AI roadmap (approved in principle, built after the basic app works)
Ground rule: the AI suggests, drafts and forecasts. Money only ever moves through the tested pool engine. Every AI action is logged and can be undone; anything outside the brand's limits waits in an approval queue.

1. **Simulate a pool before it opens** (first). Chance of filling, likely joiners, expected revenue and better alternatives, from product views, add-to-cart, similar pieces' sales, season and past pools. Shows its confidence (low until there are past pools). Design: `Admin-Simulate`.
2. **Live forecast + autopilot.** Re-forecast hourly; ranked fixes (invite viewers, extend, add a tier). Autopilot acts only within limits the brand sets (e.g. invites once per pool, extend up to 3 days; discounts never). Design: `Admin-Forecast`.
3. **Pools that decide what gets made.** Pre-production pools; fill results turn into a production plan by colour and size.
4. **Smart invites.** Pick likely joiners (wishlisted, viewed twice, bought similar) and draft invites; send via the brand's email tool if connected.
5. **Run it by asking.** Create and check pools in plain English from Claude or Shopify's assistant, with the same approval step.
6. **Cross-brand learning.** Anonymised results across brands give new brands good starting settings. Public-app stage.
