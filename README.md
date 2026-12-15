# BotGo

AI Agent 桌面客户端、Web 对话、开放 API 与 GPT 订阅商城。

**官网：[https://botgo.win](https://botgo.win)**

## 功能

- **桌面客户端（Windows）**：本地文件、终端、MCP、Skills 与子任务协作
- **Web 对话**：多模型专题对话、联网检索、图片生成与附件分析
- **开放 API**：OpenAI 兼容接口（`https://botgo.win/api/v1`），按量计费
- **GPT 订阅商城**：余额支付自动发卡，支持卡密核验与自助兑换

## 本地开发

需要 Node.js 22+：

```powershell
npm install
npm run dev      # 启动本地网站 http://127.0.0.1:4173
npm test         # 运行测试
npm run check    # 语法与构建检查
```

## 说明

仓库中所有数据库 ID、商户参数和联系方式均为占位值，生产密钥与配置在部署时通过 CI / Cloudflare Secrets 注入。
