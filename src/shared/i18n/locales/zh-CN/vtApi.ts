// Vertex API Key 右键自动化文案（源语言 zh-CN）
export const vtApi = {
  menuEntry: '执行 VT API',
  steps: {
    lock_session: '锁定会话',
    select_project: '账号与项目',
    check_readiness: '结算与 API',
    handle_policy: '策略与权限',
    create_key: '凭证页创建',
    check_sa_permission: '核对调用权限',
    verify_call: '单测 Carbon',
    deliver: '交付密钥'
  },
  status: {
    idle: '空闲',
    locking_session: '正在切换并锁定账号会话…',
    selecting_project: '正在核对右上角登录邮箱与完整项目 ID…',
    checking_readiness: '正在检查企业结算账号关联与 aiplatform.googleapis.com…',
    handling_policy: '正在区分检查组织策略与建 Key IAM 权限…',
    creating_key: '正在通过「API 和服务 → 凭证」创建并绑定 vertex-express…',
    verifying_readback: '正在回到凭证列表核对名称、绑定账号与 API 限制…',
    checking_sa_permission: '正在从密钥详情读取绑定服务账号并核对调用权限…',
    granting_sa_role: '正在当前项目为绑定服务账号补授 roles/aiplatform.user…',
    testing_call: '正在使用原 Key 单测 global / gemini-4-carbon…',
    paused: '已暂停，等待人工处理',
    created: '已创建',
    created_syncing: '已创建（同步中）',
    verified_call: '已测通',
    verified_manual: '已测通',
    cancelled: '已停止',
    failed: '执行失败'
  },
  pauseReasons: {
    session_switched: '检测到当前激活账号已切换，任务已安全暂停；点「继续」将切回原账号并重新校验。',
    tab_switched: '检测到已切换离任务标签页，任务已暂停；点「继续」将回到锁定标签并复验。',
    tab_closed: '任务专用标签页已被关闭，任务已暂停；点「继续」将在原会话重新打开并核验。',
    unexpected_domain: '页面已离开 Google Cloud 官方控制台域，已停止自动化点击。',
    login_required: '当前账号未登录 Google Cloud 或登录态已过期，请在右侧完成登录后点「继续」。',
    mfa_required: '检测到 Google 身份重新验证（2FA / 密码确认），请在右侧完成后点「继续」。',
    tos_acceptance_required:
      '检测到首次进入 Google Cloud 需要接受服务条款，请在右侧同意 Google Cloud 服务条款后点「继续」。',
    project_access_denied: '当前登录身份无权访问所选项目或启用所需 API，请确认项目权限后点「继续」。',
    billing_restricted: '当前项目未关联企业结算账号或结算状态受限，请在右侧关联/处理结算后点「继续」。',
    policy_admin_required:
      '受组织策略 iam.managed.disableServiceAccountApiKeyCreation 拦截，当前身份缺少组织策略管理员权限。请交由授权管理员在目标项目保留强制执行、保留现有 allowedServices 并追加 aiplatform.googleapis.com 后点「继续」。',
    policy_complex:
      '检测到复杂继承策略或条件规则，为避免误改已停止自动写入。请由管理员处理后点「继续」。',
    key_create_iam_required:
      '组织策略未拦截，但当前登录账号缺少创建与绑定 Vertex API Key 所需的 IAM 权限。请按下方清单补齐项目级角色与目标 vertex-express 服务账号绑定角色后点「继续」。',
    vertex_express_sa_missing:
      '目标项目未找到预期的 vertex-express 服务账号，请在右侧确认或先在 Vertex AI 启用/初始化该服务账号后点「继续」。',
    dom_changed: '未能匹配到预期的 Google 控制台页面结构（可能已改版），已停在当前页保留状态。',
    ambiguous_control: '页面匹配到多个同名操作控件，为防误操作已停止点击，请人工核对。',
    write_unconfirmed_retryable:
      '创建请求超时或断连，经回读原项目确认尚未建出新密钥。可人工点击「重试创建」。',
    sa_binding_not_found:
      'Key 已创建，但未能从密钥详情页读取到实际绑定的服务账号。请在右侧确认密钥详情已完整加载后点「继续」重新核对（沿用原 Key，不会重复创建）。',
    sa_permission_missing:
      'Key 已创建，绑定服务账号缺少 Vertex 调用权限（aiplatform.endpoints.predict）。请确认在当前项目补授 roles/aiplatform.user 后点「继续」沿用原 Key 测通。',
    sa_iam_admin_required:
      'Key 已创建，绑定服务账号缺少 Vertex 调用权限（aiplatform.endpoints.predict），且当前登录账号无权在当前项目授权。请由管理员为该服务账号补授 roles/aiplatform.user 后点「继续」（沿用原 Key，不会重复创建）。',
    call_test_failed:
      'Key 已创建，但使用原 Key 在 global 单测 gemini-4-carbon 尚未返回 HTTP 200 与文本，暂未标记「已测通」。沿用原 Key，可稍候点「继续」或「重新核验」复测。'
  },
  dialogs: {
    enableApiTitle: '启用 Agent Platform API 确认',
    enableApiMessage: '项目「{projectId}」尚未启用 Agent Platform API（aiplatform.googleapis.com）。',
    enableApiDetail:
      '脚本将仅单独启用必需的 Agent Platform API（aiplatform.googleapis.com）这 1 个服务，不会像 Gemini 平台弹窗那样批量启用 Compute Engine 等 22 个无关 API。确认启用并继续创建 Vertex API Key？',
    enableApiConfirm: '确认启用并继续',
    cancel: '取消',
    projectPickerTitle: '选择要创建 Vertex API Key 的 Google Cloud 项目',
    projectPickerDesc: '账号「{account}」下检测到多个可访问项目或当前位于总览页，请以真实项目 ID 为准：',
    projectPickerSearchPlaceholder: '搜索项目名称或项目 ID…',
    projectPickerCurrentBadge: '当前页',
    projectPickerHealthyBadge: '正常',
    projectPickerViolatedBadge: '⚠️ 已暂停/异常',
    projectPickerPendingDeleteBadge: '⚠️ 待删除',
    projectPickerFilteredNotice: '已自动排除 {count} 个异常或待删除项目（下方置灰不可选）',
    projectPickerConfirm: '确认项目并继续',
    policySheetTitle: '确认组织策略变更（仅绑定当前项目）',
    policySheetDesc:
      '检测到项目「{projectId}」受策略 iam.managed.disableServiceAccountApiKeyCreation 拦截，当前身份具备策略编辑权限。',
    policyScopeLabel: '作用范围',
    policyScopeValue: '仅项目 {projectId}（不改组织级全局规则）',
    policyEnforcementLabel: '执行方式',
    policyEnforcementValue: '保持强制执行（Enforced），仅追加允许的服务',
    policyExistingLabel: '当前已确认的 allowedServices',
    policyExistingEmpty: '（空列表）',
    policyAppendLabel: '本次将追加的服务',
    policyConfirmBtn: '确认提交策略变更',
    saRoleSheetTitle: 'Key 已创建，绑定服务账号缺少 Vertex 调用权限',
    saRoleSheetDesc:
      '已从密钥详情读取到实际绑定的服务账号，核对发现其在当前项目缺少 aiplatform.endpoints.predict 权限。确认后将仅在当前项目补授 roles/aiplatform.user，并沿用原 Key 单测 gemini-4-carbon。',
    saRoleProjectLabel: '目标项目 ID',
    saRoleAccountLabel: '绑定服务账号邮箱',
    saRoleMissingPermLabel: '缺失权限与实测诊断',
    saRoleGrantLabel: '确认后将在当前项目补授的角色',
    saRoleGrantValue: 'roles/aiplatform.user（Vertex AI User · 仅当前项目）',
    saRoleConfirmBtn: '确认补授 roles/aiplatform.user'
  },
  actions: {
    resume: '继续',
    retryCreate: '重试创建',
    reverify: '重新核验',
    stop: '停止',
    close: '收起',
    openKeyDetails: '打开 Google 密钥详情',
    recordManualTest: '记录联通单测',
    alreadyRunningHint: '当前已有一项 VT API 任务在运行，已为你定位到该任务进度'
  }
}
