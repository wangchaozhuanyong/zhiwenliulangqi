// Vertex API Key right-click automation strings (en-US)
import type { Dictionary } from '../../index'

export const vtApi: Dictionary['vtApi'] = {
  menuEntry: 'Run VT API',
  steps: {
    lock_session: 'Lock session',
    select_project: 'Select project',
    check_readiness: 'Check readiness',
    handle_policy: 'Org policy',
    create_key: 'Create & verify',
    check_sa_permission: 'Check SA role',
    verify_call: 'Test Carbon',
    deliver: 'Deliver key'
  },
  status: {
    idle: 'Idle',
    locking_session: 'Switching to and locking account session…',
    selecting_project: 'Verifying Google Cloud project…',
    checking_readiness: 'Checking login, access, and Vertex AI API…',
    handling_policy: 'Checking API key creation org policy…',
    creating_key: 'Clicking Create API key once…',
    verifying_readback: 'Reading back created credential & restrictions…',
    checking_sa_permission: 'Checking bound service account predict permission…',
    granting_sa_role: 'Granting roles/aiplatform.user on the current project…',
    testing_call: 'Testing original key on global / gemini-4-carbon…',
    paused: 'Paused — waiting for manual action',
    created: 'Created',
    created_syncing: 'Created (syncing)',
    verified_call: 'Verified',
    verified_manual: 'Verified',
    cancelled: 'Stopped',
    failed: 'Failed'
  },
  pauseReasons: {
    session_switched:
      'Active session changed; task paused safely. Click Resume to return and re-verify.',
    tab_switched:
      'Active tab changed away from the locked task tab. Click Resume to refocus and verify.',
    tab_closed:
      'The dedicated task tab was closed. Click Resume to reopen and verify in the original session.',
    unexpected_domain:
      'Navigated away from official Google Cloud Console HTTPS origin; automation stopped.',
    login_required:
      'Google Cloud session is signed out or expired. Sign in on the right, then click Resume.',
    mfa_required:
      'Google 2-Step Verification required. Complete verification on the right, then click Resume.',
    project_access_denied:
      'Current Google identity lacks access to the selected project. Resolve permissions, then Resume.',
    billing_restricted:
      'Project billing is restricted or disabled. Resolve billing on the right, then click Resume.',
    policy_admin_required:
      'Blocked by org policy iam.managed.disableServiceAccountApiKeyCreation and current identity lacks Org Policy Admin rights. Ask an administrator to update the policy, then click Resume.',
    policy_complex:
      'Complex inherited or conditional org policy detected; automatic edit skipped to prevent unintended changes. Ask an administrator to update, then click Resume.',
    dom_changed:
      'Expected Google Cloud Console controls were not found (UI may have changed). Paused on the current page.',
    ambiguous_control:
      'Multiple matching controls found; paused to prevent clicking the wrong action.',
    write_unconfirmed_retryable:
      'Create request timed out or disconnected, and readback confirmed no new key was created. You may click Retry Create.',
    sa_binding_not_found:
      'Key created, but the bound service account could not be read from Key Details. Verify Key Details loaded on the right, then click Resume (reuses the original key).',
    sa_permission_missing:
      'Key created, but its bound service account lacks Vertex predict permission (aiplatform.endpoints.predict). Grant roles/aiplatform.user on this project, then click Resume to test the original key.',
    sa_iam_admin_required:
      'Key created, but its bound service account lacks Vertex predict permission (aiplatform.endpoints.predict), and the current account cannot edit project IAM. Ask an admin to grant roles/aiplatform.user, then click Resume (reuses the original key).',
    call_test_failed:
      'Key created, but testing gemini-4-carbon in global with the original key did not return HTTP 200 with text yet. Reusing the original key; click Resume or Re-verify to retest.'
  },
  dialogs: {
    enableApiTitle: 'Confirm Vertex AI API Enablement',
    enableApiMessage: 'Project "{projectId}" does not have Vertex AI API (aiplatform.googleapis.com) enabled.',
    enableApiDetail:
      'Allow the runner to click Enable once on the Google Console page for this locked project and continue creating the Vertex API key?',
    enableApiConfirm: 'Enable and Continue',
    cancel: 'Cancel',
    projectPickerTitle: 'Select Google Cloud Project for Vertex API Key',
    projectPickerDesc:
      'Account "{account}" has multiple accessible projects or is on an overview page. Choose by real Project ID:',
    projectPickerSearchPlaceholder: 'Filter by project name or project ID…',
    projectPickerCurrentBadge: 'Current',
    projectPickerConfirm: 'Confirm Project',
    policySheetTitle: 'Confirm Org Policy Change (Project-Scoped)',
    policySheetDesc:
      'Project "{projectId}" is blocked by iam.managed.disableServiceAccountApiKeyCreation and your identity can edit this project policy.',
    policyScopeLabel: 'Scope',
    policyScopeValue: 'Project {projectId} only (no org-wide override)',
    policyEnforcementLabel: 'Enforcement',
    policyEnforcementValue: 'Keep Enforced; append allowed service only',
    policyExistingLabel: 'Verified existing allowedServices',
    policyExistingEmpty: '(empty list)',
    policyAppendLabel: 'Service to append',
    policyConfirmBtn: 'Confirm Policy Change',
    saRoleSheetTitle: 'Key Created — Bound Service Account Lacks Vertex Permission',
    saRoleSheetDesc:
      'The bound service account read from Key Details lacks aiplatform.endpoints.predict on this project. Confirm to grant roles/aiplatform.user on this project only, then test gemini-4-carbon with the original key.',
    saRoleProjectLabel: 'Target Project ID',
    saRoleAccountLabel: 'Bound Service Account Email',
    saRoleMissingPermLabel: 'Missing Permission & Diagnostic',
    saRoleGrantLabel: 'Role to Grant on Current Project',
    saRoleGrantValue: 'roles/aiplatform.user (Vertex AI User · Project-Scoped)',
    saRoleConfirmBtn: 'Confirm & Grant roles/aiplatform.user'
  },
  actions: {
    resume: 'Resume',
    retryCreate: 'Retry Create',
    reverify: 'Re-verify',
    stop: 'Stop',
    close: 'Dismiss',
    openKeyDetails: 'Open Google Key Details',
    recordManualTest: 'Record Manual Test',
    alreadyRunningHint: 'A VT API task is already active; focused its progress bar.'
  }
}
