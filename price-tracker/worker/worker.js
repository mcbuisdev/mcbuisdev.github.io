// Price Tracker backend (Cloudflare Worker). No dependencies, so it can be
// pasted straight into the Cloudflare dashboard editor.
//
//   GET /price?url=<product page>            -> { title, price, listPrice, currency, inStock, from }
//   GET /search?q=<name>&currency=&near=     -> { offers: [{ store, title, price, listPrice, url, delivery }] }
//
// Secrets: ACCESS_KEY  (a password you make up; the page must send it)
//          SERPAPI_KEY (from serpapi.com; only needed for /search)

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'x-access-key',
  'access-control-allow-methods': 'GET, OPTIONS',
};
const MAX_BYTES = 3_000_000;
const COUNTRY = { USD: 'us', GBP: 'uk', CAD: 'ca', AUD: 'au' };

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (!env.ACCESS_KEY) return json({ error: 'The Worker has no ACCESS_KEY secret yet.' }, 500);
    if (request.headers.get('x-access-key') !== env.ACCESS_KEY) return json({ error: 'Wrong access key.' }, 401);

    const { pathname, searchParams } = new URL(request.url);
    try {
      if (pathname === '/price') return json(await getPrice(searchParams.get('url')));
      if (pathname === '/search') {
        return json(await search(
          searchParams.get('q'), searchParams.get('currency') || 'USD',
          Number(searchParams.get('near')) || null, env.SERPAPI_KEY));
      }
      if (pathname === '/') return json({ ok: true, search: Boolean(env.SERPAPI_KEY) });
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      if (e instanceof UserError) return json({ error: e.message }, e.status);
      console.error(e.name); // the message could contain the SerpApi URL and key
      return json({ error: e.name === 'TimeoutError' ? 'The site took too long to answer.' : 'Could not reach the site.' }, 502);
    }
  },
};

class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// ── Reading a product page ──────────────────────────────────────────────────

function productUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new UserError('That is not a valid URL.'); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || /^[\d.]+$|^\[/.test(u.hostname)) {
    throw new UserError('That is not a web address of a store.');
  }
  return u;
}

async function getPrice(raw) {
  const url = productUrl(raw);
  const res = await fetch(url.href, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; PersonalPriceTracker/1.0)',
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    // Still say where the link led: short links hide the store and product name.
    return { price: null, finalUrl: res.url || url.href, reason: `The store refused the request (${res.status}).` };
  }
  const landed = new URL(res.url || url.href);
  if (/(^|\.)amazon\./.test(landed.hostname)) {
    // These pages run to 2 MB. Stopping soon after the price and title keeps the Worker
    // inside Cloudflare's free CPU limit (10 ms per request).
    const html = await readCapped(res, ['id="corePrice', 'id="productTitle"']);
    return { ...amazon(html, landed.hostname), finalUrl: landed.href };
  }
  const html = await readCapped(res);
  const result = { ...extract(html, landed.href), finalUrl: landed.href };

  // Shopify stores publish the "compare at" price in a small JSON file.
  const handle = landed.pathname.match(/^(.*\/products\/[^/]+)/)?.[1];
  if (handle && html.includes('cdn.shopify.com')) {
    try {
      const r = await fetch(landed.origin + handle.replace(/\.js$/, '') + '.js', { signal: AbortSignal.timeout(8_000) });
      if (r.ok) Object.assign(result, shopify(await r.json(), landed.searchParams.get('variant')));
    } catch { /* keep what the page said */ }
  }
  return result;
}

// With `markers`, stop 100 KB after all of them have appeared.
async function readCapped(res, markers) {
  let missing = markers;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = '', size = 0, limit = MAX_BYTES;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.length;
    const text = decoder.decode(value, { stream: true });
    out += text;
    if (missing?.length) {
      missing = missing.filter(m => !text.includes(m));
      if (!missing.length) limit = Math.min(MAX_BYTES, size + 100_000);
    }
  }
  await reader.cancel();
  return out;
}

export function shopify(product, variantId) {
  const variants = product.variants || [];
  const v = variants.find(x => String(x.id) === variantId) || variants.find(x => x.available) || variants[0];
  if (!v) return {};
  return {
    title: product.title, price: v.price / 100,
    listPrice: v.compare_at_price > v.price ? v.compare_at_price / 100 : null,
    inStock: v.available, from: false,
  };
}

