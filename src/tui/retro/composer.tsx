/**
 * Retro Modern's composer: a pane that turns solid when it is typed on. With the keyboard it is a slab in the colour of the window's owner; without it the
 * colour drains and the pane is clear glass, with the water of the start page behind it (`page.ts:PageGlass`). The status line below never changes.
 *
 *   row 0             the upper half cell is page, the lower one the slab's pale edge, or page as well while the pane is glass: the critters stand on it
 *   `before` …        the words, with the person's `❯` in the same columns as the band their message becomes when it is sent
 *   last row          quiet row between the words and the status line: the history position on the left, Echoes on the right
 *
 * `↓ Latest` belongs to the conversation, not to the words: it floats over its last rows, in the middle of the screen.
 *
 * The caret, the wrap and every hit area come from `layout`; the view only paints it.
 */
import {useInsertionEffect} from 'react';
import {Box, Text} from 'ink';
import {pageGround, veiledGlass} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {useHoverFade} from '../panels/hover-fade.js';
import {mixHex} from '../appearance/colors.js';
import {displayWidth, clipEllipsis} from '../terminal/text.js';
import {JUMP_ID, LIGHT_MS, type RulePill} from '../timeline/timeline-overlay.js';
import {useComposerFade} from '../input/composer-fade.js';
import type {ComposerPaint, ComposerShell} from '../input/dock.js';
import {DraftLine} from '../input/draft-line.js';
import {draftSelection, layoutInput} from '../input/editor.js';
import {COMPOSER_EXPAND_LABEL} from '../input/fullscreen-editor.js';
import {glassLook, glassSheet} from './sheet.js';
import {slabInk, type SlabInk} from './slab.js';

/** Columns that stay free at the right edge, as in the timeline. */
const MARGIN = 2;
/** The expand button with a cell on either side, so it is easy to hit; its glyph ends at the margin. */
const EXPAND_COLS = 3;

/** Says how to begin while nothing is typed; the caret stands before it. */
const PLACEHOLDER = 'Write a message, or / for commands';

const widthOf = (segments: RulePill['segments']): number => segments.reduce((sum, part) => sum + displayWidth(part.text), 0);

/** A control's words: its name first, its key after it. */
function control(name: string, key: string, ink: SlabInk): RulePill['segments'] {
  return [{text: name, color: ink.fg, hoverColor: ink.strong, hoverBold: true}, ...(key ? [{text: key, color: ink.soft, hoverColor: ink.fg}] : [])];
}

function Words({pill, glow}: {pill: RulePill; glow: number}) {
  return pill.segments.map((part, index) => <Text key={index} color={mixHex(part.hoverColor, part.color, glow)} bold={!!part.hoverBold && glow > 0.5}>{part.text}</Text>);
}

/** The slab's upper edge: nothing interrupts it. */
function Edge({color, width}: {color: string; width: number}) {
  return <Box height={1} flexShrink={0}><Text wrap="truncate" color={color}>{'▄'.repeat(width)}</Text></Box>;
}

/** `3 of 12`: where in the sent messages the recalled one is, under the first letter of the words. */
function position({model, layout}: ComposerPaint): {current: string; rest: string} | undefined {
  if (!model.history) return undefined;
  const {current, total} = model.history, rest = ' of ' + total;
  return layout.promptWidth + String(current).length + rest.length + 1 < layout.width ? {current: String(current), rest} : undefined;
}

function Quiet({paint, ink, ground}: {paint: ComposerPaint; ink: SlabInk; ground: string}) {
  const {echoes, echoesHovered, layout, motion} = paint, glow = useHoverFade(Boolean(echoes && echoesHovered), motion);
  const at = position(paint), used = at ? layout.promptWidth + at.current.length + at.rest.length : 0;
  // A control keeps its place, because its hit area is there; a history position that would touch one goes.
  const shown = at && used + 2 <= (echoes?.x ?? Infinity) ? at : undefined, left = shown ? used : 0;
  return <Box height={1} width={layout.width} flexShrink={0} backgroundColor={ground}><Text wrap="truncate" color={ink.soft}>
    {shown && <>{' '.repeat(layout.promptWidth)}<Text color={ink.strong} bold>{shown.current}</Text>{shown.rest}</>}
    {echoes && <>{' '.repeat(Math.max(0, echoes.x - left))}<Words pill={echoes} glow={glow}/></>}
  </Text></Box>;
}

