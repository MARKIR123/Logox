import {Box, Text} from 'ink';
import {accentFor} from '../appearance/accent.js';
import {pointerOnRow} from '../appearance/selection.js';
import {TabDividerRule} from '../components/panel-frame.js';
import {buildQuestionRows, type QuestionRow} from './question-panel.js';
import {buildReviewRows} from './review-rows.js';
import type {QuestionArea, QuestionFacts, QuestionHit, QuestionShell} from './question-shell.js';

/** Classic shares its lower rule with the composer. The standalone planners include that rule. */
function classicRows(facts: QuestionFacts, area: QuestionArea, y: number) {
  const {question, position, total, selected, checked, text, error, review, tabs, tabFocused} = facts;
  const {width, height, pointer, windowColor} = area;
  const header = {width, height: height + 1, tabs, tabFocused, windowColor, hoveredTabX: pointer?.y === 1 ? pointer.x : undefined};
  if (review) return {...buildReviewRows({...header, items: review, selected, ...error ? {error} : {}}), caret: undefined};
  const hint = tabFocused ? '←→ Question · ↓ Answer' : question.multiSelect ? '↑↓ Move · Space Toggle · Enter Submit · Tab Input · Esc Back'
    : question.options?.length ? '↑↓ Select · Enter Submit · Tab Input · Esc Back' : 'Enter Submit · Esc Back';
  return buildQuestionRows({...header, question: {...question, inputLabel: question.secret ? 'Input' : 'My view'},
    position, total, y, focus: selected, checked, text, cursor: facts.editIndex, displayParts: facts.display, error, hint, foldAction: false});
}

function ClassicRows({rows, area}: {rows: readonly QuestionRow[]; area: QuestionArea}) {
  const {width, pointer, motion = true} = area, hoverColor = accentFor(area.windowColor);
  return <>{rows.map((row, index) => {
    if (row.tabLights) return <TabDividerRule key={index} columns={Math.max(1, width)} color={hoverColor} lights={row.tabLights} motion={motion}/>;
    const hovered = row.action !== undefined && pointerOnRow(pointer ?? null, index, width);
    return <Box key={index} width={width} height={1} flexShrink={0}>
      <Text wrap="truncate">{row.segments.map((segment, at) =>
        <Text key={at} color={hovered && !segment.lead ? hoverColor : segment.color} bold={Boolean(segment.bold) || hovered && !segment.lead}>{segment.text}</Text>)}</Text>
    </Box>;
  })}</>;
}

export function classicQuestionView(facts: QuestionFacts, area: QuestionArea, y = 0) {
  const view = classicRows(facts, area, y);
  const shown = view.rows.slice(0, Math.min(area.height, view.rows.length > 1 ? view.rows.length - 1 : view.rows.length));
  return {view, shown};
}

export const classicQuestion: QuestionShell = (facts, area) => {
  const {view: {caret}, shown} = classicQuestionView(facts, area);
  const hits: QuestionHit[] = [];
  for (const [y, row] of shown.entries()) {
    for (const tab of row.targets ?? []) hits.push({x: tab.start, y, width: tab.end - tab.start, height: 1, action: {jump: tab.index}});
    if (row.action !== undefined && row.action !== 'fold' && (row.action !== 'submit' || facts.review)) {
      hits.push({x: 0, y, width: area.width, height: 1, action: row.action});
    }
  }
  return {height: shown.length, caret, hits, content: <ClassicRows rows={shown} area={area}/>};
};
