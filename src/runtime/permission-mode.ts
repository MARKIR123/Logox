/** `short` says at a glance how often a mode asks. Mode hints keep the name alongside; color is for presentation only and takes no part in adjudication. */
export const permissionModes = {
  default: {colorToken: 'permissionDefault', short: 'asks first', description: 'Reads run freely; writes, shell and network ask you unless an allow rule covers them.'},
  auto: {colorToken: 'permissionAuto', short: 'rarely asks', description: 'Ordinary edits and dev commands run freely; risky actions go to the review model, dangerous ones to you.'},
  creative: {colorToken: 'permissionCreative', short: 'never asks', description: 'Everything runs without asking except dangerous actions, which are denied; no review model.'},
} as const;

/** The model's permission line when a headless run skips every check (`PermissionEngine.skipChecks`). */
export const SKIPPED_PERMISSIONS_DESCRIPTION = 'unrestricted · This run is in a disposable sandbox: every tool call runs without checks or approval, system-level and destructive commands included.';
