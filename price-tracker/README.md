# Price Tracker

Add product links (or just product names). Every time you open the app it re-checks each price, shows whether
it is discounted, and lists cheaper matches at other stores.

- `index.html`: the app. Your list is saved in the browser on that device.
- `worker/`: a small Cloudflare Worker that reads store pages and searches Google Shopping (through SerpApi).
  Browsers block web pages from reading other sites, so the app can't do this alone.

## Setup

1. **SerpApi key** (for comparing stores): sign up at [serpapi.com](https://serpapi.com) and copy your API key.
   Check the [current free allowance](https://serpapi.com/pricing). You can skip this and still track links whose
   store pages can be read.
2. **Deploy the Worker**, either way:
   - *Dashboard:* in [Cloudflare](https://dash.cloudflare.com), create a Worker from the Hello World template, open its
     code editor, replace everything with [`worker/worker.js`](worker/worker.js), and deploy. Then in the Worker's
     settings add two **secrets**: `ACCESS_KEY` (a long password you make up) and `SERPAPI_KEY`.
   - *Terminal:* from `price-tracker/worker`:
     ```
     npx wrangler deploy
     npx wrangler secret put ACCESS_KEY
     npx wrangler secret put SERPAPI_KEY
     ```
3. Open the app and enter the Worker address and the access key. Do this once per device.

Never commit either key. This repository is public.

## How it decides

- **On sale**: the store itself publishes a higher regular price.
- **Down / Up**: compared with the first price recorded after you added the item.
- **Other stores**: matched by name. Listings missing a number or model code from the name are dropped, as are
  used items and accessories. Always check it is the same product. Use *Rename* if the matches are poor.

## Limits

- Some big stores (Walmart, for example, and sometimes Amazon) block automated reads. The app then uses that store's Google Shopping
  listing if there is one, and otherwise says it couldn't update.
- Store searches use your SerpApi allowance. One runs when you add an item and when you press *Search stores again*.
  Items tracked by name, and links whose store blocks reads, also search again at most once a day when you open the app.
- Store comparison supports USD, GBP, CAD and AUD.

## Tests

`cd worker && npm test`
