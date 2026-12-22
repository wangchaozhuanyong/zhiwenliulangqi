---
description: 在模钥工作台用当前 Google Cloud 会话创建 Vertex 服务账号 JSON，核验文件后交付给操作者
status: implemented
---

# Vertex 服务账号 JSON 创建与下载

**开发分级 L。** 涉及共享 IPC、浏览器会话隔离、远端凭证创建和本机敏感文件交付。本文是交付给开发的方案。

## Step 0｜需求

用户在右侧登录 Google Cloud。右键左侧账号卡片，点击「生成 Vertex 服务账号 JSON」，确认 Google Cloud 项目、指定服务账号和保存位置。脚本在右侧操作，最终显示真实文件路径和「在 Finder 中显示」。每次操作绑定一个账号、一个项目、一个服务账号，产出一份原始 Google JSON。

复用「执行 VT API」的菜单风格、进度和会话校验，新建独立的服务账号 JSON 任务。结果类型用 `type: service_account` 标识，JSON 内容由 Google 生成。现有 API Key 流程继续使用原来的入口和凭证类型。首版不包含批量执行、替换旧 Key、组织权限变更或上传到中转。

## 操作顺序

1. **锁定目标。** 根据右键卡片的 `sessionId` 激活对应会话，再锁定右侧任务标签、`webContentsId` 和项目 ID。若右侧是账单总览，用原生项目选择窗口选项目。任务只接受当前登录身份有权操作的项目。
2. **预检服务账号。** 确认项目可访问、Vertex API `aiplatform.googleapis.com` 已启用、结算已关联，再进入 **IAM 和管理 → 服务账号**。选用用户指定的专用服务账号，校验邮箱和所属项目。若不存在，明确列出将要创建的账号和项目权限变更，确认后执行。模型调用用项目级 `roles/aiplatform.user`，或管理员预先配置的等效最小权限。创建密钥的操作者需要目标服务账号上的 `iam.serviceAccountKeys.create`，可由 `roles/iam.serviceAccountKeyAdmin` 提供。[Vertex 访问控制](https://docs.cloud.google.com/gemini/platform/models/access-control) · [服务账号密钥权限](https://docs.cloud.google.com/iam/docs/keys-create-delete)
3. **检查创建策略。** 核对 `iam.managed.disableServiceAccountKeyCreation` 和旧版 `iam.disableServiceAccountKeyCreation` 的有效状态。任一策略阻止创建或 IAM 不足时，停在对应页面，显示项目、策略 ID 和 Google 返回的原因。管理员处理后点「继续」，重新预检。之前 API Key 使用的 `iam.managed.disableServiceAccountApiKeyCreation` 和 `allowedServices` 不用于这一阶段。[Google 服务账号政策说明](https://docs.cloud.google.com/organization-policy/restrict-service-accounts)
4. **先准备下载，再提交创建。** 用原生文件选择器确认用户指定的绝对路径；取消选择则直接退出。确认目标无覆盖冲突，并先登记只属于当前任务和右侧标签的下载监听。进入 **服务账号 → 密钥 → 添加密钥 → 创建新密钥 → JSON → 创建**。点击一次即可。Google 在创建时提供私钥文件，已有的 Key 无法重新下载私钥。[Google Cloud 创建和下载密钥](https://docs.cloud.google.com/iam/docs/keys-create-delete#create)
5. **核验文件再交付。** 等对应下载真正完成。在主进程读取文件并检查 JSON 可解析、`type === "service_account"`、`project_id` 和 `client_email` 均匹配、`private_key_id` 和 `private_key` 存在。若控制台能看到新建密钥 ID，再核对该 ID。确认文件确实存在后显示「已下载」，返回文件名、绝对路径、项目和服务账号。只在用户点击时打开文件所在位置。
6. **区分下载和调用。** 文件通过校验只能证明凭证交付成功。需要验证时单独跑一次目标项目和区域的 Vertex `generateContent`，验收示例为 `global` 的 `gemini-4-carbon`。保留 HTTP 状态、耗时与是否返回文本。验证使用同一份文件，权限、模型地区或结算报错时保留原始分类。接入现有中转时选择 **Vertex AI → 服务账号 JSON**，区域跟随实际模型支持的地区。

## 下载与异常处理

| 场景 | 脚本行为 |
|---|---|
| 同一账号重复右键 | 回到在途任务，不重复点创建 |
| 用户切换账号、关闭任务标签、页面进入非官方域 | 暂停，保存脱敏进度，恢复时重新核对会话、项目和服务账号 |
| Google 创建已确认，但下载取消或中断 | 显示「密钥已创建，文件未收到」。回读并标识新密钥 ID，不自动再创建。由有权限的人员处置该条凭证后，显式发起新任务 |
| 创建请求超时或结果未知 | 对比创建前后的密钥列表，并以本次结果或 ID 作关联。结果不明确就保留「待回查」，禁止自动补点 |
| 文件异常或账号不匹配 | 不交付成功，不把其他下载误当成本次结果。给出失败原因和人工核对入口 |

## 接入代码

- 在 `src/main/sessions.ts` 的现有原生右键菜单增加「生成 Vertex 服务账号 JSON」，由 `WorkbenchSidebar.tsx` 发起对应任务。通过现有 CloudDock IPC 模式注册任务状态，保留 sender 校验。
- 复用 `src/main/modules/vt-api/session-guard.ts` 的会话绑定、右侧标签和生命周期检查，以及 Vertex API 启用预检。将服务账号页面操作和文件处理放在独立分支，创建完成条件与 API Key 分开。
- 主进程在该 Electron session 的 `will-download` 回调中核对发起页、目标任务和预期文件类型，仅认领一次下载。用 `setSavePath` 写到用户选定目录的独立临时文件，等 `done` 状态为 `completed` 后再校验并以不覆盖的方式原子提交到最终路径。主进程检查目标目录可写、最终文件权限仅限当前用户或等效 ACL。事件监听在完成、取消和失败时解绑。[Electron 下载事件和 DownloadItem](https://www.electronjs.org/docs/latest/api/download-item)
- 密钥正文只在 Google 下载文件和主进程校验时短暂读取；不经过 renderer、IPC、日志、截图或账单存储。状态与审计只记录阶段、文件名或路径、项目、服务账号和脱敏错误。流程中的每一项 Google 写操作只使用已登录身份及其现有授权。

## 验收与进度

- [x] 核对仓库现有 VT API 模块、右键入口和会话锁
- [x] 整理创建、下载、文件校验及故障恢复方案
- [x] 在隔离开发环境验证右键 A/B 账号不会串号，已有 API Key 功能可用
- [x] 完成主进程文件 0600 原子提交、JSON 五要素校验、RS256 单次 Vertex 调用测通与异常分支单测，并在隔离 `MSB_USER_DATA` 完成 `typecheck`、`eslint`、`build` 与 E2E 回归
- [x] 真机实测验证（账号 `mell909090909090@gmail.com`）：全自动生成 3 份服务账号 JSON（`0600` 原子落盘至 `~/Desktop/Vertex-JSON/mell909090909090@gmail.com/`），已完成 2026 控制台中文适配（`Agent Platform User` 角色名、`添加键 / 创建新密钥`、结算下拉选账号及结算项目配额上限识别），其中已绑定结算账号的 `gen-lang-client-0775531956` 实测 `global / gemini-4-carbon` 返回 `HTTP 200 · 4654ms · 已返回文本`
