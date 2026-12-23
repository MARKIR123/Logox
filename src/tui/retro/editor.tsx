/**
 * Retro Modern's full-screen editor: the composer grown to the height of the window. The whole screen is one pane of glass with the conversation behind it. The
 * colour of the person who will read the words lies at its foot, where the composer was, and thins out upward.
 *
 * One column in the middle carries everything, at a width that is comfortable to read. Nothing is framed; every action is named once, beside its key.
 */
import {useEffect, useState} from 'react';
import {Box, Text} from 'ink';
import {mixHex} from '../appearance/colors.js';
import {pageGround, veiledGlass} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {useComposerFade} from '../input/composer-fade.js';
import type {EditorGeometry, EditorHit, EditorPaint, EditorShell} from '../input/editor-shell.js';
import {useHoverFade} from '../panels/hover-fade.js';
import {clipEllipsis, displayWidth, safeText} from '../terminal/text.js';
import {readable} from './block.js';
import {slabInk} from './slab.js';

const MEASURE = 100;
/** The owner's colour over the glass, at the foot of the page and at its top. */
const FOOT = 0.5, TOP = 0.04;
const PROMPT = '❯ ', GAP = 3;

interface Control {readonly key: string; readonly does: string; readonly id?: 'send' | 'collapse'}
interface Geometry extends EditorGeometry {readonly headerY: number | undefined; readonly keysY: number | undefined; readonly keys: readonly (Control & {readonly x: number})[]}

const KEYS: readonly (readonly Control[])[] = [
  [{key: 'Ctrl+Enter', does: 'Send', id: 'send'}, {key: 'Enter', does: 'New line'}, {key: 'Esc', does: 'Back', id: 'collapse'}],
  [{key: 'Ctrl+Enter', does: 'Send', id: 'send'}, {key: 'Esc', does: 'Back', id: 'collapse'}],
  [{key: '^Enter', does: 'Send', id: 'send'}, {key: 'Esc', does: '', id: 'collapse'}],
  [{key: '^Enter', does: '', id: 'send'}],
];
const sizeOf = ({key, does}: Control) => displayWidth(key) + (does ? 1 + does.length : 0);

function layout(width: number, height: number): Geometry {
  width = Math.max(1, width); height = Math.max(1, height);
  const margin = width >= 60 ? 4 : width >= 12 ? 2 : 0, padding = Math.max(margin, Math.floor((width - MEASURE) / 2)), columns = Math.max(1, width - padding * 2 - 1);
  // A tall window has air above and below; a short one gives every row to the words.
  const air = height >= 18 ? 2 : height >= 12 ? 1 : 0, gap = height >= 9 ? 1 : 0, header = height >= 5 ? 1 : 0, footer = height >= 3 ? 1 : 0;
  const bodyY = air + header + (header && gap), keysY = footer ? height - 1 - Math.min(1, air) : undefined;
  let keys: Geometry['keys'] = [];
  for (const set of keysY === undefined ? [] : KEYS) {
    let x = padding;
    keys = set.map(control => {const at = {...control, x}; x += sizeOf(control) + GAP; return at;});
    if (x - GAP <= width) break;
    keys = [];
  }
  const hit = (id: Control['id']): EditorHit | undefined => {const at = keys.find(control => control.id === id); return at && {x: at.x, y: keysY!, width: sizeOf(at)};};
  return {width, height, padding, columns, bodyY, bodyHeight: Math.max(1, (keysY === undefined ? height : keysY - gap) - bodyY),
    headerY: header ? air : undefined, keysY, keys, collapseHit: hit('collapse'), sendHit: hit('send')};
}

function Key({control, on, lit, motion, ink}: {control: Control; on: boolean; lit: boolean; motion: boolean; ink: {fg: string; soft: string; strong: string}}) {
  const glow = useHoverFade(lit && on, motion);
  return <><Text color={mixHex(ink.strong, on ? ink.fg : ink.soft, glow)}>{control.key}</Text>{control.does && <Text color={mixHex(ink.strong, ink.soft, glow)}>{' ' + control.does}</Text>}</>;
}

