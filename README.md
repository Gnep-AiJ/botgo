# BotGo

AI Agent 桌面客户端与 Web 对话服务。

**官网：[botgo.win](https://botgo.win)**

## 功能

- **桌面客户端**（Windows）：本地项目、文件与终端工具，MCP、Skills、子任务
- **Web 对话**：百科、医生、塔罗等专题对话，按需联网与生图，支持图片和视频附件
- **账户**：充值与用量明细，按实际用量计费

下载与使用请访问官网。

## 开发

需要 Node.js 22+。

```powershell
npm install
npm run dev        # 本地网站 http://127.0.0.1:4173
npm test           # 测试
npm run check      # 语法与构建检查
```

连接本地 Worker 调试 Web 对话：

```powershell
$env:BOTGO_DEV_API_ORIGIN = 'http://127.0.0.1:8787'
npm run dev
```

## 文档

- [项目地图](docs/PROJECT_MAP.md)
- [部署流程](DEPLOYMENT.md)
- [Web 对话：生图与停止](docs/WEB_CHAT_IMAGES.md)

## 配置说明

仓库中的数据库 ID、支付参数、回调地址和签名指纹均为占位值，部署时由 CI 注入。密钥和商户信息不要提交到仓库。
