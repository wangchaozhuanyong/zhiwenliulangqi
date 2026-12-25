// Vertex Service Account JSON creation & download strings (en-US)
import type { Dictionary } from '../../index'

export const vtSa: Dictionary['vtSa'] = {
  menuEntry: 'Generate Vertex Service Account JSON',
  steps: {
    lock_target: 'Lock target',
    precheck_sa: 'Precheck SA',
    check_policy: 'Check policy',
    prepare_and_create: 'Prepare & create',
    verify_and_deliver: 'Verify & deliver',
    verify_call: 'Test call'
  },
  status: {
    idle: 'Idle',
    locking_session: 'Switching and locking account session…',
    selecting_project: 'Checking Google Cloud projects…',
    creating_project: 'Creating new Google Cloud project and linking billing…',
    linking_billing: 'Linking active billing account to project…',
    checking_readiness: 'Checking project access, billing, and Vertex AI API…',
    selecting_service_account: 'Reading project service accounts…',
    creating_service_account: 'Creating dedicated service account and granting minimal role…',
    checking_policy: 'Checking service account key creation policies…',
    awaiting_save_path: 'Waiting for JSON save path selection…',
    creating_key: 'Clicking Create JSON key once…',
    downloading_key: 'Waiting for Google private key JSON download…',
    verifying_file: 'Verifying downloaded JSON structure and project ownership…',
    testing_calls: 'Running automatic single Vertex test calls on generated JSONs…',
    paused: 'Paused, waiting for action',
    downloaded: 'Downloaded',
    key_created_file_missing: 'Key created, file not received',
    pending_readback: 'Pending readback',
    verified_call: 'Call verified',
    cancelled: 'Stopped',
    failed: 'Failed'
  },
  pauseReasons: {
    session_switched: 'Active account switched. Task paused safely; click Resume to switch back and re-verify.',
    tab_switched: 'Switched away from locked task tab. Click Resume to return and re-verify.',
    tab_closed: 'Dedicated task tab was closed. Click Resume to reopen in the same session and re-verify.',
    unexpected_domain: 'Page left official Google Cloud Console domain. Automation halted.',
    login_required: 'Not signed in to Google Cloud or session expired. Sign in on the right and click Resume.',
    mfa_required: 'Google 2-Step Verification detected. Complete it on the right and click Resume.',
    project_access_denied: 'Signed-in identity cannot access the selected project. Verify permissions and click Resume.',
    billing_restricted: 'Billing is not linked or is restricted for this project. Resolve billing and click Resume.',
    iam_insufficient:
      'Missing IAM permission to create service account or keys (e.g. iam.serviceAccountKeys.create / roles/iam.serviceAccountKeyAdmin). Ask an admin and click Resume.',
    policy_blocked:
      'Blocked by org policy (iam.managed.disableServiceAccountKeyCreation or iam.disableServiceAccountKeyCreation). Ask an admin to update policy and click Resume.',
    sa_email_mismatch: 'Target service account email does not belong to the selected project.',
    download_missing_after_create:
      'Key creation was confirmed in Google Cloud, but the file download was cancelled or interrupted. Clean up that key manually before starting a new task.',
    write_unconfirmed_readback:
      'Key creation timed out or outcome is unclear. Auto-retry is disabled; click Recheck keys or inspect Console manually.',
    file_validation_failed:
      'Downloaded file failed validation (invalid JSON, wrong type/project/email, or missing private key). File was not delivered.',
    dom_changed: 'Expected Google Cloud Console UI controls were not found (possible layout update). Stopped on current page.',
    ambiguous_control: 'Multiple matching controls detected. Paused to prevent unintended clicks.'
  },
  dialogs: {
    projectPickerTitle: 'Select Google Cloud Project for Vertex Service Account JSON',
    projectPickerDesc:
      'Account "{account}" has multiple healthy projects. Choose the target project by real Project ID:',
    enableApiTitle: 'Enable Vertex AI API',
    enableApiMessage: 'Project "{projectId}" has not enabled Vertex AI API (aiplatform.googleapis.com).',
    enableApiDetail:
      'Allow clicking "Enable" once on the locked Google Cloud Console page and continuing service account JSON generation?',
    enableApiConfirm: 'Enable and continue',
    saveTitle: 'Choose save location for Vertex Service Account JSON',
    saveButton: 'Confirm save path',
    saSheetTitle: 'Confirm dedicated Service Account (type: service_account)',
    saSheetDesc: 'Project "{projectId}" ({account}): choose an existing service account or create a dedicated one.',
    saModeExisting: 'Use existing service account',
    saModeCreate: 'Create dedicated service account',
    saExistingEmpty: 'No reusable service accounts found in this project. Switch to "Create dedicated service account".',
    saIdLabel: 'Service account ID (6–30 lowercase letters, digits, hyphens)',
    saDisplayNameLabel: 'Display name (optional)',
    saPreviewEmailLabel: 'Service account email to create',
    saRolePreviewLabel: 'Project IAM grant to apply',
    saRolePreviewValue: '{role} (Vertex AI User, scoped only to project {projectId})',
    saConfirmExisting: 'Use selected account & continue',
    saConfirmCreate: 'Create account & grant role',
    cancel: 'Cancel'
  },
  actions: {
    resume: 'Resume',
    recheckReadback: 'Recheck keys',
    stop: 'Stop',
    close: 'Dismiss',
    revealInFinder: 'Show in Finder',
    openKeysConsole: 'Open Console Keys',
    testCall: 'Test call',
    testingCall: 'Testing…',
    alreadyRunningHint: 'A Vertex service account JSON task is already active.'
  }
}
