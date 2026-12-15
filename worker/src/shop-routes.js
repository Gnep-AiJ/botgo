import { decryptSecret, encryptSecret } from './platform-admin.js';
import {
  ShopError, cardCode, checkCard, connectSupplier, createSupplierOrder,
  ensureAvailable, gptProducts, querySupplierOrder, supplierPortalUrl,
} from './shop-yunshu.js';

const orderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const missing = () => reply({ error: '接口不存在。' }, 404);
const knownAlertCodes = new Set(['stock', 'quote', 'balance', 'permission', 'supplier_busy', 'reconcile']);

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });
}

async function readInput(request, fields) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    throw new ShopError('请求格式不正确。', 415);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new ShopError('请求不完整。', 400);
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2_048) {
        await reader.cancel();
        throw new ShopError('请求内容过长。', 413);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  let input;
  try { input = JSON.parse(text + decoder.decode()); } catch { throw new ShopError('请求格式不正确。', 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new ShopError('请求字段不正确。', 400);
  }
  return input;
}

function publicOrder(row, includeRegion = false) {
  return {
    id: row.id, productId: row.product_code,
    productName: includeRegion ? row.product_name : row.product_name.split(' · ', 1)[0],
    amountCents: row.amount_cents, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function requestNoFor(id) {
  return 'botgo-' + id;
}

function contactFor(id) {
  return 'botgo-' + id.replace(/-/g, '').slice(0, 26);
}

async function fingerprintOf(code) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code.toUpperCase()));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function previousOrder(env, accountId, actionId) {
  return env.DB.prepare('SELECT * FROM shop_orders WHERE account_id = ? AND action_id = ?').bind(accountId, actionId).first();
}

async function availableCents(env, accountId) {
  const row = await env.DB.prepare(`SELECT MAX(0, (credit_balance * 10000 + credit_remainder_micros - billing_reserved_micros) / 10000) AS cents
    FROM accounts WHERE id = ? AND status = 'active'`).bind(accountId).first();
  return row?.cents ?? 0;
}

function orderReceipt(row, input, status = 200) {
  if (row.product_code !== input.productId || row.amount_cents !== input.amountCents) {
    throw new ShopError('该操作已绑定另一笔订单，请查看我的订单。', 409);
  }
  return reply({ order: publicOrder(row) }, status);
}

async function saveDelivered(env, row, { tradeNo, secret, adminId = null }) {
  const fingerprint = await fingerprintOf(secret);
  const { ciphertext, iv } = await encryptSecret(secret, env);
  try {
    const update = await env.DB.prepare(`
      UPDATE shop_orders
      SET state = 'delivered',
          handled_by = COALESCE(?, handled_by),
          supplier_order = ?,
          card_fingerprint = ?,
          card_ciphertext = ?,
          card_iv = ?,
          failure_reason = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND state IN ('paid', 'purchasing')
    `).bind(adminId, tradeNo, fingerprint, ciphertext, iv, row.id).run();
    const current = await env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(row.id).first();
    if (!update.meta.changes) {
      if (current?.state === 'delivered' && current.card_fingerprint === fingerprint && current.supplier_order === tradeNo) {
        return current;
      }
      throw new ShopError('订单状态已变化，请刷新。', 409);
    }
    return current;
  } catch (error) {
    if (error instanceof ShopError) throw error;
    if (/\bUNIQUE constraint failed\b/i.test(error.message)) {
      const current = await env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(row.id).first();
      if (current?.state === 'delivered' && current.card_fingerprint === fingerprint && current.supplier_order === tradeNo) {
        return current;
      }
      throw new ShopError('该卡密或上游订单号已用于发货。', 409);
    }
    throw error;
  }
}

async function autoRefundOrder(env, id, reason) {
  await env.DB.prepare(`
    UPDATE shop_orders
    SET state = 'refunded', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND state IN ('paid', 'purchasing')
  `).bind(reason, id).run();
  return env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
}

async function markUncertain(env, id, reason, tradeNo = null) {
  if (tradeNo) {
    try {
      await env.DB.prepare(`
        UPDATE shop_orders
        SET failure_reason = ?, supplier_order = COALESCE(supplier_order, ?), updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND state = 'purchasing'
      `).bind(reason, tradeNo, id).run();
    } catch {
      await env.DB.prepare(`
        UPDATE shop_orders
        SET failure_reason = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND state = 'purchasing'
      `).bind(reason, id).run();
    }
  } else {
    await env.DB.prepare(`
      UPDATE shop_orders
      SET failure_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND state = 'purchasing'
    `).bind(reason, id).run();
  }
  return env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
}

async function reconcilePendingOrder(env, row) {
  if (row.state !== 'purchasing' || (!row.upstream_request_no && !row.supplier_order)) {
    return { outcome: row.state, row };
  }
  const query = await querySupplierOrder(env, {
    requestNo: row.upstream_request_no || undefined,
    tradeNo: row.supplier_order || undefined,
  });
  if (query.outcome === 'delivered') {
    const delivered = await saveDelivered(env, row, { tradeNo: query.tradeNo, secret: query.secret });
    return { outcome: 'delivered', row: delivered };
  }
  if (query.outcome === 'pending' && query.tradeNo && !row.supplier_order) {
    const updated = await markUncertain(env, row.id, row.failure_reason || 'upstream_unpaid', query.tradeNo);
    return { outcome: 'pending', row: updated || row };
  }
  return { outcome: query.outcome, row };
}

function adminRejectionMessage(reason) {
  switch (reason) {
    case 'upstream_balance': return '上游商城余额不足，请充值后再点「重试自动下单」。';
    case 'stock': return '上游商品当前缺货或已下架，请检查上游库存。';
    case 'upstream_permission': return '上游商城密钥未开启购买权限、超过单笔上限或 IP 未在白名单内。';
    case 'supplier_busy': return '上游触发限流或熔断，请稍后再试。';
    default: return '上游拒绝了此次下单，请检查上游状态或选择退款。';
  }
}

async function checkout(request, env, accountId, reportFailure) {
  const input = await readInput(request, ['productId', 'amountCents', 'actionId', 'accepted']);
  if (typeof input.actionId !== 'string' || !orderId.test(input.actionId) ||
      typeof input.productId !== 'string' || !/^[A-Z0-9-]{1,64}$/.test(input.productId) ||
      !Number.isSafeInteger(input.amountCents) || input.amountCents < 1 || input.accepted !== true) {
    throw new ShopError('请确认商品、价格和购买须知。', 400);
  }
  const existing = await previousOrder(env, accountId, input.actionId);
  if (existing) {
    if (existing.product_code !== input.productId || existing.amount_cents !== input.amountCents) {
      throw new ShopError('该操作已绑定另一笔订单，请查看我的订单。', 409);
    }
    let current = existing;
    if (existing.state === 'purchasing' && existing.upstream_request_no) {
      const synced = await reconcilePendingOrder(env, existing).catch(() => ({ row: existing }));
      current = synced.row || existing;
    }
    return reply({ order: publicOrder(current) }, 200);
  }
  if (await availableCents(env, accountId) < input.amountCents) {
    // A concurrent retry may have just spent this balance for the same order.
    const confirmed = await previousOrder(env, accountId, input.actionId);
    if (confirmed) return orderReceipt(confirmed, input);
    throw new ShopError('BotGo 可用余额不足，请先充值。', 402);
  }
  const product = (await gptProducts(env)).find(item => item.id === input.productId);
  if (!product || product.priceCents === null) throw new ShopError('商品暂未开放购买。', 409);
  if (product.priceCents !== input.amountCents) throw new ShopError('商品价格已变化，请刷新后重试。', 409);
  await ensureAvailable(env, product);

  const id = crypto.randomUUID();
  const requestNo = requestNoFor(id);
  const result = await env.DB.prepare(`
    INSERT INTO shop_orders (id, account_id, action_id, product_code, product_name, amount_cents, state, upstream_request_no)
    SELECT ?, id, ?, ?, ?, ?, 'purchasing', ? FROM accounts
    WHERE id = ? AND status = 'active'
      AND credit_balance * 10000 + credit_remainder_micros - billing_reserved_micros >= ? * 10000
    ON CONFLICT(account_id, action_id) DO NOTHING
  `).bind(id, input.actionId, product.id, product.name + ' · ' + product.region,
    product.priceCents, requestNo, accountId, product.priceCents).run();
  const row = await previousOrder(env, accountId, input.actionId);
  if (!row) throw new ShopError('BotGo 可用余额不足，请先充值。', 402);
  if (!result.meta.changes) {
    return orderReceipt(row, input, 200);
  }

  const purchase = await createSupplierOrder(env, {
    productCode: row.product_code,
    requestNo: row.upstream_request_no,
    contact: contactFor(row.id),
  });
  if (purchase.outcome === 'delivered') {
    const delivered = await saveDelivered(env, row, { tradeNo: purchase.tradeNo, secret: purchase.secret });
    return reply({ order: publicOrder(delivered) }, 201);
  }
  if (purchase.outcome === 'rejected') {
    const refunded = await autoRefundOrder(env, row.id, purchase.reason);
    reportFailure(purchase.alertKind, purchase.httpStatus);
    return reply({
      error: purchase.userMessage,
      refunded: true,
      support: true,
      order: publicOrder(refunded),
    }, purchase.httpStatus);
  }

  // Uncertain outcome (timeout / 5xx / ACCOUNT_BUSY / status=0): check orderStatus once; never auto-refund blindly.
  const recovery = await querySupplierOrder(env, {
    requestNo: row.upstream_request_no,
    tradeNo: purchase.tradeNo || undefined,
  }).catch(() => ({ outcome: 'error' }));
  if (recovery.outcome === 'delivered') {
    const delivered = await saveDelivered(env, row, { tradeNo: recovery.tradeNo, secret: recovery.secret });
    return reply({ order: publicOrder(delivered) }, 201);
  }
  const pending = await markUncertain(env, row.id, purchase.reason, recovery.tradeNo || purchase.tradeNo || null);
  reportFailure('reconcile', purchase.httpStatus || 503);
  return reply({ order: publicOrder(pending) }, 202);
}

async function ordersFor(request, env, session, activeAdminFor) {
  const [rows, wallet, admin] = await Promise.all([
    env.DB.prepare('SELECT * FROM shop_orders WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30').bind(session.sub).all(),
    availableCents(env, session.sub),
    activeAdminFor(request, env),
  ]);
  const list = rows.results;
  const pending = list.filter(row => row.state === 'purchasing' && row.upstream_request_no).slice(0, 3);
  if (pending.length) {
    const synced = await Promise.all(pending.map(row => reconcilePendingOrder(env, row).catch(() => ({ row }))));
    const byId = new Map(synced.map(item => [item.row.id, item.row]));
    for (let i = 0; i < list.length; i++) {
      if (byId.has(list[i].id)) list[i] = byId.get(list[i].id);
    }
  }
  return reply({ orders: list.map(row => publicOrder(row)), availableCents: wallet, canManage: !!admin });
}

async function ownedCard(env, id, accountId) {
  const row = await env.DB.prepare("SELECT card_ciphertext, card_iv FROM shop_orders WHERE id = ? AND account_id = ? AND state = 'delivered'")
    .bind(id, accountId).first();
  if (!row) throw new ShopError('未找到已发货的订单。', 404);
  return reply({ code: await decryptSecret(row.card_ciphertext, row.card_iv, env) });
}

async function verifyCard(request, env, accountId) {
  const { code: raw } = await readInput(request, ['code']);
  const code = cardCode(raw);
  if (!code) throw new ShopError('请输入有效格式的卡密。', 400);
  const now = Math.floor(Date.now() / 60_000);
  const slot = await env.DB.prepare(`
    INSERT INTO shop_card_checks (account_id, window_minute, attempts) VALUES (?, ?, 1)
    ON CONFLICT(account_id) DO UPDATE SET window_minute = excluded.window_minute,
      attempts = CASE WHEN window_minute = excluded.window_minute THEN attempts + 1 ELSE 1 END
    WHERE window_minute <> excluded.window_minute OR attempts < 8
  `).bind(accountId, now).run();
  if (!slot.meta.changes) throw new ShopError('核验次数过多，请稍后再试。', 429);
  return reply(await checkCard(env, code));
}

async function adminOrders(env, admin) {
  const [{ results }, supplier] = await Promise.all([
    env.DB.prepare(`
      SELECT o.id, o.product_code, o.product_name, o.amount_cents, o.state, o.created_at, o.updated_at,
        o.handled_by, o.supplier_order, o.upstream_request_no, o.failure_reason, a.email
      FROM shop_orders o JOIN accounts a ON a.id = o.account_id
      ORDER BY CASE WHEN o.state IN ('paid', 'purchasing') THEN 0 ELSE 1 END,
        CASE WHEN o.state IN ('paid', 'purchasing') THEN o.created_at END ASC, o.updated_at DESC
      LIMIT 50
    `).all(),
    connectSupplier(env).catch(() => null),
  ]);
  return reply({
    supplierPortalUrl: supplierPortalUrl(env),
    supplierBalanceCents: supplier?.balanceCents ?? null,
    orders: results.map(row => ({
      ...publicOrder(row, true),
      email: row.email,
      assignedToMe: row.handled_by === admin.id,
      supplierOrder: row.supplier_order,
      hasUpstreamRequest: Boolean(row.upstream_request_no),
      failureReason: row.failure_reason || null,
    })),
  });
}

async function fulfill(request, env, admin, id, action) {
  const row = await env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
  if (!row) throw new ShopError('订单不存在。', 404);
  const mine = row.handled_by === admin.id;
  const unclaimed = row.handled_by === null;

  if (action === 'sync') {
    await readInput(request, []);
    if (row.state === 'delivered' || row.state === 'refunded') {
      return reply({ order: publicOrder(row, true), synced: row.state });
    }
    if (!row.upstream_request_no && !row.supplier_order) {
      return reply({
        order: publicOrder(row, true),
        synced: 'not_found',
        message: '该订单尚未向上游发起自动下单，可点击「重试自动下单」或「退款」。',
      });
    }
    const result = await reconcilePendingOrder(env, row);
    if (result.outcome === 'delivered') {
      return reply({ order: publicOrder(result.row, true), synced: 'delivered', message: '已同步上游回执并自动发货。' });
    }
    if (result.outcome === 'not_found') {
      return reply({
        order: publicOrder(result.row, true),
        synced: 'not_found',
        message: '上游未查到该订单，可点击「重试自动下单」或「退款」。',
      });
    }
    if (result.outcome === 'pending') {
      return reply({
        order: publicOrder(result.row, true),
        synced: 'pending',
        message: '上游订单尚未完成支付，请稍后再查。',
      });
    }
    throw new ShopError('暂时无法查询上游订单状态，请稍后重试。', 503);
  }

  if (action === 'retry') {
    await readInput(request, []);
    if (row.state === 'delivered') {
      return reply({ order: publicOrder(row, true), retried: 'delivered', message: '订单已发货。' });
    }
    if (row.state === 'refunded') throw new ShopError('已退款订单不可重新下单。', 409);
    const requestNo = row.upstream_request_no || requestNoFor(row.id);
    const claim = await env.DB.prepare(`
      UPDATE shop_orders
      SET state = 'purchasing',
          handled_by = COALESCE(handled_by, ?),
          upstream_request_no = COALESCE(upstream_request_no, ?),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND state IN ('paid', 'purchasing') AND (handled_by IS NULL OR handled_by = ?)
    `).bind(admin.id, requestNo, id, admin.id).run();
    if (!claim.meta.changes) throw new ShopError('订单正在由其他管理员处理或状态已变化。', 409);
    const active = await env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
    const purchase = await createSupplierOrder(env, {
      productCode: active.product_code,
      requestNo: active.upstream_request_no,
      contact: contactFor(active.id),
    });
    if (purchase.outcome === 'delivered') {
      const delivered = await saveDelivered(env, active, {
        tradeNo: purchase.tradeNo,
        secret: purchase.secret,
        adminId: admin.id,
      });
      return reply({ order: publicOrder(delivered, true), retried: 'delivered', message: '上游自动下单成功，卡密已发放。' });
    }
    if (purchase.outcome === 'rejected') {
      await markUncertain(env, active.id, purchase.reason);
      throw new ShopError(adminRejectionMessage(purchase.reason), purchase.httpStatus);
    }
    const recovery = await querySupplierOrder(env, {
      requestNo: active.upstream_request_no,
      tradeNo: purchase.tradeNo || undefined,
    }).catch(() => ({ outcome: 'error' }));
    if (recovery.outcome === 'delivered') {
      const delivered = await saveDelivered(env, active, {
        tradeNo: recovery.tradeNo,
        secret: recovery.secret,
        adminId: admin.id,
      });
      return reply({ order: publicOrder(delivered, true), retried: 'delivered', message: '已同步上游回执并自动发货。' });
    }
    await markUncertain(env, active.id, purchase.reason, recovery.tradeNo || purchase.tradeNo || null);
    throw new ShopError('上游响应超时，请稍后点「同步查单」确认结果，切勿直接退款。', 503);
  }

  let update;
  if (action === 'claim') {
    await readInput(request, []);
    if (row.state === 'purchasing' && mine) return reply({ order: publicOrder(row, true) });
    update = await env.DB.prepare(`
      UPDATE shop_orders
      SET state = 'purchasing', handled_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND (state = 'paid' OR (state = 'purchasing' AND handled_by IS NULL))
    `).bind(admin.id, id).run();
  } else if (action === 'refund') {
    const input = await readInput(request, ['confirmed']);
    if (input.confirmed !== true) throw new ShopError('请确认退款。', 400);
    if (row.state === 'refunded') return reply({ order: publicOrder(row, true) });
    update = await env.DB.prepare(`
      UPDATE shop_orders
      SET state = 'refunded', handled_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND (state = 'paid' OR (state = 'purchasing' AND (handled_by IS NULL OR handled_by = ?)))
    `).bind(admin.id, id, admin.id).run();
  } else {
    const input = await readInput(request, ['code', 'supplierOrder']);
    const code = cardCode(input.code);
    const supplierOrder = typeof input.supplierOrder === 'string' ? input.supplierOrder.trim() : '';
    if (!code || !/^[A-Za-z0-9_-]{4,128}$/.test(supplierOrder)) throw new ShopError('请填写卡密和上游订单号。', 400);
    const fingerprint = await fingerprintOf(code);
    if (row.state === 'delivered' && (mine || unclaimed) && row.card_fingerprint === fingerprint && row.supplier_order === supplierOrder) {
      return reply({ order: publicOrder(row, true) });
    }
    if ((row.state !== 'paid' && row.state !== 'purchasing') || (!unclaimed && !mine)) {
      throw new ShopError('该订单当前不可手动补录发货。', 409);
    }
    const delivered = await saveDelivered(env, row, { tradeNo: supplierOrder, secret: code, adminId: admin.id });
    return reply({ order: publicOrder(delivered, true) });
  }
  const current = await env.DB.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first();
  if (!update.meta.changes) throw new ShopError('订单状态已变化，请刷新。', 409);
  return reply({ order: publicOrder(current, true) });
}

function alertKind(path, method, code) {
  if (knownAlertCodes.has(code)) return code;
  if (path === '/shop/catalog') return 'catalog';
  if (path === '/shop/orders' && method === 'POST') return 'checkout';
  if (path === '/shop/cards/check') return 'cards';
  return path.startsWith('/admin/') ? 'fulfillment' : 'orders';
}

export async function handleShopRoute(request, env, path, { sessionFor, activeAdminFor, reportFailure }) {
  if (env.BOTGO_SHOP_ENABLED !== '1' || !env.YUNSHU_SHOP_API_KEY?.trim()) return missing();
  const method = request.method;
  if (method === 'POST' && request.headers.get('origin') !== new URL(request.url).origin) {
    return reply({ error: '请求来源不正确。' }, 403);
  }
  try {
    if (method === 'GET' && path === '/shop/config') return reply({ enabled: true });
    if (method === 'GET' && path === '/shop/catalog') {
      const products = new Map();
      for (const { region, ...product } of await gptProducts(env)) {
        const current = products.get(product.name);
        if (!current || (!current.available && product.available)) products.set(product.name, product);
      }
      return reply({ products: [...products.values()] });
    }
    if (path.startsWith('/admin/shop/')) {
      const admin = await activeAdminFor(request, env);
      if (!admin) return reply({ error: '需要管理员权限。' }, 403);
      if (method === 'GET' && path === '/admin/shop/orders') return await adminOrders(env, admin);
      const match = /^\/admin\/shop\/orders\/([^/]+)\/(claim|deliver|refund|sync|retry)$/.exec(path);
      if (method === 'POST' && match && orderId.test(match[1])) return await fulfill(request, env, admin, match[1], match[2]);
      return missing();
    }
    const session = await sessionFor(request, env);
    if (!session) return reply({ error: '请先登录。' }, 401);
    if (path === '/shop/orders') {
      if (method === 'GET') return await ordersFor(request, env, session, activeAdminFor);
      if (method === 'POST') return await checkout(request, env, session.sub, reportFailure);
    }
    const match = /^\/shop\/orders\/([^/]+)\/card$/.exec(path);
    if (method === 'GET' && match && orderId.test(match[1])) return await ownedCard(env, match[1], session.sub);
    if (method === 'POST' && path === '/shop/cards/check') return await verifyCard(request, env, session.sub);
    return missing();
  } catch (error) {
    const known = error instanceof ShopError;
    const status = known ? error.status : 503;
    const operational = status >= 500 || ['stock', 'quote', 'balance', 'permission', 'supplier_busy', 'reconcile'].includes(error?.code);
    if (operational) reportFailure(alertKind(path, method, error?.code), status);
    const message = known ? error.message : '商城操作暂未完成，请重试原操作。';
    return reply({ error: message, ...(operational ? { support: true } : {}) }, status);
  }
}
