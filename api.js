(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  const state = {
    baseUrl: `${location.origin}/api/v1`,
    models: [],
    defaultImageModel: null,
    activeSnippet: 'curl',
    signedIn: false,
    maxKeys: 5,
  };

  function formatTime(value) {
    if (!value) return '未使用';
    const d = new Date(`${String(value).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('zh-CN');
  }

  async function copyText(text, trigger, feedbackText = '已复制') {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const box = document.createElement('textarea');
      box.value = text;
      box.style.position = 'fixed';
      box.style.opacity = '0';
      document.body.appendChild(box);
      box.select();
      document.execCommand('copy');
      box.remove();
    }
    if (trigger) {
      const originText = trigger.dataset.originText || trigger.textContent;
      trigger.dataset.originText = originText;
      trigger.textContent = feedbackText;
      setTimeout(() => { trigger.textContent = originText; }, 1600);
    }
  }

  async function requestJson(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data.error || `请求失败（${response.status}）`);
      err.status = response.status;
      throw err;
    }
    return data;
  }

  function renderSnippets() {
    const model = state.models[0]?.id || 'gpt-6.2-sol';
    const imageModel = state.defaultImageModel?.id || 'gpt-image-2.6-flare';
    const base = state.baseUrl;
    const snippets = {
      curl: `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer YOUR_BOTGO_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${model}",\n    "messages": [{"role": "user", "content": "你好"}]\n  }'`,
      sdk: `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: "${base}",\n  apiKey: process.env.BOTGO_API_KEY\n});\n\nconst res = await client.responses.create({\n  model: "${model}",\n  input: "你好"\n});`,
      image: `curl ${base}/images/generations \\\n  -H "Authorization: Bearer YOUR_BOTGO_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${imageModel}",\n    "prompt": "A minimalist blue robot",\n    "size": "1024x1024",\n    "quality": "medium"\n  }'`,
    };
    $('snippet-code').textContent = snippets[state.activeSnippet] || snippets.curl;
  }

  function renderCatalog(data) {
    state.baseUrl = data.baseUrl || state.baseUrl;
    state.models = Array.isArray(data.models) ? data.models : [];
    state.defaultImageModel = data.defaultImageModel || null;
    $('api-base-url').textContent = state.baseUrl;

    const status = $('models-status');
    const wrap = $('models-table-wrap');
    const tbody = $('models-tbody');
    if (state.models.length) {
      tbody.innerHTML = state.models.map((m) => `<tr>
        <td><div class="api-model-cell"><strong>${esc(m.name)}</strong><button type="button" class="api-model-id" data-copy-model="${esc(m.id)}" title="点击复制模型 ID">${esc(m.id)}</button></div></td>
        <td><div class="api-price-cell"><span>$${Number(m.price.input).toFixed(2)} / $${Number(m.price.output).toFixed(2)}</span>${m.price.date ? `<small>${esc(m.price.date)}</small>` : ''}</div></td>
        <td><span class="api-mult-pill">${esc(m.multiplier)}</span></td>
      </tr>`).join('');
      wrap.hidden = false;
      status.textContent = '';
    } else {
      wrap.hidden = true;
      status.textContent = '暂无已发布模型。';
    }

    const imgWrap = $('image-table-wrap');
    const imgBody = $('image-tbody');
    if (state.defaultImageModel) {
      const im = state.defaultImageModel;
      imgBody.innerHTML = `<tr>
        <td><div class="api-model-cell"><strong>${esc(im.name)}</strong><button type="button" class="api-model-id" data-copy-model="${esc(im.id)}" title="点击复制模型 ID">${esc(im.id)}</button></div></td>
        <td><div class="api-price-cell"><span>$${Number(im.price.textInput)} / $${Number(im.price.imageInput)} / $${Number(im.price.imageOutput)}</span>${im.price.date ? `<small>${esc(im.price.date)}</small>` : ''}</div></td>
        <td><span class="api-mult-pill">${esc(im.multiplier)}</span></td>
      </tr>`;
      imgWrap.hidden = false;
    } else {
      imgWrap.hidden = true;
    }

    document.querySelectorAll('[data-copy-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        copyText(btn.dataset.copyModel);
        const hint = $('model-copy-status');
        hint.textContent = `已复制 ${btn.dataset.copyModel}`;
        setTimeout(() => { if (hint.textContent === `已复制 ${btn.dataset.copyModel}`) hint.textContent = ''; }, 1600);
      });
    });

    renderSnippets();
  }

  function renderKeys(data) {
    const keys = Array.isArray(data.keys) ? data.keys : [];
    const max = data.maxKeys || state.maxKeys;
    const perKey = data.concurrencyPerKey || 5;
    $('keys-quota').textContent = `已创建 ${keys.length} / ${max} · 单 Key ${perKey} 并发`;
    $('create-key-btn').disabled = keys.length >= max;

    const wrap = $('keys-table-wrap');
    const empty = $('keys-empty');
    if (!keys.length) {
      wrap.hidden = true;
      empty.hidden = false;
      $('keys-tbody').innerHTML = '';
      return;
    }
    empty.hidden = true;
    wrap.hidden = false;
    $('keys-tbody').innerHTML = keys.map((k) => `<tr>
      <td class="api-key-name"><strong>${esc(k.label)}</strong></td>
      <td class="api-key-prefix"><code class="api-key-code">${esc(k.key_prefix)}</code></td>
      <td class="api-key-used">${esc(formatTime(k.last_used_at))}</td>
      <td class="api-key-action api-right"><button type="button" class="api-btn api-btn--danger" data-revoke-key="${esc(k.id)}">撤销</button></td>
    </tr>`).join('');
    document.querySelectorAll('[data-revoke-key]').forEach((btn) => {
      btn.addEventListener('click', () => revokeKey(btn.dataset.revokeKey, btn));
    });
  }

  async function refreshKeys() {
    const data = await requestJson('/api/public-api/keys');
    renderKeys(data);
  }

  async function revokeKey(id, button) {
    if (!confirm('撤销后使用该 Key 的请求将立即失效，确定继续？')) return;
    const status = $('keys-status');
    button.disabled = true;
    status.dataset.error = 'false';
    status.textContent = '正在撤销…';
    try {
      await requestJson(`/api/public-api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      status.textContent = '已撤销。';
      await refreshKeys();
    } catch (err) {
      status.dataset.error = 'true';
      status.textContent = err.message;
      button.disabled = false;
    }
  }

  async function init() {
    renderSnippets();

    $('copy-base-url').addEventListener('click', (e) => copyText(state.baseUrl, e.currentTarget));
    $('copy-new-key').addEventListener('click', (e) => copyText($('new-key-value').textContent, e.currentTarget));
    $('copy-snippet').addEventListener('click', (e) => copyText($('snippet-code').textContent, e.currentTarget));

    document.querySelectorAll('[data-snippet]').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.activeSnippet = tab.dataset.snippet;
        document.querySelectorAll('[data-snippet]').forEach((t) => {
          t.setAttribute('aria-selected', String(t === tab));
        });
        renderSnippets();
      });
    });

    $('create-key-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const btn = $('create-key-btn');
      const status = $('keys-status');
      const label = $('key-label').value.trim();
      btn.disabled = true;
      status.dataset.error = 'false';
      status.textContent = '正在创建…';
      try {
        const res = await requestJson('/api/public-api/keys', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label }),
        });
        $('key-label').value = '';
        $('new-key-value').textContent = res.key;
        $('new-key-banner').hidden = false;
        status.textContent = '';
        await refreshKeys();
      } catch (err) {
        status.dataset.error = 'true';
        status.textContent = err.message;
        btn.disabled = false;
      }
    });

    try {
      const catalogData = await requestJson('/api/public-api/catalog');
      renderCatalog(catalogData);
    } catch (err) {
      const status = $('models-status');
      status.dataset.error = 'true';
      status.textContent = err.message || '模型加载失败。';
    }

    try {
      const accountData = await requestJson('/api/account');
      if (accountData?.account?.email) {
        state.signedIn = true;
        $('api-account').textContent = '账户 / 充值';
        $('api-balance').textContent = `¥${Number(accountData.account.credits || 0).toFixed(2)}`;
        $('api-balance-bar').hidden = false;
        $('create-key-form').hidden = false;
        $('keys-signin').hidden = true;
        await refreshKeys();
      } else {
        throw new Error('unauthenticated');
      }
    } catch {
      state.signedIn = false;
      $('api-account').textContent = '登录 / 注册';
      $('api-balance-bar').hidden = true;
      $('create-key-form').hidden = true;
      $('keys-signin').hidden = false;
      $('keys-table-wrap').hidden = true;
      $('keys-empty').hidden = true;
    }
  }

  init();
})();
