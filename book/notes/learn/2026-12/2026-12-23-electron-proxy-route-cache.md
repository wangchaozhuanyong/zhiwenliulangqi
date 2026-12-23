---
description: 代理签名命中时仍需用 Chromium 路由解析确认分区代理生效
tags: [Electron, 代理池, 硬熔断, 直连]
---

# 用 Chromium 路由确认代理池绑定

扩展恢复和代理配置可能触发同一 Electron 分区的路由变化。代理池由现有代理引擎统一写入。签名命中时用 resolveProxy 核对该分区是否仍走预期转发桥。回归测试须在真实 Electron 分区发起请求，确认断网保护和实际转发都生效。
