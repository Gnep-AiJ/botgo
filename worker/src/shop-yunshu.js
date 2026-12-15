const partnerBase = 'https://yunshutoken.com/partner/v1/';
export function supplierPortalUrl(env) {
  const custom = typeof env?.SHOP_SUPPLIER_URL === 'string' ? env.SHOP_SUPPLIER_URL.trim() : '';
  return /^https:\/\//.test(custom) ? custom : new URL('/', partnerBase).href;
}
const agentBase = 'https://redeem.yunpaycard.com/api/v1/agent/';
const regionNames = new Map([
  ['菲区', '菲律宾区'],
  ['菲律宾区', '菲律宾区'],
  ['智利区', '智利区'],
  ['埃及区', '埃及区'],
]);
const productCode = /^[A-Z0-9-]{1,64}$/;
const tradeNoPattern = /^[A-Za-z0-9_-]{4,128}$/;
const cardStates = new Set(['valid', 'used', 'processing', 'disabled', 'expired', 'invalid']);
const yuanPerUsd = 7;
const monthlyUsd = new Map([
  ['Go', 8],
  ['Plus', 20],
  ['Pro 5', 100],
  ['Pro 10', 100],
  ['Pro 20', 200],
  ['Pro 50', 500],
]);

export class ShopError extends Error {
  constructor(message, status = 503, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function upstreamRaw(url, options, timeoutMs = 6_000) {
  let response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch {
    return { transportError: true, redirected: false, status: 0, data: null };
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return { transportError: false, redirected: true, status: response.status, data: null };
  }
  const data = await response.json().catch(() => null);
  return { transportError: false, redirected: false, status: response.status, data };
}

async function upstream(url, options, timeoutMs = 6_000) {
  const result = await upstreamRaw(url, options, timeoutMs);
  if (result.transportError) throw new ShopError('上游连接超时或不可用，请稍后重试。');
  if (result.redirected) throw new ShopError('上游响应异常，请稍后重试。');
  if (result.status === 429) throw new ShopError('上游正在限流，请稍后再试。', 429, 'supplier_busy');
  return { status: result.status, data: result.data };
}

async function partnerRaw(env, endpoint, values = {}, timeoutMs = 6_000) {
  const key = env.YUNSHU_SHOP_API_KEY?.trim();
  if (!key) throw new ShopError('商品服务尚未配置。');
  return upstreamRaw(partnerBase + endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values),
  }, timeoutMs);
}

async function partner(env, endpoint, values = {}, timeoutMs = 6_000) {
  const { transportError, redirected, status, data } = await partnerRaw(env, endpoint, values, timeoutMs);
  if (transportError) throw new ShopError('上游连接超时或不可用，请稍后重试。');
  if (redirected) throw new ShopError('上游响应异常，请稍后重试。');
  if (status === 429) throw new ShopError('上游正在限流，请稍后再试。', 429, 'supplier_busy');
  if (status === 404 && endpoint !== 'items' && endpoint !== 'check') {
    throw new ShopError('商品当前不可用，请刷新后重试。', 409);
  }
  if (status === 410 && endpoint === 'check') {
    throw new ShopError('卡密核验需配置独立兑换密钥，请直接前往兑换页核对。', 503);
  }
  if (status === 403 && endpoint === 'check') throw new ShopError('卡密核验权限尚未开通。');
  if (status !== 200 || data?.code !== 200) throw new ShopError('上游暂未返回可用结果，请稍后重试。');
  return data.data;
}

function safeStock(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export async function connectSupplier(env) {
  const data = await partner(env, 'connect', {}, 6_000);
  const balance = Number(data?.balance);
  const balanceCents = Number.isFinite(balance) && balance >= 0 ? Math.round(balance * 100) : null;
  return {
    shopName: typeof data?.shopName === 'string' ? data.shopName.trim() : '',
    balanceCents,
  };
}

export async function gptProducts(env) {
  const categories = await partner(env, 'items');
  if (!Array.isArray(categories)) throw new ShopError('上游商品目录格式异常。');
  const products = new Map();
  for (const category of categories) {
    if (category?.name !== 'GPT' || !Array.isArray(category.children)) continue;
    for (const item of category.children) {
      if (item?.redemption_host !== 'redeem.yunpaycard.com' || typeof item.code !== 'string' ||
          !productCode.test(item.code) || typeof item.name !== 'string') continue;
      const plan = /^【直充】\s*(?:ChatGPT|GPT|G)\s*(Plus|Go|Pro)(?:\s+(\d{1,2})\s*x\b)?\s*(菲律宾区|菲区|智利区|埃及区)/i.exec(item.name);
      if (!plan) continue;
      const tier = plan[1][0].toUpperCase() + plan[1].slice(1).toLowerCase();
      const usd = monthlyUsd.get(plan[2] ? tier + ' ' + plan[2] : tier);
      const priceCents = usd === undefined ? null : usd * yuanPerUsd * 100;
      const stock = safeStock(item.stock);
      products.set(item.code, {
        id: item.code,
        tier, region: regionNames.get(plan[3]),
        name: 'ChatGPT ' + tier + (plan[2] ? ' ' + plan[2] + '×' : ''),
        stock, priceCents, available: stock !== null && stock > 0 && priceCents !== null,
      });
    }
  }
  const order = ['Plus', 'Pro', 'Go'];
  return [...products.values()].sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier));
}

