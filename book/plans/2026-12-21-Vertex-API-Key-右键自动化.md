---
description: 在模钥工作台右键运行 Vertex API Key 创建流程，复用该账号登录态并核验项目和密钥范围
status: implemented
---

# Vertex API Key 右键自动化

**开发分级 L。** 涉及共享 IPC、会话隔离和第三方页面写入。核心实现与隔离环境回归已完成；待用户在真机登录目标项目后完成单次 `gemini-4-carbon` 联通单测验收。

## Step 0｜需求简报

用户先在模钥指纹浏览器右侧登录 Google Cloud。右键左侧目标账号卡片，选择「执行 VT API」，脚本在右侧显示操作过程和进度。成功后打开该项目的密钥详情，用户可以用 Google 原生按钮复制这把 Vertex API Key。账号正常、项目明确且权限齐全时，脚本从入口运行到结果页。

首版面向单账号、单项目、单次操作。凭证是限制到 Vertex 的标准 Google Cloud API Key。批量执行、账单采集、中转配置、账号登录和会话代理配置属于其他流程。Google Cloud 项目访问、结算资格与组织策略权限由 Google Cloud 按当前登录身份校验。

## 现有代码接入点

| 位置 | 开发动作 |
|---|---|
| `src/renderer/src/modules/workbench/WorkbenchSidebar.tsx` | 卡片已有 `onContextMenu` 和 `onRowMenuAction`。复用现有会话切换，在工作台显示当前步骤、暂停原因和停止入口。 |
| `src/main/sessions.ts`、`src/shared/sessions.ts` | 在现有 Electron 原生行菜单增加「执行 VT API」，使用现有动作分发和主窗口来源校验，带上右键卡片的会话 ID。若菜单在其他界面复用，只在工作台上下文显示此项。 |
| `src/main/modules/registry.ts`、`src/preload/modules/clouddock.ts` | 按现有模块方式注册主进程任务。preload 只暴露启动、取消、状态和打开结果页所需的受限接口，状态里只含项目和凭证资源信息。 |
| `src/main/browser/registry.ts`、`src/main/modules/billing/index.ts` | 复用浏览器注册表和生命周期事件。参考 `readActivePage` 的会话、网页校验；Vertex 创建流程独立于账单模块。 |
| `src/shared/i18n/` | 新增菜单、进度及错误文案，按现有语言字典同步。 |

## 执行流程

1. **锁定会话。** 使用右键菜单携带的 `sessionId`。切到该卡片并等待右侧会话切换完成，再取得该会话的标签。已休眠的会话走现有恢复流程。运行中锁定 `sessionId / windowId / tabId / webContents.id`。在同一会话的右侧新开任务标签，保留原来的账单页。用户切到其他账号、换掉目标标签或关闭标签时暂停，继续前重新校验。仅允许一项 VT API 任务运行，重复点击显示同一项任务进度。
2. **确认项目。** 从当前 Google Cloud 页面读取项目 ID，再和控制台项目选择器核对。页面是账单总览或存在多个项目时，弹出仓库现有样式的原生选择窗口，让用户从当前登录身份有访问权的项目中选择。账号卡片名称只用于展示，项目以 Google 控制台显示的真实 ID 为准。
3. **检查可用性。** 核实页面处于登录状态、角色允许访问该项目、`aiplatform.googleapis.com` 已启用。未启用时，把启用动作列入项目信息确认。登录过期、需要二次验证、项目不可访问或结算受限时暂停，并把页面留在需要处理的位置。
4. **处理策略。** 打开项目的 Gemini 平台 API 密钥页。创建按钮可用就进入第 5 步。若因 `iam.managed.disableServiceAccountApiKeyCreation` 拦截且当前身份有策略编辑权限，显示本次变更摘要并在用户确认后提交。变更只绑定所选项目，规则保持强制执行，在能确认的现有 `allowedServices` 上追加 `aiplatform.googleapis.com`。发现复杂继承、条件规则或权限不足时暂停，由管理员处理后点「继续」，脚本重新读取有效策略。提交后等控制台确认生效再继续。
5. **创建并回读。** 在项目的 Google 官方密钥页点击一次「创建 API 密钥」。如果请求超时或连接断开，先在原项目回查新凭证或创建结果，能确认未创建才允许用户重试。验证原项目、凭证名称或资源 ID、限制为 Gemini 平台 API，全部匹配才显示「已创建」。如果仅能确认创建后尚在同步，保留具体状态。
6. **核对绑定服务账号调用权限并确认补授。** 创建后从 Key 详情读取实际绑定的服务账号邮箱（如 `vertex-express@<project>.iam.gserviceaccount.com`），核对它在当前项目是否具备 `aiplatform.endpoints.predict`（同时结合项目 IAM 角色核验与原 API Key 单次 `global / gemini-4-carbon` 探针识别 `403 aiplatform.endpoints.predict`）。缺权限时在工作台显示「Key 已创建，绑定服务账号缺少 Vertex 调用权限」并列出项目 ID 和服务账号邮箱：当前登录账号有权授权则经原生确认 Sheet 后在当前项目单次补授 `roles/aiplatform.user`；无权授权则暂停（`sa_iam_admin_required`），待管理员处理后点「继续」沿用原 Key 续跑。
7. **等待权限生效并用原 Key 单测 `gemini-4-carbon`。** 补授后按梯度等待 IAM 传播，全程沿用同一把原 Key（保持 `x-goog-api-key` 认证，严禁重复创建 Key）在 `global` 单测 `gemini-4-carbon`；只有返回 **HTTP 200 且响应包含非空正文文本** 时才标记「已测通」（`verified_call`），否则保留「已创建」并提示具体分类错误。
8. **交付。** 工作台显示项目 ID、密钥名称、脱敏标识、绑定服务账号、单测摘要与「打开 Google 密钥详情」。在对应右侧标签展示 Google 原生密钥详情，由用户使用 Google 的复制按钮；自有界面、IPC 与日志严格脱敏（同时覆盖 `AIza...` 与 `AQ....` 格式），原 Key 仅在主进程内存短暂持有供单测，交付/取消/销毁时立刻清空。