// Amazon has no JSON-LD. Read only the main price box, never the prices of
// related products. With no price box (robot check, unavailable) report nothing.
const AMAZON_CURRENCY = { com: 'USD', 'co.uk': 'GBP', ca: 'CAD', 'com.au': 'AUD', de: 'EUR', fr: 'EUR', it: 'EUR', es: 'EUR' };
export function amazon(html, hostname) {
  const title = html.match(/id="productTitle"[^>]*>([^<]+)/)?.[1];
  const start = html.search(/id="corePrice(?:Display_desktop|Display_mobile|_desktop|_mobile|)_feature_div"/);
  const box = start < 0 ? '' : html.slice(start, start + 8000);
  const whole = box.match(/class="a-price-whole">([\d.,]+)/)?.[1]?.replace(/[.,]/g, '');
  const cents = box.match(/class="a-price-fraction">(\d+)/)?.[1] || '00';
  const was = toNumber(box.match(/basisPrice[\s\S]{0,400}?class="a-offscreen">([^<]+)/)?.[1]);
  const price = whole ? toNumber(`${whole}.${cents}`) : null;
  return {
    title: title ? decode(title).trim() : null,
    price, listPrice: price && was > price ? was : null,
    currency: AMAZON_CURRENCY[hostname.split('amazon.')[1]] || null,
    inStock: price ? true : null, from: false,
  };
}

export function extract(html, pageUrl) {
  const metas = readMetas(html);
  const title = metas['og:title'] || decode(html.match(/<title[^>]*>([^<]*)/i)?.[1] || '').trim() || null;
  const found = fromJsonLd(html, pageUrl) || {};

  const price = found.price
    ?? toNumber(metas['product:sale_price:amount'] ?? metas['product:price:amount'] ?? metas['og:price:amount'] ?? metas['price']);
  const list = found.listPrice
    ?? toNumber(metas['product:original_price:amount'] ?? metas['og:price:standard_amount']
      ?? (metas['product:sale_price:amount'] ? metas['product:price:amount'] : null));

  return {
    title: found.title || title,
    price,
    listPrice: price && list > price ? list : null,
    currency: found.currency || metas['product:price:currency'] || metas['og:price:currency'] || metas['pricecurrency'] || null,
    inStock: found.inStock ?? null,
    from: found.from || false,
  };
}

