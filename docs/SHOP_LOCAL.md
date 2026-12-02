# GPT 商城本地联调

先按 [README](../README.md#开发) 启动本地网站。

在 Git 忽略的 `worker/.dev.vars` 中配置以下变量。商城零售价按美元月费乘以 7 固定为人民币金额。缺少对应美元档位的商品暂不可购买。

| 变量 | 用途 |
| --- | --- |
| `BOTGO_SHOP_ENABLED=1` | 开启商城接口。首页入口始终可见。 |
| `YUNSHU_SHOP_API_KEY` | 云枢商城密钥，用于只读商品、库存、报价及兼容卡密核验 |
| `YUNSHU_REDEEM_API_KEY` | 可选。申请独立兑换密钥后用于核验新卡密 |
| `AUTH_SECRET` / `UPSTREAM_CONFIG_KEY` | 沿用 Worker 的会话签名与加密配置。加密密钥更换前须迁移已有密文 |

先启动本地 Worker，再启动网站。以下命令使用隔离数据库。

```powershell
npm exec -- wrangler d1 migrations apply botgo --local --config worker/wrangler.jsonc --persist-to artifacts/verification/gpt-shop-local/d1
npm exec -- wrangler dev --local --config worker/wrangler.jsonc --ip 127.0.0.1 --port 8787 --persist-to artifacts/verification/gpt-shop-local/d1
```

打开 `http://127.0.0.1:4173/shop.html`。确认商品后需在购买须知弹窗点「同意并支付」，使用 BOTGO 可用余额付款。充值走原入口。管理员在「我的订单 → 管理发货」认领，逐单去云枢商城付款后填写上游订单号和卡密。未发货时可退回 BOTGO 余额。客户可在本站核验卡密，实际充值及订阅结果在上游兑换页确认。

隔离库可以通过项目现有的 `DEV_TEST_MODE` 和 `DEV_TEST_EMAIL` 使用本地测试登录。测试登录配置仅用于本机。

`node tests/shop.test.mjs` 使用模拟上游和隔离账户。后续发布沿用 `main` 的 GitHub Actions 和 Cloudflare Worker/Pages 工作流。发布前应配置 Worker Secrets，并应用 `0034_shop_orders.sql`。