function View(paint: ComposerPaint) {
  const {model, layout, view, accent, active, motion, imageHover, expandHovered, paintedColor, choiceSummary} = paint;
  const level = useComposerFade(active, motion), ink = slabInk(accent, level), glass = level < 1 ? pageGround()().backgroundColor : undefined, solid = slabInk(accent).fill,
    // Between clear and solid the glass stays and the colour rises over it.
    ground = !glass || ink.fill === solid ? ink.fill : level > 0 ? veiledGlass(ink.fill, {color: solid, share: level}) : glass, selection = draftSelection(model.draft);
  const {before, after, width, textWidth, promptWidth, promptGlyph, inputHeight, expand} = layout;
  // Clear glass has no edge of its own: the page, and the light on it, goes on behind the pane.
  const rim = glass ? mixHex(ink.rim, palette.bg, level) : ink.rim;
  useInsertionEffect(() => {paintedColor.current = rim;}, [paintedColor, rim]);
  return <>
    {before > 0 && <Edge color={rim} width={width}/>}
    <Box height={inputHeight} width={width} flexShrink={0} flexDirection="column" overflow="hidden" backgroundColor={ground}>
      {model.editable ? view.lines.map((line, index) => <Box key={index} height={1} flexShrink={0}>
        <Box width={textWidth} flexShrink={0} overflow="hidden"><Text wrap="truncate" color={ink.fg}>
          {index ? ' '.repeat(promptWidth) : <Text color={ink.mark} bold>{promptGlyph}</Text>}
          {!model.draft.text && !model.editingCustom && <Text color={ink.soft}>{'  ' + clipEllipsis(PLACEHOLDER, Math.max(0, textWidth - promptWidth - 2))}</Text>}
          <DraftLine line={line} selection={selection} hover={imageHover} selectionBg={ink.selectionBg}/>
        </Text></Box>
        {expand && index === 0 && <Text color={expandHovered ? ink.strong : ink.soft} bold={expandHovered}>{' '.repeat(expand.x - textWidth + 1) + COMPOSER_EXPAND_LABEL}</Text>}
      </Box>) : <Text wrap="truncate" color={ink.soft}>{' '.repeat(MARGIN) + clipEllipsis(choiceSummary, Math.max(1, width - MARGIN * 2))}</Text>}
    </Box>
    {after > 0 && <Quiet paint={paint} ink={ink} ground={ground}/>}
  </>;
}

export const retroComposer: ComposerShell = {
  layout(model, width, availableRows) {
    const promptGlyph = model.editingCustom ? 'Extra preference › ' : '❯ ', promptWidth = displayWidth(promptGlyph);
    const expand = model.canExpand && width >= 12, edge = availableRows >= 3 ? 1 : 0;
    const textWidth = Math.max(1, expand ? width - MARGIN - EXPAND_COLS : width - 1);
    const inputColumns = Math.max(1, textWidth - promptWidth - 1), inputLayout = layoutInput(model.draft, inputColumns);
    const inputHeight = model.editable ? Math.max(1, Math.min(5, availableRows - 2 * edge - 1, inputLayout.lines.length)) : 1;
    return {width, before: edge, after: edge, promptGlyph, promptWidth, textWidth, inputColumns, inputLayout, inputHeight,
      expand: expand ? {x: width - MARGIN - EXPAND_COLS + 1, width: EXPAND_COLS, row: edge} : undefined,
      ...(edge ? {perchRow: 0, echoesRow: edge + inputHeight} : {})};
  },
  // The history position gives way in the view, so the control never has to make room for it.
  historyReserve: () => undefined,
  jump(width, limit, unseen, accent = palette.accent) {
    // The middle of the screen, unless the conversation ends before that.
    const ink = slabInk(accent), room = Math.min(width, limit?.x ?? width), count = unseen > 99 ? '99+' : String(unseen);
    for (const [name, key] of [[unseen ? `  ↓ ${count} new` : '  ↓ Latest', '  End  '], [unseen ? ` ↓ ${count} ` : ' ↓ ', '']] as const) {
      const segments = control(name, key, ink), size = widthOf(segments);
      if (size + 2 <= room) return {x: Math.max(1, Math.min(Math.floor((width - size) / 2), room - size - 1)), width: size, segments};
    }
    return undefined;
  },
  floatJump(pill, y, accent, hovered) {
    let x = 0;
    const parts = pill.segments.map(part => {
      const text = part.text.trim(), at = x + part.text.indexOf(text); x += displayWidth(part.text);
      return {...part, x: at, text};
    });
    // Only light answers the pointer: a word that turned bold on the way would snap.
    return {x: pill.x, y, width: pill.width, height: 1, light: {id: JUMP_ID, on: hovered, ms: LIGHT_MS}, paint: (behind, level = 0) => glassSheet(behind, {x: pill.x, y, width: pill.width},
      [{inks: parts.map(part => ({x: part.x, text: part.text, color: mixHex(part.hoverColor, part.color, level)})), light: 2 * level}], {...glassLook('frosted', 'medium', accent), rim: 0})};
  },
  echoes(width, accent, mode, hovered = false) {
    const kind = mode === true ? 'quote' : mode === false ? 'echoes' : mode;
    const [name, key] = kind === 'quote' ? ['Quote', 'Alt+Q'] : kind === 'resume' ? ['Resume', 'Ctrl+R'] : ['Echoes', 'Alt+F'];
    if (width < name.length + 2 + MARGIN) return undefined;
    // The explanation opens to the left, so the name stays under the pointer.
    const help = hovered && kind === 'echoes' && width >= 96 ? 'Search conversation  ' : '';
    const ink = slabInk(accent), segments = [{text: ' ' + help, color: ink.soft, hoverColor: ink.fg}, ...control(name, width >= 24 ? '  ' + key : '', ink), {text: ' ', color: ink.soft, hoverColor: ink.soft}];
    const size = widthOf(segments);
    return {x: width - MARGIN - size + 1, width: size, segments};
  },
  View,
};
