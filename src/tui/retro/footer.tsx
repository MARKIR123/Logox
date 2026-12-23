/**
 * The lower part of the slab: what the next message will be answered with on the left, how full the context is and who needs the person on the right. Words
 * stand apart by space, not by lines. The row below stays empty until there is something to say.
 */
import {Box, Text} from 'ink';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {calculatePillsWidth, layoutPills, PILL_LABELS} from '../status/actor-pills.js';
import {classicFooter} from '../status/classic-footer.js';
import {footerNoteSegments, statusLeftText} from '../status/footer-model.js';
import type {FooterShell} from '../status/footer-shell.js';
import {statusbarLayout, type StatusbarPart, type WidgetRegion} from '../status/statusbar.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {readable} from './block.js';
import {slabInk} from './slab.js';

const MARGIN = 2, GAP = 3;
const cols = (parts: readonly {readonly text: string}[]): number => parts.reduce((sum, part) => sum + displayWidth(part.text), 0);

/** The gauge as a thin channel in the lower half of the row: one colour for what is used, the slab for what is free. The hover detail names the kinds. */
function channel(parts: readonly StatusbarPart[], used: string, free: string): StatusbarPart[] {
  const next = (at: number) => parts.slice(at + 1).find(part => part.gauge && part.gauge !== 'tick')?.gauge;
  return parts.map((part, at) => !part.gauge ? part
    : {text: '▄'.repeat(displayWidth(part.text)), color: (part.gauge === 'tick' ? next(at) : part.gauge) === 'used' ? used : free, ...(part.widget ? {widget: part.widget} : {}), gauge: part.gauge});
}

export const retroFooter: FooterShell = {
  height: classicFooter.height,
  pills: ({facts}, {roles, width}) => layoutPills(facts.actors, roles, width - MARGIN + 1, facts.runningJobs, Math.max(0, width - 14)),
  status({facts, appearance}, {width, hoveredWidget, windowColor}, pills) {
    if (!facts.status) return {parts: [], regions: [], width: 0};
    const ink = slabInk(windowColor), {layout} = appearance, docked = pills.length ? calculatePillsWidth(pills) + 1 : 0;
    const plan = statusbarLayout({...facts.status, ...appearance.decoration}, width - MARGIN * 2 - docked, layout?.modules,
      {style: 'pipes', colorScheme: 'theme', ...(layout?.gaugeCells ? {gaugeCells: layout.gaugeCells} : {}), ...(layout?.modelMarks ? {modelMarks: layout.modelMarks} : {})}, {hovered: hoveredWidget, now: facts.now});
    const parts: StatusbarPart[] = [], regions: WidgetRegion[] = [];
    let x = 0;
    const space = (to: number) => {if (to > x) {parts.push({text: ' '.repeat(to - x)}); x = to;}};
    const place = (id: WidgetRegion['id']) => {
      // The icons need a patched font and say nothing the words do not; the member's own badge stays.
      const own = plan.parts.filter(part => part.widget === id).map(part => ({...part, text: part.text.replace(/\p{Co}\s?/gu, '').replace(/^cache/, 'Cache')})).filter(part => part.text), startX = x, lit = hoveredWidget === id;
      const painted = id === 'context' ? channel(own, mixHex(palette.strong, windowColor, 0.15), mixHex(palette.strong, ink.fill, 0.2)) : own;
      for (const part of painted) {
        const tone = part.color === palette.muted || !part.color ? id === 'model' ? ink.fg : ink.soft : part.color;
        parts.push({...part, color: part.gauge ? part.color! : lit ? ink.strong : readable(tone, ink.fill), bold: lit && !part.gauge});
      }
      x += cols(painted); regions.push({id, startX, endX: x});
    };
    const ids = plan.regions.map(region => region.id), right = ids.includes('context') ? plan.regions.find(region => region.id === 'context')! : undefined;
    space(MARGIN);
    ids.filter(id => id !== 'context').forEach((id, index) => {if (index) space(x + GAP); place(id);});
    if (right) {space(Math.max(x + (ids.length > 1 ? GAP : 0), width - MARGIN - docked - (docked ? 2 : 0) - cols(plan.parts.filter(part => part.widget === 'context')))); place('context');}
    return {parts, regions, width: x};
  },
  plan({facts}, view, activePills, footerLayout) {
    const {width, footerHeight, roles, windowColor, hoveredPill} = view, ink = slabInk(windowColor);
    const noticeInline = Boolean(facts.notice) && (!facts.hasStatus || footerHeight < 2), docked = activePills.length ? calculatePillsWidth(activePills) + 1 : 0;
    const plain = facts.status && !noticeInline ? undefined : ' '.repeat(MARGIN) + clipEllipsis(statusLeftText(facts, view), Math.max(0, width - MARGIN * 2 - docked));
    const footerStatusText = plain ?? footerLayout.parts.map(part => part.text).join('');
    const inner = footerNoteSegments(facts, {...view, width: Math.max(1, width - MARGIN * 2)}, activePills, noticeInline);
    // At rest the row is empty: the composer itself says how to begin.
    const resting = !facts.notice && !inner.notice && !hoveredPill && !view.hoveredWidget && !view.theaterHover && !view.menuHeight && !view.queuedHere && !facts.own && !facts.closing && !facts.newlineEnter;
    const segments = resting ? [] : inner.segments.map(part => ({...part, italic: false, color: readable(part.color ?? palette.fg, ink.fill)}));
    const notice = inner.notice && {...inner.notice, regions: inner.notice.regions.map(region => ({...region, x0: region.x0 + MARGIN, x1: region.x1 + MARGIN}))};
    const left = plain === undefined ? footerLayout.width : displayWidth(plain);
    const bar = footerHeight > 0 && <Box height={footerHeight} width={width} flexShrink={0} flexDirection="column" backgroundColor={ink.fill}>
      <Text wrap="truncate" color={ink.fg}>
        {plain ?? footerLayout.parts.map((part, index) => <Text key={index} color={part.color ?? ink.soft} bold={!!part.bold}>{part.text}</Text>)}
        {activePills.length > 0 && ' '.repeat(Math.max(0, activePills[0]!.startX - left))}
        {activePills.map((pill, index) => {
          const words = [pill.state === 'jobs' ? pill.name : roles[pill.ownerId]?.name ?? pill.ownerId, PILL_LABELS[pill.state], pill.count && pill.count > 1 ? `(${pill.count})` : ''].filter(Boolean).join(' ');
          const color = pill.state === 'jobs' ? ink.soft : readable(pill.state === 'failed' ? palette.error : palette.highlight, ink.fill), lit = hoveredPill === pill.ownerId;
          return <Text key={pill.id}>{index > 0 && ' '.repeat(pill.startX - activePills[index - 1]!.endX)}<Text color={lit ? ink.strong : color} bold={lit || pill.state !== 'jobs'}>{` ${pill.icon} ${pill.compact ? '' : words + ' '}`}</Text></Text>;
        })}
      </Text>
      {footerHeight > 1 && <Text wrap="truncate" color={ink.soft}>{' '.repeat(MARGIN)}{segments.map((part, index) =>
        <Text key={index} color={part.color} bold={!!part.bold} underline={!!part.underline}>{part.text}</Text>)}</Text>}
    </Box>;
    return {bar: bar || null, activePills, footerLayout, footerNote: {segments: [{text: ' '.repeat(MARGIN)}, ...segments], ...(notice ? {notice} : {})}, noticeInline, footerStatusText};
  },
};
