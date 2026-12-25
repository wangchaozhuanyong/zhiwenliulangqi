// Vertex 服务账号 JSON 创建与下载文案（zh-TW 字典）
import type { Dictionary } from '../../index'

export const vtSa: Dictionary['vtSa'] = {
  menuEntry: '產生 Vertex 服務帳號 JSON',
  steps: {
    lock_target: '鎖定目標',
    precheck_sa: '預檢服務帳號',
    check_policy: '檢查建立策略',
    prepare_and_create: '下載並建立',
    verify_and_deliver: '核驗交付',
    verify_call: '呼叫驗證'
  },
  status: {
    idle: '空閒',
    locking_session: '正在切換並鎖定帳號會話…',
    selecting_project: '正在核對 Google Cloud 專案…',
    creating_project: '正在自動建立新專案並綁定帳單…',
    linking_billing: '正在為專案關聯帳單帳號…',
    checking_readiness: '正在檢查專案權限、帳單與 Vertex AI API…',
    selecting_service_account: '正在讀取專案服務帳號清單…',
    creating_service_account: '正在建立專用服務帳號並授予最小權限…',
    checking_policy: '正在檢查服務帳號金鑰建立策略…',
    awaiting_save_path: '等待選擇 JSON 儲存路徑…',
    creating_key: '正在點擊建立 JSON 金鑰（僅點一次）…',
    downloading_key: '正在等待 Google 私鑰 JSON 下載完成…',
    verifying_file: '正在主程序核驗 JSON 結構與帳號歸屬…',
    testing_calls: '正在自動對已產生的 JSON 發起單次 Vertex 測通…',
    paused: '已暫停，等待處理',
    downloaded: '已下載',
    key_created_file_missing: '金鑰已建立，檔案未收到',
    pending_readback: '待回查',
    verified_call: '已測通',
    cancelled: '已停止',
    failed: '執行失敗'
  },
  pauseReasons: {
    session_switched: '偵測到已切換至其他帳號，任務已安全暫停；點「繼續」切回原帳號並重新校驗。',
    tab_switched: '偵測到右側已切換離任務分頁，任務已暫停；點「繼續」回到任務分頁並複驗。',
    tab_closed: '任務專用分頁已關閉，任務已暫停；點「繼續」在原會話重新開啟並核對專案與服務帳號。',
    unexpected_domain: '頁面已進入非 Google Cloud 官方網域，已停止自動化操作。',
    login_required: '目前帳號未登入 Google Cloud 或登入已過期，請在右側登入後點「繼續」。',
    mfa_required: '偵測到 Google 安全驗證（2FA），請在右側完成後點「繼續」。',
    project_access_denied: '目前登入身分無權存取所選專案，請確認權限後點「繼續」。',
    billing_restricted: '目前專案未關聯帳單或帳單狀態受限，請處理後點「繼續」。',
    iam_insufficient:
      '目前身分缺少建立服務帳號或金鑰所需權限（如 iam.serviceAccountKeys.create / roles/iam.serviceAccountKeyAdmin），請管理員處理後點「繼續」。',
    policy_blocked:
      '專案受組織政策阻止建立服務帳號金鑰（iam.managed.disableServiceAccountKeyCreation 或 iam.disableServiceAccountKeyCreation），請管理員處理後點「繼續」重新預檢。',
    sa_email_mismatch: '目標服務帳號信箱與所選專案不符，已中止後續寫入操作。',
    download_missing_after_create:
      'Google 側已確認建立新金鑰，但本機下載取消或中斷。請先由有權限人員在主控台處置該金鑰，再顯式發起新任務（禁止自動補建）。',
    write_unconfirmed_readback:
      '建立請求逾時或結果不明確，已停止自動重試。請點擊「回查金鑰」對比主控台金鑰清單或人工核對。',
    file_validation_failed:
      '下載檔案未通過校驗（JSON 損毀、type 非 service_account、專案/服務帳號不符或缺少私鑰欄位），未交付成功，請人工核對。',
    dom_changed: '未能匹配預期的 Google Cloud 頁面控制項（可能已改版），已停在目前頁面保留狀態。',
    ambiguous_control: '頁面匹配到多個同名操作控制項，為防誤點已暫停，請人工核對後繼續。'
  },
  dialogs: {
    projectPickerTitle: '選擇要產生 Vertex 服務帳號 JSON 的 Google Cloud 專案',
    projectPickerDesc: '帳號「{account}」下偵測到多個可用健康專案，請選擇目標專案（以真實專案 ID 為準）：',
    enableApiTitle: '啟用 Vertex AI API 確認',
    enableApiMessage: '專案「{projectId}」尚未啟用 Vertex AI API（aiplatform.googleapis.com）。',
    enableApiDetail:
      '是否允許腳本在目前鎖定專案的 Google 主控台頁點擊一次「啟用」按鈕，並在啟用後繼續產生服務帳號 JSON？',
    enableApiConfirm: '確認啟用並繼續',
    saveTitle: '選擇 Vertex 服務帳號 JSON 儲存位置',
    saveButton: '確認儲存位置',
    saSheetTitle: '確認專案專用服務帳號（type: service_account）',
    saSheetDesc: '專案「{projectId}」（帳號 {account}）：選擇已有專用服務帳號，或確認新建並授予最小呼叫角色。',
    saModeExisting: '選用已有服務帳號',
    saModeCreate: '新建專用服務帳號',
    saExistingEmpty: '目前專案未發現可用的專用服務帳號，請切換到「新建專用服務帳號」。',
    saIdLabel: '服務帳號 ID（6–30 位小寫字母/數字/連字號）',
    saDisplayNameLabel: '顯示名稱（選填）',
    saPreviewEmailLabel: '將建立的服務帳號信箱',
    saRolePreviewLabel: '將授予的專案級權限變更',
    saRolePreviewValue: '{role}（Vertex AI User，僅綁定專案 {projectId}）',
    saConfirmExisting: '使用所選服務帳號並繼續',
    saConfirmCreate: '確認建立帳號並授予權限',
    cancel: '取消'
  },
  actions: {
    resume: '繼續',
    recheckReadback: '回查金鑰',
    stop: '停止',
    close: '收起',
    revealInFinder: '在 Finder 中顯示',
    openKeysConsole: '開啟主控台金鑰頁',
    testCall: '單次測通',
    testingCall: '測通中…',
    alreadyRunningHint: '目前有一項服務帳號 JSON 任務正在進行，已為你定位到該任務進度'
  }
}
