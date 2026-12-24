# 模钥指纹浏览器 (CloudDock)

面向多账号 Google Cloud / Vertex AI / AI Studio / Azure 场景的多会话隔离与指纹管理桌面工作台（支持 macOS Apple Silicon 与 Windows x64）。

## 核心能力
- **百号级会话隔离与 LRU 休眠**：每账号独立 Chromium 分区与 Cookie 存储，超上限自动休眠释放内存；左侧支持「详细模式 / 收起模式」一键切换与全宽账号大表（`⤢`）及 `⌘K / Ctrl+K` 极速搜号。
- **智能代理池与防泄漏**：32 国主流国家/时区检索与对齐、单 IP 绑定上限保护、全协议代理桥、断连硬熔断（Kill Switch）、全局 WebRTC 防泄漏；支持外置 C++ 指纹内核（`FingerprintChromium`）与正版 Chrome 独立隔离登录及安全回传。
- **统一单行资产与余额数据表**：GCP + AI Studio 24 币种双轨采集与实时汇率折算 USD、原地编辑邮箱/银行卡、1 卡 1 号防撞检测、表头排序、筛选实时合计、批量补录与防科学计数法 CSV 导出。
- **定时巡检与 Telegram 自动通知**：按分组定时/一键采集、汇总汇报、GCP / AI Studio 独立欠费预警与异常告警。
- **Vertex 自动化与内置工具**：Vertex API Key 与服务账号 JSON 自动化流程（含失效本地 JSON 自动清理）、内置 2FA 验证器、多国地址生成器、跨机 AES-256-GCM 加密备份包（`.cdvault`）与历史残留分区清理。

## 本地开发与构建
```bash
npm install
npm run dev
npm run typecheck && npx eslint --quiet . && npm run build
```
