import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createShopRuntime } from './fixtures/shop-runtime.mjs';

const runtime = await createShopRuntime();
const origin = 'https://botgo.test';
const call = (path, cookie, body, requestOrigin = origin) => runtime.pagesFetch(new Request(origin + '/api' + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: {
    ...(cookie ? { cookie } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json', origin: requestOrigin }),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}));
async function login(email) {
  assert.equal((await call('/auth/request-login-code', null, { email })).status, 202);
  const response = await call('/auth/login', null, { email, code: runtime.codes.get(email) });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';')[0];
}
const balance = () => runtime.db.prepare("SELECT credit_balance FROM accounts WHERE id = 'fixture-a'").get().credit_balance;
const payload = (productId = 'FIXTURE-PLUS', amountCents = 14000) => ({ productId, amountCents, actionId: crypto.randomUUID(), accepted: true });
const created = async response => (await response.json()).order;

try {
  // 1. Config, catalog, auth & alerts
  assert.equal((await call('/shop/config')).status, 200);
  const catalogResponse = await call('/shop/catalog');
  assert.equal(catalogResponse.status, 200);
  const { products } = await catalogResponse.json();
  assert.deepEqual(products.map(p => [p.name, p.priceCents]), [
    ['ChatGPT Plus', 14000], ['ChatGPT Pro 10×', 70000], ['ChatGPT Pro 20×', 140000],
    ['ChatGPT Pro 50×', 350000], ['ChatGPT Pro 99×', null], ['ChatGPT Go', 5600],
  ]);
  assert.equal(products[1].id, 'FIXTURE-PRO-ALT');
  assert.equal(products[1].available, true);
  assert.equal(products[2].available, false);
  assert.equal(products[4].available, false);
  assert.deepEqual(Object.keys(products[0]).sort(), ['available', 'id', 'name', 'priceCents', 'stock', 'tier']);
  assert.equal((await call('/shop/orders')).status, 401);
  assert.equal((await call('/shop/cards/check', null, { code: 'NCGPT-FIXTURE-1' })).status, 401);

  const buyer = await login('a@example.invalid');
  const admin = await login('b@example.invalid');
  assert.match(runtime.emails[0].html, /邮箱验证码/);
  assert.match(runtime.emails[0].html, new RegExp(runtime.codes.get('a@example.invalid')));
  runtime.env.ADMIN_EMAIL = 'b@example.invalid';
  runtime.upstream.catalogOffline = true;
  const failures = await Promise.all([call('/shop/catalog'), call('/shop/catalog')]);
  for (const failure of failures) {
    assert.equal(failure.status, 503);
    assert.equal((await failure.json()).support, true);
  }
  await runtime.settle();
  assert.equal(runtime.emails.length, 3);
  assert.equal(runtime.emails[2].recipient, 'b@example.invalid');
  assert.match(runtime.emails[2].html, /商品目录读取异常/);
  assert.doesNotMatch(runtime.emails[2].text, /raw upstream|fixture-yunshu|a@example/);
  runtime.upstream.catalogOffline = false;
  assert.equal((await call('/admin/shop/orders', buyer)).status, 403);
  assert.equal((await call('/shop/orders', buyer, payload(), 'https://outside.invalid')).status, 403);
  assert.equal((await call('/shop/orders', buyer, { ...payload(), accepted: false })).status, 400);

  // 2. Balance reservation & pre-checkout stock/quote guards
  runtime.db.exec("UPDATE accounts SET credit_balance = 14100, credit_remainder_micros = 25, billing_reserved_micros = 1010000 WHERE id = 'fixture-a'");
  assert.equal((await (await call('/shop/orders', buyer)).json()).availableCents, 13999);
  const insufficient = await call('/shop/orders', buyer, payload());
  assert.equal(insufficient.status, 402);
  assert.equal((await insufficient.json()).support, undefined);
  await runtime.settle();
  assert.equal(runtime.emails.length, 3);
  assert.equal(balance(), 14100);
  runtime.db.exec("UPDATE accounts SET credit_balance = 14000, billing_reserved_micros = 0 WHERE id = 'fixture-a'");
  assert.equal((await call('/shop/orders', buyer, payload('FIXTURE-PLUS', 1))).status, 409);
  assert.equal((await call('/shop/orders', buyer, payload('FIXTURE-PLUS', 11900))).status, 409);
  runtime.upstream.stock['FIXTURE-PLUS'] = '0';
  const stockout = await call('/shop/orders', buyer, payload());
  assert.equal(stockout.status, 409);
  assert.equal((await stockout.json()).support, true);
  runtime.upstream.stock['FIXTURE-PLUS'] = '20';
  runtime.upstream.prices['FIXTURE-PLUS'] = '140.01';
  assert.equal((await call('/shop/orders', buyer, payload())).status, 409);
  runtime.upstream.prices['FIXTURE-PLUS'] = '107.90';
  assert.equal(balance(), 14000);

  // 3. Automated instant checkout & instant card delivery
  const input = payload();
  const attempts = await Promise.all([call('/shop/orders', buyer, input), call('/shop/orders', buyer, input)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 201]);
  assert.equal(runtime.upstream.orderRequests.length, 1, 'concurrent duplicate actionId must only invoke upstream /order once');
  const winnerResponse = attempts.find(response => response.status === 201);
  const order = await created(winnerResponse);
  assert.equal(order.state, 'delivered');
  assert.equal(order.productName, 'ChatGPT Plus');
  assert.equal(balance(), 0);
  assert.equal(runtime.db.prepare("SELECT credit_remainder_micros FROM accounts WHERE id = 'fixture-a'").get().credit_remainder_micros, 25);

  // Sequential replay with same actionId returns identical delivered order without calling /order again
  const replayRes = await call('/shop/orders', buyer, input);
  assert.equal(replayRes.status, 200);
  assert.deepEqual(await created(replayRes), order);
  assert.equal(runtime.upstream.orderRequests.length, 1);
  assert.equal((await call('/shop/orders', buyer, { ...input, productId: 'FIXTURE-GO' })).status, 409);

  // Buyer can immediately view decrypted card; admin cannot; orders endpoints never leak card or ciphertext
  const cardPath = '/shop/orders/' + order.id + '/card';
  assert.equal((await call(cardPath, admin)).status, 404);
  const card = await call(cardPath, buyer);
  assert.equal(card.status, 200);
  assert.match(card.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await card.json(), { code: 'NCGPT-AUTO-1' });
  const stored = runtime.db.prepare('SELECT handled_by, upstream_request_no, supplier_order, card_ciphertext, card_fingerprint FROM shop_orders WHERE id = ?').get(order.id);
  assert.equal(stored.handled_by, null, 'auto-delivered order must not require an admin account');
  assert.equal(stored.upstream_request_no, 'botgo-' + order.id);
  assert.equal(stored.supplier_order, 'YS-TRADE-0001');
  assert.equal(stored.card_fingerprint.length, 64);
  assert.notEqual(stored.card_ciphertext, 'NCGPT-AUTO-1');

  const buyerOrders = await (await call('/shop/orders', buyer)).json();
  const staffOrders = await (await call('/admin/shop/orders', admin)).json();
  assert.equal(buyerOrders.orders[0].productName, 'ChatGPT Plus');
  assert.equal(staffOrders.orders[0].productName, 'ChatGPT Plus · 菲律宾区');
  assert.equal(staffOrders.supplierBalanceCents, 50050);
  assert.match(staffOrders.supplierPortalUrl || '', /^https:\/\//);
  assert.equal(fs.readFileSync('shop.html', 'utf8').includes('yunshutoken'), false, 'public shop HTML must not expose supplier domain');
  assert.doesNotMatch(JSON.stringify(buyerOrders), /NCGPT-|fingerprint|ciphertext/);
  assert.doesNotMatch(JSON.stringify(staffOrders), /NCGPT-|fingerprint|ciphertext/);
  assert.equal((await call('/admin/shop/orders/' + order.id + '/refund', admin, { confirmed: true })).status, 409);

  // 4. Choice A: Definite upstream rejections auto-refund BotGo balance immediately & alert admin
  runtime.db.exec("UPDATE accounts SET credit_balance = 5600 WHERE id = 'fixture-a'");
  runtime.upstream.orderMode = 'insufficient_balance';
  const balFail = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(balFail.status, 503);
  const balFailBody = await balFail.json();
  assert.equal(balFailBody.refunded, true);
  assert.equal(balFailBody.support, true);
  assert.equal(balFailBody.order.state, 'refunded');
  assert.equal(balance(), 5600, 'balance must be atomically refunded when upstream balance is insufficient');
  await runtime.settle();
  assert.match(runtime.emails.at(-1).html, /上游商城余额不足/);

  runtime.upstream.orderMode = 'scope_denied';
  const permFail = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(permFail.status, 503);
  assert.equal((await permFail.json()).refunded, true);
  assert.equal(balance(), 5600);
  await runtime.settle();
  assert.match(runtime.emails.at(-1).html, /上游商城下单权限或限额异常/);

  runtime.upstream.orderMode = 'rate_limit';
  const rateFail = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(rateFail.status, 429);
  assert.equal((await rateFail.json()).refunded, true);
  assert.equal(balance(), 5600);

  runtime.upstream.orderMode = 'out_of_stock';
  const oosFail = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(oosFail.status, 409);
  assert.equal((await oosFail.json()).refunded, true);
  assert.equal(balance(), 5600);

  // 5. Timeout where upstream actually created the order -> immediate /orderStatus recovery delivers on the spot
  runtime.upstream.orderMode = 'timeout_but_created';
  const recoveredRes = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(recoveredRes.status, 201);
  const recoveredOrder = await created(recoveredRes);
  assert.equal(recoveredOrder.state, 'delivered');
  assert.equal(balance(), 0);
  const recoveredCard = await (await call('/shop/orders/' + recoveredOrder.id + '/card', buyer)).json();
  assert.equal(recoveredCard.code, 'NCGPT-RECOVERED-2');

  // 6. Uncertain timeout/502 where orderStatus also fails -> NEVER blindly refund; later buyer refresh auto-delivers
  runtime.db.exec("UPDATE accounts SET credit_balance = 5600 WHERE id = 'fixture-a'");
  runtime.upstream.orderMode = 'timeout_but_created';
  runtime.upstream.orderStatusMode = 'error';
  const pendingRes = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(pendingRes.status, 202);
  const pendingOrder = await created(pendingRes);
  assert.equal(pendingOrder.state, 'purchasing');
  assert.equal(balance(), 0, 'uncertain timeout must NOT blindly refund');
  await runtime.settle();
  assert.match(runtime.emails.at(-1).html, /上游下单超时，订单待核对/);

  // Upstream orderStatus comes back online -> buyer refreshing orders auto-syncs & delivers!
  runtime.upstream.orderStatusMode = 'normal';
  const syncedOrders = await (await call('/shop/orders', buyer)).json();
  const syncedRow = syncedOrders.orders.find(item => item.id === pendingOrder.id);
  assert.equal(syncedRow.state, 'delivered');
  assert.equal((await (await call('/shop/orders/' + pendingOrder.id + '/card', buyer)).json()).code, 'NCGPT-RECOVERED-3');

  // 7. Stuck order (upstream never created it) -> Admin sync reports not_found, then Admin retry reuses SAME request_no and delivers!
  runtime.db.exec("UPDATE accounts SET credit_balance = 5600 WHERE id = 'fixture-a'");
  runtime.upstream.orderMode = 'server_502_uncreated';
  const stuckRes = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(stuckRes.status, 202);
  const stuckOrder = await created(stuckRes);
  assert.equal(stuckOrder.state, 'purchasing');
  assert.equal(balance(), 0);

  const stuckAdminPath = '/admin/shop/orders/' + stuckOrder.id;
  const syncNotFound = await (await call(stuckAdminPath + '/sync', admin, {})).json();
  assert.equal(syncNotFound.synced, 'not_found');

  runtime.upstream.orderMode = 'deliver';
  const beforeRetryCount = runtime.upstream.orderRequests.length;
  const retryRes = await call(stuckAdminPath + '/retry', admin, {});
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.retried, 'delivered');
  assert.equal(retryBody.order.state, 'delivered');
  assert.equal(runtime.upstream.orderRequests.length, beforeRetryCount + 1);
  assert.equal(runtime.upstream.orderRequests.at(-1).requestNo, 'botgo-' + stuckOrder.id, 'admin retry must reuse the exact persisted request_no');
  assert.equal((await (await call('/shop/orders/' + stuckOrder.id + '/card', buyer)).json()).code, 'NCGPT-AUTO-4');

  // 8. Admin manual refund & manual fallback deliver on stuck/legacy orders + concurrent checkout balance guard
  runtime.db.exec("UPDATE accounts SET credit_balance = 5600 WHERE id = 'fixture-a'");
  runtime.upstream.orderMode = 'timeout_uncreated';
  const concurrent = await Promise.all([
    call('/shop/orders', buyer, payload('FIXTURE-GO', 5600)),
    call('/shop/orders', buyer, payload('FIXTURE-GO', 5600)),
  ]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [202, 402]);
  const refundableOrder = await created(concurrent.find(response => response.status === 202));
  assert.equal(balance(), 0);
  const refundPath = '/admin/shop/orders/' + refundableOrder.id + '/refund';
  assert.equal((await call(refundPath, admin, { confirmed: true })).status, 200);
  assert.equal((await call(refundPath, admin, { confirmed: true })).status, 200);
  assert.equal(balance(), 5600);

  // Manual fallback deliver works on a stuck order without requiring claim first, and rejects duplicate card codes
  const manualRes = await call('/shop/orders', buyer, payload('FIXTURE-GO', 5600));
  assert.equal(manualRes.status, 202);
  const manualOrder = await created(manualRes);
  const manualPath = '/admin/shop/orders/' + manualOrder.id + '/deliver';
  assert.equal((await call(manualPath, admin, { supplierOrder: 'MANUAL-DUP', code: 'NCGPT-AUTO-1' })).status, 409);
  assert.equal((await call(manualPath, admin, { supplierOrder: 'MANUAL-001', code: 'NCGPT-MANUAL-1' })).status, 200);
  assert.equal((await (await call('/shop/orders/' + manualOrder.id + '/card', buyer)).json()).code, 'NCGPT-MANUAL-1');

  // 9. Card verification (legacy fallback, 410 separation, redeem API key, rate limit)
  const check = () => call('/shop/cards/check', buyer, { code: 'NCGPT-AUTO-1' });
  assert.equal((await call('/shop/cards/check', buyer, { code: 'NCGPT-AUTO-1', unexpected: 'fixture' })).status, 400);
  assert.deepEqual(await (await check()).json(), { status: 'valid' });
  assert.equal(runtime.upstream.calls.at(-1), 'yunshutoken.com:check');
  runtime.upstream.checkSeparated = true;
  assert.equal((await check()).status, 503);
  runtime.upstream.checkSeparated = false;
  runtime.env.YUNSHU_REDEEM_API_KEY = 'fixture-agent-key';
  runtime.upstream.cardStatus = 'processing';
  assert.deepEqual(await (await check()).json(), { status: 'processing' });
  assert.equal(runtime.upstream.calls.at(-1), 'redeem.yunpaycard.com:check');
  runtime.upstream.cardStatus = 'used';
  assert.deepEqual(await (await check()).json(), { status: 'used' });
  assert.deepEqual(await (await call('/shop/cards/check', buyer, { code: 'ZC-FIXTURE' })).json(), { status: 'used' });
  assert.equal(runtime.upstream.calls.at(-1), 'yunshutoken.com:check');
  runtime.db.prepare("UPDATE shop_card_checks SET window_minute = ?, attempts = 8 WHERE account_id = 'fixture-a'").run(Math.floor(Date.now() / 60_000));
  assert.equal((await check()).status, 429);

  // 10. Feature flag & secret kill-switch
  const shopKey = runtime.env.YUNSHU_SHOP_API_KEY;
  delete runtime.env.YUNSHU_SHOP_API_KEY;
  assert.equal((await call('/shop/config')).status, 404);
  assert.equal((await call('/shop/orders', buyer, input)).status, 404);
  runtime.env.YUNSHU_SHOP_API_KEY = shopKey;
  runtime.env.BOTGO_SHOP_ENABLED = '0';
  assert.equal((await call('/shop/config')).status, 404);
  assert.equal((await call('/shop/orders', buyer, input)).status, 404);
  assert.equal((await call('/admin/shop/orders', admin)).status, 404);

  console.log('GPT shop passed: automated Yunshu ordering, instant encrypted delivery, auto-refund on rejection, timeout/orderStatus reconciliation, admin sync/retry/refund, and card checks.');
} finally {
  await runtime.settle();
  runtime.close();
}
