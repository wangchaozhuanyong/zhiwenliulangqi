// Vertex 服务账号 JSON 创建与下载文案（源语言 zh-CN）
export const vtSa = {
  menuEntry: '生成 Vertex 服务账号 JSON',
  steps: {
    lock_target: '锁定目标',
    precheck_sa: '预检服务账号',
    check_policy: '检查创建策略',
    prepare_and_create: '下载并创建',
    verify_and_deliver: '核验交付',
    verify_call: '调用验证'
  },
  status: {
    idle: '空闲',
    locking_session: '正在切换并锁定账号会话…',
    selecting_project: '正在核对 Google Cloud 项目…',
    creating_project: '正在自动创建新项目并绑定结算…',
    linking_billing: '正在为项目关联结算账号…',
    checking_readiness: '正在检查项目权限、结算与 Vertex AI API…',
    selecting_service_account: '正在读取项目服务账号列表…',
    creating_service_account: '正在创建专用服务账号并授予最小权限…',
    checking_policy: '正在检查服务账号密钥创建策略…',
    awaiting_save_path: '等待选择 JSON 保存路径…',
    creating_key: '正在点击创建 JSON 密钥（仅点一次）…',
    downloading_key: '正在等待 Google 私钥 JSON 下载完成…',
    verifying_file: '正在主进程核验 JSON 结构与账号归属…',
    testing_calls: '正在自动对已生成的 JSON 发起单次 Vertex 测通…',
    paused: '已暂停，等待处理',
    downloaded: '已下载',
    key_created_file_missing: '密钥已创建，文件未收到',
    pending_readback: '待回查',
    verified_call: '已测通',
    cancelled: '已停止',
    failed: '执行失败'
  },
  pauseReasons: {
    session_switched: '检测到已切换至其他账号，任务已安全暂停；点「继续」切回原账号并重新校验。',
    tab_switched: '检测到右侧已切换离任务标签，任务已暂停；点「继续」回到任务标签并复验。',
    tab_closed: '任务专用标签已关闭，任务已暂停；点「继续」在原会话重新打开并核对项目与服务账号。',
    unexpected_domain: '页面已进入非 Google Cloud 官方域，已停止自动化操作。',
    login_required: '当前账号未登录 Google Cloud 或登录已过期，请在右侧登录后点「继续」。',
    mfa_required: '检测到 Google 安全验证（2FA），请在右侧完成后点「继续」。',
    project_access_denied: '当前登录身份无权访问所选项目，请确认权限后点「继续」。',
    billing_restricted: '当前项目未关联结算或结算状态受限，请处理后点「继续」。',
    iam_insufficient:
      '当前身份缺少创建服务账号或密钥所需权限（如 iam.serviceAccountKeys.create / roles/iam.serviceAccountKeyAdmin），请管理员处理后点「继续」。',
    policy_blocked:
      '项目受组织策略阻止创建服务账号密钥（iam.managed.disableServiceAccountKeyCreation 或 iam.disableServiceAccountKeyCreation），请管理员处理后点「继续」重新预检。',
    sa_email_mismatch: '目标服务账号邮箱与所选项目不匹配，已中止后续写入操作。',
    download_missing_after_create:
      'Google 侧已确认创建新密钥，但本地下载取消或中断。请先由有权限人员在控制台处置该密钥，再显式发起新任务（禁止自动补建）。',
    write_unconfirmed_readback:
      '创建请求超时或结果不明确，已停止自动重试。请点击「回查密钥」对比控制台密钥列表或人工核对。',
    file_validation_failed:
      '下载文件未通过校验（JSON 损坏、type 非 service_account、项目/服务账号不匹配或缺少私钥字段），未交付成功，请人工核对。',
    dom_changed: '未能匹配预期的 Google Cloud 页面控件（可能已改版），已停在当前页保留状态。',
    ambiguous_control: '页面匹配到多个同名操作控件，为防误点已暂停，请人工核对后继续。'
  },
  dialogs: {
    projectPickerTitle: '选择要生成 Vertex 服务账号 JSON 的 Google Cloud 项目',
    projectPickerDesc: '账号「{account}」下检测到多个可用健康项目，请选择目标项目（以真实项目 ID 为准）：',
    enableApiTitle: '启用 Vertex AI API 确认',
    enableApiMessage: '项目「{projectId}」尚未启用 Vertex AI API（aiplatform.googleapis.com）。',
    enableApiDetail:
      '是否允许脚本在当前锁定项目的 Google 控制台页点击一次「启用」按钮，并在启用后继续生成服务账号 JSON？',
    enableApiConfirm: '确认启用并继续',
    saveTitle: '选择 Vertex 服务账号 JSON 保存位置',
    saveButton: '确认保存位置',
    saSheetTitle: '确认项目专用服务账号（type: service_account）',
    saSheetDesc: '项目「{projectId}」（账号 {account}）：选择已有专用服务账号，或确认新建并授予最小调用角色。',
    saModeExisting: '选用已有服务账号',
    saModeCreate: '新建专用服务账号',
    saExistingEmpty: '当前项目未发现可用的专用服务账号，请切换到「新建专用服务账号」。',
    saIdLabel: '服务账号 ID（6–30 位小写字母/数字/连字符）',
    saDisplayNameLabel: '显示名称（可选）',
    saPreviewEmailLabel: '将创建的服务账号邮箱',
    saRolePreviewLabel: '将授予的项目级权限变更',
    saRolePreviewValue: '{role}（Vertex AI User，仅绑定项目 {projectId}）',
    saConfirmExisting: '使用所选服务账号并继续',
    saConfirmCreate: '确认创建账号并授予权限',
    cancel: '取消'
  },
  actions: {
    resume: '继续',
    recheckReadback: '回查密钥',
    stop: '停止',
    close: '收起',
    revealInFinder: '在 Finder 中显示',
    openKeysConsole: '打开控制台密钥页',
    testCall: '单次测通',
    testingCall: '测通中…',
    alreadyRunningHint: '当前已有一项服务账号 JSON 任务在进行中，已为你定位到该任务进度'
  }
}
