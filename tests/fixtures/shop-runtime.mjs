import assert from 'node:assert/strict';
import { createWebChatRuntime } from './web-chat-runtime.mjs';

export async function createShopRuntime() {
  const runtime = await createWebChatRuntime();
  const products = [
    { code: 'FIXTURE-PLUS', name: '【直充】GPT Plus 菲区充值', stock: 20, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-PRO', name: '【直充】G pro 10x 智利区充值', stock: 0, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-PRO-ALT', name: '【直充】GPT Pro 10X 菲区充值', stock: 3, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-PRO-20', name: '【直充】GPT Pro 20X 菲区充值', stock: 0, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-PRO-50', name: '【直充】GPT Pro 50X 智利区充值', stock: 3, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-PRO-OTHER', name: '【直充】GPT Pro 99X 智利区充值', stock: 3, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-GO', name: '【直充】GPT GO 埃及区一个月', stock: 10, redemption_host: 'redeem.yunpaycard.com' },
    { code: 'FIXTURE-ACCOUNT', name: '【成品号】GPT Plus 日区', stock: 10, redemption_host: null },
  ];
  let seq = 0;
  const upstream = {
    calls: [],
    orderRequests: [],
    stock: { 'FIXTURE-PLUS': '20', 'FIXTURE-PRO': '0', 'FIXTURE-GO': '10' },
    prices: { 'FIXTURE-PLUS': '107.90', 'FIXTURE-PRO': '609', 'FIXTURE-GO': '33.90' },
    balance: 500.5,
    cardStatus: 'valid',
    ordersByRequestNo: new Map(),
    orderMode: 'deliver', // 'deliver' | 'insufficient_balance' | 'scope_denied' | 'rate_limit' | 'out_of_stock' | 'timeout_but_created' | 'timeout_uncreated' | 'server_502_uncreated'
    orderStatusMode: 'normal', // 'normal' | 'error'
    checkSeparated: false,
  };
  Object.assign(runtime.env, {
    BOTGO_SHOP_ENABLED: '1',
    YUNSHU_SHOP_API_KEY: 'fixture-yunshu-key',
  });
  runtime.db.exec("UPDATE accounts SET role = 'admin' WHERE id = 'fixture-b'");
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.host === 'api.resend.com') return baseFetch(url, options);
    const path = parsed.pathname.split('/').at(-1);
    const headers = new Headers(options.headers);
    assert.equal(options.redirect, 'manual');
    assert.equal(headers.has('origin'), false);
    upstream.calls.push(parsed.host + ':' + path);
    if (parsed.host === 'redeem.yunpaycard.com') {
      assert.equal(path, 'check');
      assert.equal(headers.get('x-agent-key'), 'fixture-agent-key');
      assert.equal(headers.has('authorization'), false);
      assert.match(parsed.searchParams.get('code'), /^NCGPT-/);
      return Response.json({ ok: true, status: upstream.cardStatus });
    }
    assert.equal(parsed.host, 'yunshutoken.com');
    assert.equal(headers.get('authorization'), 'Bearer fixture-yunshu-key');
    assert.equal(options.method, 'POST');
    const form = new URLSearchParams(options.body);
    if (path === 'connect') {
      return Response.json({ code: 200, msg: 'success', data: { shopName: 'Fixture Store', balance: upstream.balance } });
    }
    if (path === 'check') {
      assert.deepEqual([...form.keys()], ['code']);
      if (upstream.checkSeparated) {
        return Response.json({ code: 0, msg: 'REDEMPTION_API_SEPARATED' }, { status: 410 });
      }
      return Response.json({ code: 200, data: { status: upstream.cardStatus } });
    }
    if (path === 'items' && upstream.catalogOffline) return Response.json({ error: 'raw upstream detail' }, { status: 503 });
    if (path === 'items') return Response.json({ code: 200, data: [
      { name: 'GPT', children: products },
      { name: 'Grok', children: [{ ...products[0], code: 'FIXTURE-OTHER' }] },
    ] });
    if (path === 'order') {
      const sharedCode = form.get('shared_code');
      const num = form.get('num');
      const contact = form.get('contact');
      const requestNo = form.get('request_no');
      assert.ok(Object.hasOwn(upstream.stock, sharedCode), 'shared_code must be valid product code');
      assert.equal(num, '1');
      assert.ok(contact && Buffer.byteLength(contact, 'utf8') >= 1 && Buffer.byteLength(contact, 'utf8') <= 32, 'contact within 1-32 bytes');
      assert.match(requestNo, /^[A-Za-z0-9_-]{8,64}$/, 'request_no format');
      upstream.orderRequests.push({ sharedCode, num, contact, requestNo });

      if (upstream.ordersByRequestNo.has(requestNo)) {
        return Response.json({ code: 200, data: upstream.ordersByRequestNo.get(requestNo) });
      }
      if (upstream.orderMode === 'insufficient_balance') {
        return Response.json({ code: 0, msg: '余额不足' }, { status: 200 });
      }
      if (upstream.orderMode === 'out_of_stock') {
        return Response.json({ code: 0, msg: '库存不足' }, { status: 200 });
      }
      if (upstream.orderMode === 'scope_denied') {
        return Response.json({ code: 0, msg: 'SCOPE_DENIED' }, { status: 403 });
      }
      if (upstream.orderMode === 'rate_limit') {
        return Response.json({ code: 0, msg: 'ORDER_RATE_LIMIT' }, { status: 429 });
      }
      if (upstream.orderMode === 'timeout_but_created') {
        seq++;
        upstream.ordersByRequestNo.set(requestNo, {
          tradeNo: 'YS-TRADE-' + String(seq).padStart(4, '0'),
          amount: upstream.prices[sharedCode],
          status: 1,
          secret: 'NCGPT-RECOVERED-' + seq,
        });
        throw new Error('simulated upstream timeout');
      }
      if (upstream.orderMode === 'timeout_uncreated') {
        throw new Error('simulated upstream timeout');
      }
      if (upstream.orderMode === 'server_502_uncreated') {
        return Response.json({ error: 'bad gateway' }, { status: 502 });
      }
      seq++;
      const receipt = {
        tradeNo: 'YS-TRADE-' + String(seq).padStart(4, '0'),
        amount: upstream.prices[sharedCode],
        status: 1,
        secret: 'NCGPT-AUTO-' + seq,
      };
      upstream.ordersByRequestNo.set(requestNo, receipt);
      return Response.json({ code: 200, data: receipt });
    }
    if (path === 'orderStatus') {
      const requestNo = form.get('request_no');
      const tradeNo = form.get('tradeNo');
      assert.ok(requestNo || tradeNo, 'orderStatus requires request_no or tradeNo');
      if (upstream.orderStatusMode === 'error') {
        return Response.json({ error: 'bad gateway' }, { status: 502 });
      }
      const receipt = requestNo
        ? upstream.ordersByRequestNo.get(requestNo)
        : [...upstream.ordersByRequestNo.values()].find(item => item.tradeNo === tradeNo);
      if (!receipt) {
        return Response.json({ code: 0, msg: 'ORDER_NOT_FOUND' }, { status: 404 });
      }
      return Response.json({ code: 200, data: receipt });
    }
    const code = form.get('code');
    assert.ok(Object.hasOwn(upstream.stock, code));
    if (path === 'stock') return Response.json({ code: 200, data: { stock: upstream.stock[code] } });
    if (path === 'quote') {
      assert.equal(form.get('num'), '1');
      return Response.json({ code: 200, data: { currency_code: 'CNY', price: upstream.prices[code] } });
    }
    assert.fail('Unexpected upstream operation: ' + path);
  };
  return { ...runtime, upstream };
}
