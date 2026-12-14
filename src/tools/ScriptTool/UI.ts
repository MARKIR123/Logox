import type {ToolCall} from '../../runtime/messages.js';
import {palette} from '../../tui/appearance/theme.js';
import {pushCornerText} from '../../tui/timeline/corner-row.js';
import {jobFoldId, expanderId} from '../../tui/timeline/fold-id.js';
import {pushToolBody, resultText} from '../../tui/timeline/tool-card.js';
import {codeLines} from '../../tui/timeline/tool-code.js';
import {messageToolCall, renderDefaultTool} from '../../tui/timeline/tool-ui.js';
import {callArgs, defaultToolTitle} from '../ui-format.js';
import {getToolUI} from '../ui-registry.js';
import type {ToolUI} from '../ui-types.js';

function title(call: ToolCall): string {
  const description = String(callArgs(call).description ?? '').replace(/\s+/g, ' ').trim();
  return description ? 'Script · ' + description : 'Script';
}

export const UI: ToolUI = {
  visibility: 'visible', title,
  stageLabel: title,
  render(context) {
    const {builder, message, open, frame, accent, isOpen} = context;
    const call = context.call ?? messageToolCall(message), step = message.step;
    if (!call || !step) return renderDefaultTool(context);
    const children = step.script ?? [], code = String(callArgs(call).code ?? '').split(/\r?\n/);
    const id = message.id, codeId = jobFoldId(id, 0), ownerId = message.ownerId;
    const done = ['completed', 'cancelled', 'failed'].includes(step.state);
    const duration = done && step.elapsedMs < 1000 ? ' · ' + (step.elapsedMs / 1000).toFixed(1) + 's' : '';
    builder.pushOrdinaryCard({id, ownerId, kind: 'Tool', step, bodyLines: [], expandable: true, open, railColor: accent,
      title: title(call) + ' · ' + children.length + (children.length === 1 ? ' call' : ' calls') + duration,
      ...(frame ? {parentFrame: frame} : {}),
      renderBody(inner) {
        builder.pushOrdinaryCard({id: codeId, ownerId, kind: 'Tool', bodyLines: [], parentFrame: inner, railColor: accent,
          title: 'code (' + code.length + (code.length === 1 ? ' line)' : ' lines)'), expandable: true, open: !!isOpen?.(codeId),
          renderBody: body => pushToolBody(builder, codeId, accent, body, {lines: codeLines(code, 1, 'script.js')}, !!isOpen?.(expanderId(codeId))),
        });
        for (const [index, child] of children.entries()) {
          const childId = jobFoldId(id, index + 1), nested = child.call, auto = child.auto;
          if (auto) builder.leadCorner(parent => pushCornerText(builder, childId + '-auto', [auto.decision === 'approved' ? 'Auto-approved' : 'Auto-denied', auto.reason], parent));
          const render = getToolUI(nested.name).render ?? renderDefaultTool;
          render({...context, frame: inner, open: !!isOpen?.(childId), call: nested,
            message: {...message, id: childId, text: nested.name + '\n' + child.text,
              step: {...child, title: defaultToolTitle(nested), callId: nested.id}}});
          builder.takeLeadCorner()?.(inner);
          context.renderApproval?.(nested.id, inner);
        }
        if (done) {
          const lines = (resultText(message) || 'returned · undefined').split('\n').map((line, i) =>
            ({prose: (i ? '  ' : '⎿ ') + line, color: step.state === 'failed' ? palette.error : palette.muted}));
          pushToolBody(builder, id, accent, inner, {lines}, !!isOpen?.(expanderId(id)));
        }
      },
    });
  },
};
