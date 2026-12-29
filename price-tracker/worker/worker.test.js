import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { extract, toNumber, matchOffers, cleanName, shopify, amazon } from './worker.js';

const ld = o => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const page = 'https://shop.example/p/1?color=red';

test('parses price formats', () => {
  const cases = [['$1,299.00', 1299], ['1.299,00 €', 1299], ['19,99', 19.99], ['1,299', 1299], [5, 5], ['Free', null], [null, null]];
  for (const [input, want] of cases) assert.equal(toNumber(input), want, String(input));
});

test('reads JSON-LD price and list price', () => {
  const r = extract(ld({ '@graph': [{ '@type': 'Product', name: 'Mug &amp; Lid', offers: {
    '@type': 'Offer', price: '15.00', priceCurrency: 'USD', availability: 'https://schema.org/OutOfStock',
    priceSpecification: { priceType: 'https://schema.org/ListPrice', price: 20 } } }] }), page);
  assert.deepEqual(r, { title: 'Mug & Lid', price: 15, listPrice: 20, currency: 'USD', inStock: false, from: false });
});

test('picks the variant in the URL, otherwise "from" the cheapest', () => {
  const html = ld({ '@type': 'ProductGroup', name: 'Shirt', hasVariant: ['red', 'blue'].map((c, i) => ({
    '@type': 'Product', url: `/p/1?color=${c}`, offers: { price: 30 - i * 10, priceCurrency: 'USD' } })) });
  assert.equal(extract(html, page).price, 30);
  const any = extract(html, 'https://shop.example/p/1');
  assert.equal(any.price, 20);
  assert.equal(any.from, true);
});

test('a price range is not a discount', () => {
  const r = extract(ld({ '@type': 'Product', name: 'X', offers: { '@type': 'AggregateOffer', lowPrice: 10, highPrice: 50 } }), page);
  assert.equal(r.price, 10);
  assert.equal(r.listPrice, null);
  assert.equal(r.from, true);
});

test('falls back to meta tags; survives broken JSON-LD', () => {
  const r = extract(`<title>T</title><script type="application/ld+json">{oops</script>
    <meta property="product:price:amount" content="40"><meta content='30' property='product:sale_price:amount'>
    <meta property="product:price:currency" content="GBP">`, page);
  assert.deepEqual([r.title, r.price, r.listPrice, r.currency], ['T', 30, 40, 'GBP']);
  assert.equal(extract('<title>Robot check</title>', page).price, null);
});

test('shopify compare-at price for the chosen variant', () => {
  const p = { title: 'Bag', variants: [{ id: 1, price: 1000, available: true }, { id: 2, price: 2000, compare_at_price: 2500, available: true }] };
  assert.equal(shopify(p, '2').listPrice, 25);
  assert.equal(shopify(p, null).price, 10);
});

test('matching drops accessories, other models, used and too-cheap listings', () => {
  const l = (source, title, extracted_price, x = {}) => ({ source, title, extracted_price, product_link: 'https://g.example', ...x });
  const offers = matchOffers(cleanName('Sony WH-1000XM5 Wireless Headphones | Best Buy'), [
    l('A', 'Sony WH-1000XM5 Wireless Headphones Black', 300),
    l('B', 'Sony WH1000XM5 Headphones', 280, { extracted_old_price: 400 }),
    l('C', 'Sony WH-1000XM4 Wireless Headphones', 200),
    l('D', 'Case for Sony WH-1000XM5 Wireless Headphones', 150),
    l('E', 'Sony WH-1000XM5 Wireless Headphones', 190, { second_hand_condition: 'used' }),
    l('F', 'Sony WH-1000XM5 Wireless Headphones', 9),
    l('A', 'Sony WH-1000XM5 Wireless Headphones', 290),
  ], 320);
  assert.deepEqual(offers.map(o => [o.store, o.price, o.listPrice]), [['B', 280, 400], ['A', 290, null]]);
});

test('requests need the key; upstream failures are clean and leak nothing', async t => {
  const env = { ACCESS_KEY: 'k', SERPAPI_KEY: 'SECRET' };
  const call = (path, key = 'k', e = env) => worker.fetch(new Request('https://w.example' + path, { headers: { 'x-access-key': key } }), e);
  assert.equal((await call('/', 'bad')).status, 401);
  assert.equal((await call('/', '', {})).status, 500);
  assert.equal((await call('/price?url=http://127.0.0.1/')).status, 400);
  assert.equal((await call('/price?url=file:///etc/passwd')).status, 400);

  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async u => { throw new Error('failed ' + u); });
  const r = await call('/search?q=mug');
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes('SECRET'));

  globalThis.fetch.mock.mockImplementation(async () => new Response(ld({ '@type': 'Product', name: 'Mug', offers: { price: 5 } })));
  assert.equal((await (await call('/price?url=' + encodeURIComponent(page))).json()).price, 5);
});

test('amazon: main price box only', () => {
  const html = `<span class="a-price-whole">5</span><span id="productTitle"> Acme Mug </span>
    <div id="corePriceDisplay_desktop_feature_div"><span class="a-price-whole">1,024<span class="a-price-decimal">.</span></span>
    <span class="a-price-fraction">50</span><span class="basisPrice">List: <span class="a-offscreen">$1,300.00</span></span></div>`;
  const r = amazon(html, 'www.amazon.com');
  assert.deepEqual([r.title, r.price, r.listPrice, r.currency], ['Acme Mug', 1024.5, 1300, 'USD']);
  assert.equal(amazon('<span class="a-price-whole">5</span>', 'www.amazon.com').price, null);
});

test('a blocked short link still reports where it led', async t => {
  const res = new Response('', { status: 503 });
  Object.defineProperty(res, 'url', { value: 'https://www.amazon.com/Acme-Mug/dp/B0' });
  t.mock.method(globalThis, 'fetch', async () => res);
  const r = await worker.fetch(new Request('https://w.example/price?url=https://a.co/d/x', { headers: { 'x-access-key': 'k' } }), { ACCESS_KEY: 'k' });
  const body = await r.json();
  assert.equal(body.finalUrl, 'https://www.amazon.com/Acme-Mug/dp/B0');
  assert.match(body.reason, /503/);
});

test('amazon pages: stops reading early but keeps title and price', async t => {
  const chunks = ['<div id="corePrice_feature_div"><span class="a-price-whole">39<', 'span class="a-price-fraction">54</span></div>',
    '<span id="productTitle"> Book </span>', ...Array(100).fill('x'.repeat(20_000))];
  let read = 0;
  const res = new Response(new ReadableStream({ pull(c) { read < chunks.length ? c.enqueue(new TextEncoder().encode(chunks[read++])) : c.close(); } }));
  Object.defineProperty(res, 'url', { value: 'https://www.amazon.com/dp/1' });
  t.mock.method(globalThis, 'fetch', async () => res);
  const r = await worker.fetch(new Request('https://w.example/price?url=https://a.co/d/x', { headers: { 'x-access-key': 'k' } }), { ACCESS_KEY: 'k' });
  const body = await r.json();
  assert.deepEqual([body.title, body.price], ['Book', 39.54]);
  assert.ok(read < 20, `read ${read} chunks`);
});
