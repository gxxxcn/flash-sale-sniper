# flash-sale-sniper

A generic Tampermonkey userscript template for flash-sale / limited-stock
drops: it hooks the shop's own page traffic, preflights the order
endpoints, retries add-to-cart at a steady pace, and auto-checkouts to the
invoice page. Fill in the `SITE` block for your target site before use —
out of the box it points at `SHOP.EXAMPLE.COM` and does nothing real.

## How it works

1. **Hook the page.** At `document-start` it wraps `fetch` /
   `XMLHttpRequest`, so the shop's own identity, product-template, price
   and cart responses are captured and reused instead of being re-fetched.
2. **Preflight.** It resolves the customer id, product id and valid
   config-option values once, before the sale starts.
3. **Snipe.** One round at a time (default 2500 ms + jitter), it calls
   the add-to-cart / create-order endpoint until it succeeds.
4. **Checkout.** On a hit it immediately calls checkout, saves the
   pending cart to `localStorage` (survives refresh/crash), and jumps to
   the invoice page. **It never pays** — payment is always yours, on the
   invoice page.

Rate limiting is handled with exponential backoff on 429/1015, a hard stop
on Cloudflare 1020 / "Access denied", and a watchdog that resumes an
unfinished checkout every 2 minutes.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) in your browser.
2. Open `flash-sale-sniper.user.js` (raw) and click **Install**.
3. Open the script's settings panel on the shop page and fill in your
   account email/password (stored only in your browser's localStorage,
   used only for re-login on 401) and the sale parameters.

## Adapting it to a site

Open the shop, do one manual checkout with **DevTools → Network** open,
and copy from the recorded requests:

- `apiBase`, `mePath`, `productPath`, `pricePath`, `cartPath`,
  `checkoutPath`, `loginUrl` — the endpoints the page actually calls.
- `readCustomerId` / `readProductId` / `readCartId` / `readInvoice` —
  how to pull the ids out of each response.
- `orderBody` / `checkoutBody` — the exact request bodies of a real
  manual order, copied byte-for-byte from DevTools (config options,
  activity id, coupon ids, …).
- `invoiceUrl` — where to land after a successful checkout.

Start from a site whose checkout is a plain JSON API (WHMCS/Medusa-style
stores are a good fit). See `docs/raksmart-v2.6.md` for a worked
reverse-engineering walkthrough of one such store: interface list,
request bodies, error self-repair, and Cloudflare behaviour.

## Safety

- `autoPay` is hard-coded `false`. The script stops at the invoice page.
- It only ever acts in your own logged-in browser session, with your own
  account. It does not bypass login, CAPTCHA, or payment.
- One window = one account session. Opening many windows against the same
  account only gets you rate-limited faster.
- Respect the shop's terms of service. If a site blocks automation,
  don't use it there.

## License

MIT — see `LICENSE`.
