// Vertex API Key 右鍵自動化文案（zh-TW）
import type { Dictionary } from '../../index'

export const vtApi: Dictionary['vtApi'] = {
  menuEntry: '執行 VT API',
  steps: {
    lock_session: '鎖定會話',
    select_project: '帳號與專案',
    check_readiness: '結算與 API',
    handle_policy: '策略與權限',
    create_key: '憑證頁建立',
    check_sa_permission: '核對呼叫權限',
    verify_call: '單測 Carbon',
    deliver: '交付金鑰'
  },
  status: {
    idle: '閒置',
    locking_session: '正在切換並鎖定帳號會話…',
    selecting_project: '正在核對右上角登入信箱與完整專案 ID…',
    checking_readiness: '正在檢查企業結算帳號關聯與 aiplatform.googleapis.com…',
    handling_policy: '正在區分檢查組織策略與建立金鑰 IAM 權限…',
    creating_key: '正在透過「API 和服務 → 憑證」建立並綁定 vertex-express…',
    verifying_readback: '正在回到憑證清單核對名稱、綁定帳號與 API 限制…',
    checking_sa_permission: '正在從金鑰詳情讀取綁定服務帳號並核對呼叫權限…',
    granting_sa_role: '正在目前專案為綁定服務帳號補授 roles/aiplatform.user…',
    testing_call: '正在使用原 Key 單測 global / gemini-4-carbon…',
    paused: '已暫停，等待人工處理',
    created: '已建立',
    created_syncing: '已建立（同步中）',
    verified_call: '已測通',
    verified_manual: '已測通',
    cancelled: '已停止',
    failed: '執行失敗'
  },
  pauseReasons: {
    session_switched: '偵測到目前作用中帳號已切換，任務已安全暫停；按「繼續」將切回原帳號並重新校驗。',
    tab_switched: '偵測到已切換離開任務分頁，任務已暫停；按「繼續」將回到鎖定分頁並複驗。',
    tab_closed: '任務專用分頁已被關閉，任務已暫停；按「繼續」將在原會話重新開啟並核驗。',
    unexpected_domain: '頁面已離開 Google Cloud 官方主控台網域，已停止自動化點擊。',
    login_required: '目前帳號未登入 Google Cloud 或登入態已過期，請在右側完成登入後按「繼續」。',
    mfa_required: '偵測到 Google 身分重新驗證（2FA / 密碼確認），請在右側完成後按「繼續」。',
    tos_acceptance_required:
      '偵測到首次進入 Google Cloud 需接受服務條款，請在右側同意 Google Cloud 服務條款後按「繼續」。',
    project_access_denied: '目前登入身分無權存取所選專案或啟用所需 API，請確認專案權限後按「繼續」。',
    billing_restricted: '目前專案未關聯企業結算帳號或結算狀態受限，請在右側處理結算後按「繼續」。',
    policy_admin_required:
      '受組織策略 iam.managed.disableServiceAccountApiKeyCreation 攔截，目前身分缺少組織策略管理員權限。請交由授權管理員在目標專案維持強制執行、保留現有 allowedServices 並追加 aiplatform.googleapis.com 後按「繼續」。',
    policy_complex:
      '偵測到複雜繼承策略或條件規則，為避免誤改已停止自動寫入。請由管理員處理後按「繼續」。',
    key_create_iam_required:
      '組織策略未攔截，但目前登入帳號缺少建立與綁定 Vertex API Key 所需的 IAM 權限。請按下方清單補齊專案級角色與目標 vertex-express 服務帳號綁定角色後按「繼續」。',
    vertex_express_sa_missing:
      '目標專案未找到預期的 vertex-express 服務帳號，請在右側確認或先初始化該服務帳號後按「繼續」。',
    dom_changed: '未能符合預期的 Google 主控台頁面結構（可能已改版），已停在目前頁面保留狀態。',
    ambiguous_control: '頁面符合多個同名操作控制項，為防誤操作已停止點擊，請人工核對。',
    write_unconfirmed_retryable:
      '建立請求逾時或斷線，經回讀原專案確認尚未建出新金鑰。可人工點擊「重試建立」。',
    sa_binding_not_found:
      'Key 已建立，但未能從金鑰詳情頁讀取到實際綁定的服務帳號。請在右側確認金鑰詳情已完整載入後按「繼續」重新核對（沿用原 Key，不會重複建立）。',
    sa_permission_missing:
      'Key 已建立，綁定服務帳號缺少 Vertex 呼叫權限（aiplatform.endpoints.predict）。請確認在目前專案補授 roles/aiplatform.user 後按「繼續」沿用原 Key 測通。',
    sa_iam_admin_required:
      'Key 已建立，綁定服務帳號缺少 Vertex 呼叫權限（aiplatform.endpoints.predict），且目前登入帳號無權在目前專案授權。請由管理員為該服務帳號補授 roles/aiplatform.user 後按「繼續」（沿用原 Key，不會重複建立）。',
    call_test_failed:
      'Key 已建立，但使用原 Key 在 global 單測 gemini-4-carbon 尚未回傳 HTTP 200 與文字，暫未標記「已測通」。沿用原 Key，可稍候按「繼續」或「重新核驗」複測。'
  },
  dialogs: {
    enableApiTitle: '啟用 Vertex AI API 確認',
    enableApiMessage: '專案「{projectId}」尚未啟用 Vertex AI API（aiplatform.googleapis.com）。',
    enableApiDetail:
      '是否允許腳本在目前鎖定專案的 Google 主控台頁點擊一次「啟用」按鈕，並在啟用完成後繼續建立 Vertex API Key？',
    enableApiConfirm: '確認啟用並繼續',
    cancel: '取消',
    projectPickerTitle: '選擇要建立 Vertex API Key 的 Google Cloud 專案',
    projectPickerDesc: '帳號「{account}」下偵測到多個可存取專案或目前位於總覽頁，請以真實專案 ID 為準：',
    projectPickerSearchPlaceholder: '搜尋專案名稱或專案 ID…',
    projectPickerCurrentBadge: '目前頁面',
    projectPickerHealthyBadge: '正常',
    projectPickerViolatedBadge: '⚠️ 已暫停/異常',
    projectPickerPendingDeleteBadge: '⚠️ 待刪除',
    projectPickerFilteredNotice: '已自動排除 {count} 個異常或待刪除專案（下方置灰不可選）',
    projectPickerConfirm: '確認專案並繼續',
    policySheetTitle: '確認組織策略變更（僅綁定目前專案）',
    policySheetDesc:
      '偵測到專案「{projectId}」受策略 iam.managed.disableServiceAccountApiKeyCreation 攔截，目前身分具備策略編輯權限。',
    policyScopeLabel: '作用範圍',
    policyScopeValue: '僅專案 {projectId}（不改組織級全域規則）',
    policyEnforcementLabel: '執行方式',
    policyEnforcementValue: '維持強制執行（Enforced），僅追加允許的服務',
    policyExistingLabel: '目前已確認的 allowedServices',
    policyExistingEmpty: '（空清單）',
    policyAppendLabel: '本次將追加的服務',
    policyConfirmBtn: '確認提交策略變更',
    saRoleSheetTitle: 'Key 已建立，綁定服務帳號缺少 Vertex 呼叫權限',
    saRoleSheetDesc:
      '已從金鑰詳情讀取到實際綁定的服務帳號，核對發現其在目前專案缺少 aiplatform.endpoints.predict 權限。確認後將僅在目前專案補授 roles/aiplatform.user，並沿用原 Key 單測 gemini-4-carbon。',
    saRoleProjectLabel: '目標專案 ID',
    saRoleAccountLabel: '綁定服務帳號信箱',
    saRoleMissingPermLabel: '缺少權限與實測診斷',
    saRoleGrantLabel: '確認後將在目前專案補授的角色',
    saRoleGrantValue: 'roles/aiplatform.user（Vertex AI User · 僅目前專案）',
    saRoleConfirmBtn: '確認補授 roles/aiplatform.user'
  },
  actions: {
    resume: '繼續',
    retryCreate: '重試建立',
    reverify: '重新核驗',
    stop: '停止',
    close: '收合',
    openKeyDetails: '開啟 Google 金鑰詳情',
    recordManualTest: '記錄聯通單測',
    alreadyRunningHint: '目前已有一項 VT API 任務在執行，已為你定位到該任務進度'
  }
}