function readMetas(html) {
  const out = {};
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
    const key = attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop');
    const value = attr(tag, 'content');
    if (key && value && !(key.toLowerCase() in out)) out[key.toLowerCase()] = value.trim();
  }
  return out;
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decode(m[1] ?? m[2] ?? m[3]) : null;
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
function decode(s) {
  return s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

export function toNumber(v) {
  if (typeof v === 'number') return v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.replace(/[^\d.,]/g, '').replace(/^[.,]+|[.,]+$/g, '');
  const dot = s.lastIndexOf('.'), comma = s.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) {
    s = dot > comma ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else if (comma >= 0) {
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  const n = Number(s);
  return n > 0 ? n : null;
}

// Stores describe products to search engines in schema.org JSON-LD blocks.
function fromJsonLd(html, pageUrl) {
  const products = [];
  for (const [, body] of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(body.replace(/[\u0000-\u001f]+/g, ' ')); } catch { continue; }
    collect(data, products);
  }
  const priced = products.map(p => ({ product: p, offers: offersOf(p) })).filter(p => p.offers.length);
  const chosen = priced.find(p => p.product.url && samePage(p.product.url, pageUrl)) || priced[0];
  if (!chosen) return null;

  const { product, offers } = chosen;
  const exact = offers.find(o => o.url && sameUrl(o.url, pageUrl));
  const cheapest = offers.reduce((a, b) => (b.price < a.price ? b : a));
  const offer = exact || cheapest;
  return {
    ...offer,
    title: typeof product.name === 'string' ? decode(product.name).trim() : null,
    from: offer.from || (!exact && offers.some(o => o.price !== offer.price)),
  };
}

const list = x => (x == null ? [] : Array.isArray(x) ? x : [x]);
const isType = (node, ...types) => list(node['@type']).some(t => types.includes(String(t).replace(/^.*\//, '')));

function collect(node, out) {
  for (const n of list(node)) {
    if (!n || typeof n !== 'object') continue;
    if (isType(n, 'Product', 'ProductGroup', 'IndividualProduct', 'ProductModel')) out.push(n);
    else { collect(n['@graph'], out); collect(n.mainEntity, out); }
  }
}

function offersOf(product) {
  const raw = [
    ...list(product.offers),
    ...list(product.hasVariant).flatMap(v => list(v?.offers).map(o => ({ url: v.url, ...o }))),
  ].filter(o => o && typeof o === 'object');

  return raw.flatMap(o => {
    if (isType(o, 'AggregateOffer') && o.lowPrice == null && o.offers) return list(o.offers);
    return [o];
  }).map(o => {
    const specs = list(o.priceSpecification).filter(s => s && typeof s === 'object');
    const isList = s => /ListPrice|StrikethroughPrice|SRP|MSRP/i.test(String(s.priceType || ''));
    const sale = specs.find(s => !isList(s) && toNumber(s.price));
    const aggregate = o.price == null && o.lowPrice != null;
    return {
      url: typeof o.url === 'string' ? o.url : null,
      price: toNumber(o.price) ?? toNumber(o.lowPrice) ?? toNumber(sale?.price),
      listPrice: toNumber(specs.find(isList)?.price),
      currency: o.priceCurrency || specs[0]?.priceCurrency || null,
      inStock: o.availability ? !/OutOfStock|SoldOut|Discontinued/i.test(String(o.availability)) : null,
      from: aggregate && toNumber(o.highPrice) !== toNumber(o.lowPrice),
    };
  }).filter(o => o.price);
}

function sameUrl(a, b) {
  try {
    const x = new URL(a, b), y = new URL(b);
    return x.pathname === y.pathname && [...x.searchParams].every(([k, v]) => y.searchParams.get(k) === v);
  } catch { return false; }
}
function samePage(a, b) {
  try { return new URL(a, b).pathname === new URL(b).pathname; } catch { return false; }
}

// ── Finding the same product at other stores ────────────────────────────────

async function search(q, currency, near, key) {
  if (!q?.trim()) throw new UserError('Nothing to search for.');
  if (!key) throw new UserError('Store comparison needs a SERPAPI_KEY secret on the Worker.', 501);
  if (!COUNTRY[currency]) throw new UserError(`Store comparison does not support ${currency} yet.`);

  const query = cleanName(q);
  const params = new URLSearchParams({ engine: 'google_shopping', q: query, gl: COUNTRY[currency], hl: 'en', api_key: key });
  const res = await fetch('https://serpapi.com/search.json?' + params, { signal: AbortSignal.timeout(30_000) });
  if (res.status === 401) throw new UserError('SerpApi rejected the SERPAPI_KEY.', 502);
  if (res.status === 429) throw new UserError('Your SerpApi search allowance is used up for now.', 502);
  if (!res.ok) throw new UserError('The shopping search failed.', 502);
  const data = await res.json();
  return { offers: matchOffers(query, data.shopping_results || [], near) };
}

// "Sony WH-1000XM5 Headphones, Black | Best Buy" -> drop the store name.
export function cleanName(name) {
  return name.split(/\s[|–—]\s/)[0].replace(/\s+/g, ' ').trim().slice(0, 120);
}

const words = s => s.toLowerCase().replace(/['’]/g, '').replace(/(\w)-(?=\w)/g, '$1').match(/[\p{L}\d]+(?:\.\d+)?/gu) || [];
const FILLER = new Set(['the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'by', 'to', 'new']);
const DIFFERENT = ['case', 'cover', 'charger', 'replacement', 'skin', 'protector', 'strap', 'compatible', 'parts',
  'used', 'refurbished', 'renewed', 'preowned', 'restored'];

// Shopping search returns lookalikes. Keep only listings that share most of the
// name, every number/model code in it, and aren't accessories or second-hand.
export function matchOffers(query, results, near) {
  const wanted = [...new Set(words(query))].filter(w => !FILLER.has(w));
  const codes = wanted.filter(w => /\d/.test(w));
  const best = new Map();
  for (const r of results) {
    const price = toNumber(r.extracted_price);
    const url = r.link || r.product_link;
    if (!price || !r.source || !r.title || !url || r.second_hand_condition) continue;
    if (near && price < near * 0.3) continue;
    const have = new Set(words(r.title));
    if (!codes.every(c => have.has(c))) continue;
    if (wanted.filter(w => have.has(w)).length < wanted.length * 0.6) continue;
    if (DIFFERENT.some(w => have.has(w) && !wanted.includes(w))) continue;
    if (best.get(r.source)?.price <= price) continue;
    const was = toNumber(r.extracted_old_price);
    best.set(r.source, { store: r.source, title: r.title, price, listPrice: was > price ? was : null, url, delivery: r.delivery || null });
  }
  return [...best.values()].sort((a, b) => a.price - b.price).slice(0, 8);
}