此前两个项目实测分别覆盖「现有权限可编辑策略」和「有组织管理员身份，但缺组织策略管理员权限」。第二种进入等待管理员分支。组织级 IAM 的临时授予和撤回由管理员按既有权限流程完成，脚本在用户恢复任务时重新检查项目策略。[Google Cloud 创建密钥及排障](https://docs.cloud.google.com/gemini/platform/models/start/api-keys#troubleshoot-api-key-creation)

## 实现约束

- 主进程校验 IPC 来源为工作台主窗，验证会话和目标浏览器页归属。每次导航和点击前核对 Google 官方 HTTPS 域、项目 ID 和当前任务绑定。运行器只调用内置的固定步骤，IPC 不接收任意脚本、选择器或导航地址。
- 在现有 `WebContentsView` 和原账号 partition 中和 Google 官方页面交互。选择器按控件语义、页面标识和受支持语言匹配。页面结构改版、匹配到多个控件或关键字段不一致时，停在出错页并保留可恢复状态。
- 确认动作复用主进程原生弹窗或选择窗口。进度留在工作台，记录阶段、时间与脱敏失败原因。密钥值留在 Google 原生页面，应用日志、IPC、数据文件、截图和录屏自动化均避开密钥正文。测试和验收使用专用项目或隔离环境。
- 网络错误只允许在只读查询阶段有限重试。写入后通过回读判断结果，避免重复建 Key、覆盖已有配置或误操作另一个账号。停止只拦截尚未提交的动作，已提交的变化按回读状态报告。

## 开发顺序与验收

1. 先完成右键入口、会话绑定和只读预检。用两个会话验收，从左侧右键 B 账号时，即使右侧原先是 A，也只在 B 的独立会话中继续。
2. 接入创建页、进度和结果回读。覆盖创建按钮可用、策略拦截但可编辑、策略编辑权限不足三条路径。在已有凭证的项目验证不会误用旧 Key。
3. 覆盖登录失效、误选项目、切换会话、重复点击、超时后回读、取消和页面结构变动。账单读取及定时采集继续走已有入口，和 VT API 任务独立。
4. 执行 `npm run typecheck`、`npm run lint`，按仓库指引在隔离的 `MSB_USER_DATA` 下用 `npm run dev:agent` 验证。真机验收用目标项目新 Key 单测一次 `gemini-4-carbon`，单独记录项目、区域和成功或失败结果。现有中转部署区域字段采用 `{"default":"global"}` 这一映射，凭证字段使用 API Key。

## Todo List

- [x] 核对真实仓库、右键入口、会话隔离和账单模块的现有接口
- [x] 整理方案和两种权限分支
- [x] 工作台入口、执行器及 Google 官方页面联调
- [x] 在隔离环境完成回归（`MSB_USER_DATA` + `--agent-debug` 双会话隔离 / 重复点击单飞 / 切号暂停恢复 / 取消与收起 / 脱敏与白名单单测）
- [x] 开发审查及项目文档回写（`npm run typecheck`、`npm run lint`、`npm run build` 全绿）
- [x] 补齐 Key 绑定服务账号 `aiplatform.endpoints.predict` 权限核验、用户确认补授 `roles/aiplatform.user` / 管理员暂停分支、以及复用原 Key（`x-goog-api-key`）在 `global` 单测 `gemini-4-carbon`（仅 HTTP 200 且有非空文本才标「已测通」）
- [x] 自动化单测覆盖 403 `aiplatform.endpoints.predict` 识别、补权后沿用原 Key 200+文本测通、空文本/纯 thinking 拒标、`AIza`/`AQ.` 脱敏及 IAM 角色匹配
- [ ] 真机目标项目实测：选一个绑定服务账号缺少 `aiplatform.endpoints.predict` 的项目完整跑一遍，确认识别 403、提示正确授权对象并在补权后用同一把原 Key 测通

## 实际实现文件清单

- 共享契约与弹窗类型：`src/shared/modules/vt-api.contract.ts`、`src/shared/modules/clouddock.contract.ts`、`src/shared/sessions.ts`、`src/shared/dialog.ts`
- 三语国际化：`src/shared/i18n/locales/{zh-CN,zh-TW,en-US}/vtApi.ts` 与 `sessions.ts`
- 主进程引擎：`src/main/modules/vt-api/{index.ts,session-guard.ts,page-ops.ts,call-test.ts,redaction.ts}`、`src/main/sessions.ts`、`src/main/workspacePickerWindow.ts`、`src/main/browser/{manager.ts,registry.ts}`、`src/main/modules/{registry.ts,storage/index.ts}`
- Preload 与渲染层：`src/preload/modules/clouddock.ts`、`src/renderer/src/modules/store.ts`、`src/renderer/src/modules/workbench/{VtApiTaskBar.tsx,WorkbenchSidebar.tsx}`、`src/renderer/src/modules/CloudDockShell.tsx`、`src/renderer/src/components/{VtApiSheets.tsx,WorkspacePickerWindow.tsx}`
