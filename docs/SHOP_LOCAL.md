# GPT 商城本地联调

先按 [README](../README.md#开发) 启动本地网站。

在 Git 忽略的 `worker/.dev.vars` 中配置以下变量。商城零售价按美元月费乘以 7 固定为人民币金额。缺少对应美元档位的商品暂不可购买。

| 变量 | 用途 |
| --- | --- |
| `BOTGO_SHOP_ENABLED=1` | 开启商城接口。首页入口始终可见。 |
| `YUNSHU_SHOP_API_KEY` | 云枢商城密钥（`ysu_…`，需开启购买权限并保持余额充足），用于查询目录/库存/报价、调用 `/partner/v1/order` 自动下单及 `/partner/v1/orderStatus` 查单 |
| `YUNSHU_REDEEM_API_KEY` | 独立兑换密钥（`ak_…`），用于核验 `NCGPT-` 卡密状态 |
| `AUTH_SECRET` / `UPSTREAM_CONFIG_KEY` | 沿用 Worker 的会话签名与加密配置。加密密钥更换前须迁移已有密文 |

先启动本地 Worker，再启动网站。以下命令使用隔离数据库。

```powershell
npm exec -- wrangler d1 migrations apply botgo --local --config worker/wrangler.jsonc --persist-to artifacts/verification/gpt-shop-local/d1
npm exec -- wrangler dev --local --config worker/wrangler.jsonc --ip 127.0.0.1 --port 8787 --persist-to artifacts/verification/gpt-shop-local/d1
```

打开 `http://127.0.0.1:4173/shop.html`。确认商品后需在购买须知弹窗点「同意并支付」，使用 BOTGO 可用余额付款：
- 正常情况下服务端会立即携带唯一 `request_no` 调用云枢 `POST /partner/v1/order` 自动扣上游余额下单，并将返回的卡密加密入库、即时发货，用户可当场查看卡密。
- 若上游明确拒绝（如上游余额不足、缺货、未开购买权限、限流），系统自动退回用户 BOTGO 余额并发送管理员告警邮件。
- 若上游超时或返回 5xx（结果未知），系统不盲退，先查一次 `/partner/v1/orderStatus`；仍未确认时保持「自动出货中」，用户刷新「我的订单」或管理员在「订单管理」点「同步查单」可自动补回卡密，也保留「重试自动下单」「手动补录」「退款」作为异常兜底。

隔离库可以通过项目现有的 `DEV_TEST_MODE` 和 `DEV_TEST_EMAIL` 使用本地测试登录。测试登录配置仅用于本机。

`node tests/shop.test.mjs` 使用模拟上游和隔离账户。后续发布沿用 `main` 的 GitHub Actions 和 Cloudflare Worker/Pages 工作流。发布前应确保 `YUNSHU_SHOP_API_KEY` 已开启购买权限与足够余额，并应用 `0039_shop_auto_fulfillment.sql`。