export async function ensureAvailable(env, product) {
  const [inventory, quote] = await Promise.all([
    partner(env, 'stock', { code: product.id }),
    partner(env, 'quote', { code: product.id, num: '1' }),
  ]);
  const stock = safeStock(inventory?.stock);
  if (stock === 0) throw new ShopError('商品刚刚缺货，请刷新商品列表。', 409, 'stock');
  const price = String(quote?.price ?? '');
  if (stock === null || quote?.currency_code !== 'CNY' || !/^\d+(?:\.\d{1,2})?$/.test(price)) {
    throw new ShopError('暂时无法确认上游库存或报价。');
  }
  const cents = Math.round(Number(price) * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new ShopError('暂时无法确认上游报价。');
  if (cents > product.priceCents) throw new ShopError('商品价格正在更新，请稍后再试。', 409, 'quote');
}

export function cardCode(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const code = raw.replace(/^卡密\s*[:：]\s*/, '').trim();
  return /^(?:NCGPT|ZC)-[A-Z0-9-]{4,120}$/i.test(code) ? code : null;
}

function extractSupplierCard(value) {
  const direct = cardCode(value);
  if (direct) return direct;
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^卡密\s*[:：]\s*/, '').trim();
  const embedded = /\b((?:NCGPT|ZC)-[A-Z0-9-]{4,120})\b/i.exec(cleaned);
  if (embedded) return embedded[1];
  if (cleaned.length >= 4 && cleaned.length <= 126 && !/[\r\n\x00-\x1f\x7f]/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function parseSupplierReceipt(payload) {
  if (!payload || typeof payload !== 'object') {
    return { outcome: 'pending', tradeNo: null, status: null };
  }
  const rawTrade = typeof payload.tradeNo === 'string' || typeof payload.tradeNo === 'number'
    ? String(payload.tradeNo).trim() : '';
  const tradeNo = tradeNoPattern.test(rawTrade) ? rawTrade : null;
  const status = Number(payload.status);
  const secret = extractSupplierCard(payload.secret);
  if (status === 1 && tradeNo && secret) {
    return { outcome: 'delivered', tradeNo, secret, amount: String(payload.amount ?? '') };
  }
  return { outcome: 'pending', tradeNo, status: Number.isFinite(status) ? status : null };
}

function classifyOrderRejection(status, data) {
  const msg = typeof data?.msg === 'string' ? data.msg.trim() : '';
  if (status === 401 || status === 403 ||
      /^(?:INVALID_API_KEY|SCOPE_DENIED|ORDER_AMOUNT_LIMIT_EXCEEDED|IP_NOT_ALLOWED|SERVER_TO_SERVER_ONLY|STORE_API_THRESHOLD_NOT_MET)$/i.test(msg)) {
    return {
      outcome: 'rejected',
      reason: 'upstream_permission',
      alertKind: 'permission',
      httpStatus: 503,
      userMessage: '商城自动出货服务暂未就绪，已自动退回 BotGo 余额，请稍后再试。',
    };
  }
  if (status === 429) {
    if (/^ACCOUNT_BUSY$/i.test(msg)) {
      return { outcome: 'uncertain', reason: 'account_busy', alertKind: 'reconcile', httpStatus: 429 };
    }
    return {
      outcome: 'rejected',
      reason: 'supplier_busy',
      alertKind: 'supplier_busy',
      httpStatus: 429,
      userMessage: '当前下单人数较多，已自动退回 BotGo 余额，请稍后再试。',
    };
  }
  if (status === 404 || /^PRODUCT_UNAVAILABLE$/i.test(msg)) {
    return {
      outcome: 'rejected',
      reason: 'stock',
      alertKind: 'stock',
      httpStatus: 409,
      userMessage: '商品当前不可用，已自动退回 BotGo 余额，请刷新商品列表。',
    };
  }
  if (status === 200 && data?.code === 0) {
    if (/余额不足|insufficient|balance/i.test(msg)) {
      return {
        outcome: 'rejected',
        reason: 'upstream_balance',
        alertKind: 'balance',
        httpStatus: 503,
        userMessage: '商城暂时无法自动出货，已自动退回 BotGo 余额，请稍后再试。',
      };
    }
    if (/库存不足|无货|缺货|售罄|已下架|stock|sold\s*out/i.test(msg)) {
      return {
        outcome: 'rejected',
        reason: 'stock',
        alertKind: 'stock',
        httpStatus: 409,
        userMessage: '商品刚刚缺货，已自动退回 BotGo 余额，请刷新商品列表。',
      };
    }
    if (/上限|限额|权限|limit|denied/i.test(msg)) {
      return {
        outcome: 'rejected',
        reason: 'upstream_permission',
        alertKind: 'permission',
        httpStatus: 503,
        userMessage: '商城自动出货服务暂未就绪，已自动退回 BotGo 余额，请稍后再试。',
      };
    }
    return {
      outcome: 'rejected',
      reason: 'upstream_rejected',
      alertKind: 'checkout',
      httpStatus: 503,
      userMessage: '上游暂未出货，已自动退回 BotGo 余额，请稍后重试。',
    };
  }
  if (status === 400 || status === 410 || status === 422) {
    return {
      outcome: 'rejected',
      reason: 'upstream_rejected',
      alertKind: 'checkout',
      httpStatus: 503,
      userMessage: '上游暂未出货，已自动退回 BotGo 余额，请稍后重试。',
    };
  }
  return {
    outcome: 'uncertain',
    reason: status === 409 ? 'idempotency_conflict' : 'upstream_uncertain',
    alertKind: 'reconcile',
    httpStatus: status || 503,
  };
}

export async function createSupplierOrder(env, { productCode: code, requestNo, contact }) {
  const { transportError, redirected, status, data } = await partnerRaw(env, 'order', {
    shared_code: code,
    num: '1',
    contact,
    request_no: requestNo,
  }, 12_000);
  if (transportError || redirected || status >= 500 || status < 200) {
    return {
      outcome: 'uncertain',
      reason: transportError ? 'upstream_timeout' : 'upstream_uncertain',
      alertKind: 'reconcile',
      httpStatus: status || 503,
    };
  }
  if (status === 200 && data?.code === 200) {
    const receipt = parseSupplierReceipt(data.data);
    if (receipt.outcome === 'delivered') return receipt;
    return {
      outcome: 'uncertain',
      reason: 'upstream_unpaid',
      alertKind: 'reconcile',
      httpStatus: 503,
      tradeNo: receipt.tradeNo,
    };
  }
  return classifyOrderRejection(status, data);
}

export async function querySupplierOrder(env, { requestNo, tradeNo } = {}) {
  const params = {};
  if (requestNo) params.request_no = requestNo;
  if (tradeNo) params.tradeNo = tradeNo;
  if (!params.request_no && !params.tradeNo) {
    return { outcome: 'not_found' };
  }
  const { transportError, redirected, status, data } = await partnerRaw(env, 'orderStatus', params, 8_000);
  if (transportError || redirected || status >= 500 || status < 200) {
    return { outcome: 'error', reason: 'upstream_unavailable', httpStatus: status || 503 };
  }
  if (status === 404 || (status === 200 && data?.code === 0 && /ORDER_NOT_FOUND|不存在|未找到/i.test(String(data?.msg ?? '')))) {
    return { outcome: 'not_found' };
  }
  if (status === 200 && data?.code === 200) {
    return parseSupplierReceipt(data.data);
  }
  return { outcome: 'error', reason: 'upstream_error', httpStatus: status || 503 };
}

export async function checkCard(env, code) {
  const agentKey = env.YUNSHU_REDEEM_API_KEY?.trim();
  let result;
  if (agentKey && /^NCGPT-/i.test(code)) {
    const url = new URL('cdk/check', agentBase);
    url.searchParams.set('code', code);
    const { status, data } = await upstream(url, { headers: { 'x-agent-key': agentKey } });
    if (status === 401 || status === 403) throw new ShopError('卡密核验权限尚未开通。');
    if (status !== 200 && status !== 400 && status !== 404) throw new ShopError('卡密状态暂时不可用。');
    result = data;
  } else {
    result = await partner(env, 'check', { code });
  }
  if (!cardStates.has(result?.status)) throw new ShopError('暂时无法确认卡密状态，请到兑换页核对。');
  return { status: result.status };
}