function View({geometry, to, title, notice, accent, hover, canSend, empty, motion, start, row, total, caret, lines}: EditorPaint<Geometry>) {
  const [open, setOpen] = useState(!motion);
  useEffect(() => {setOpen(true);}, []);
  const level = useComposerFade(open, motion), {width, height, padding, columns, bodyY, bodyHeight, headerY, keysY, keys} = geometry;
  const slab = slabInk(accent), glass = pageGround()().backgroundColor;
  // Without the glass the same words stand on a calm page in the owner's colour.
  const flat = mixHex(slab.fill, palette.bg, 0.35 + 0.02 * level), ground = glass ? veiledGlass(flat, {color: slab.fill, share: FOOT * level, top: TOP * level, writing: true}) : undefined;
  const ink = {fg: readable(palette.composerFg, slab.fill), strong: palette.strong, soft: readable(mixHex(palette.fg, palette.muted, 0.35), slab.fill)};
  const words = lines(slab.selectionBg), name = safeText(to?.name ?? title), at = total > bodyHeight ? `${row + 1} of ${total}` : '';
  const said = notice ? clipEllipsis(safeText(notice).replace(/\n/g, ' '), columns) : '';
  const blank = (count: number) => count > 0 ? <Box height={count} flexShrink={0}/> : null;
  const noticeY = said && keysY !== undefined ? keysY - bodyY - bodyHeight > 0 ? keysY - 1 : keysY : -1;
  return <Box width={width} height={height} flexShrink={0} overflow="hidden" flexDirection="column" {...(ground ? {backgroundColor: ground} : {})}>
    {caret}
    {blank(headerY ?? 0)}
    {headerY !== undefined && <Box height={1} flexShrink={0} paddingLeft={padding} width={padding + columns} justifyContent="space-between">
      <Text wrap="truncate"><Text color={ink.soft}>To </Text><Text color={readable(accent, slab.fill)} bold>{(to?.symbol ? to.symbol + ' ' : '') + name}</Text></Text>
      {at && columns >= name.length + at.length + 10 ? <Text color={ink.soft}>{at}</Text> : null}
    </Box>}
    {blank(bodyY - (headerY === undefined ? 0 : headerY + 1))}
    <Box height={bodyHeight} flexShrink={0} flexDirection="column" overflow="hidden">
      {words.map((line, index) => <Box key={index} height={1} flexShrink={0} width={width} overflow="hidden">
        <Text wrap="truncate" color={ink.fg}>{padding >= 2 ? ' '.repeat(padding - 2) : ''}{padding >= 2 && <Text color={slab.mark} bold>{start + index === 0 ? PROMPT : '  '}</Text>}
          {empty ? <Text color={ink.soft}>{'  ' + clipEllipsis('Write a message', Math.max(0, columns - 2))}</Text> : line}</Text>
      </Box>)}
    </Box>
    {keysY !== undefined && <>
      {blank((noticeY >= 0 ? noticeY : keysY) - bodyY - bodyHeight)}
      {said && noticeY !== keysY ? <Box height={1} flexShrink={0} paddingLeft={padding}><Text color={readable(accent, slab.fill)} wrap="truncate">{said}</Text></Box> : null}
      <Box height={1} flexShrink={0} paddingLeft={padding}>{said && noticeY === keysY ? <Text color={readable(accent, slab.fill)} wrap="truncate">{said}</Text>
        : <Text wrap="truncate">{keys.map((control, index) => <Text key={control.key}>{index ? ' '.repeat(GAP) : ''}<Key control={control} on={control.id !== 'send' || canSend} lit={hover !== undefined && hover === control.id} motion={motion} ink={ink}/></Text>)}</Text>}</Box>
    </>}
  </Box>;
}

export const retroEditor: EditorShell<Geometry> = {layout, View, glass: true};
