// The one-line hint shown in place of the composer while a question or approval owns the keyboard.
import type {Interaction} from '../../runtime/contracts.js';
import type {DemoSceneState} from '../../demo/scene.js';
import {getInteractionUI} from '../../tools/ui-registry.js';
import {displayWidth} from '../terminal/text.js';
import {approvalModel} from './approval-view.js';
import {interactionState, type ResponseDraft} from './response-draft.js';

export function choiceSummaryText({demoScene, inlineRequest, request, response, scene, approvalPosition, width = Infinity}: {
  width?: number;
  demoScene: boolean; inlineRequest: unknown; request: Interaction | undefined; response: ResponseDraft | undefined; scene: DemoSceneState;
  approvalPosition?: {readonly index: number; readonly total: number} | undefined;
}): string {
  const multi = approvalPosition && approvalPosition.total > 1 ? ` (${approvalPosition.index + 1}/${approvalPosition.total})` : '';
  if (request?.kind === 'permission' && response && !(demoScene && inlineRequest)) {
    const selected = (approvalModel(request, '').options[response.selected]?.id ?? 'allow_once').replace('_', ' ');
    const action = selected + ' · Enter Confirm';
    const full = `Permission${multi}: ${action}` + (multi ? ' · ←→ Switch' : '');
    if (displayWidth(full) <= width) return full;
    return displayWidth(action) <= width ? action : 'Enter Confirm';
  }
  const choiceSummary = demoScene && inlineRequest
    ? request?.kind === 'permission' ? 'Permission: ' + (scene.permissionChoice === 'allow' ? 'Allow once' : 'Deny (default)') + ' · Enter Confirm'
      : 'Choice: ' + (scene.choice === 'minimal' ? 'Restrained text portfolio' : scene.choice === 'editorial' ? 'Warm editorial' : 'Free-form answer') + ' · Enter Confirm'
    : request && response
    ? getInteractionUI(request)?.describe(interactionState(request, response)).hint ?? ''
    : '↑↓ Select · Enter Confirm · Esc Later';
  return choiceSummary;
}
