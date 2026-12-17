import {useEffect, useRef, useState, type ReactNode} from 'react';
import {Box, Text} from 'ink';
import {
  litRuleSegments, stepSlidingTabLights, TAB_GLIDE_MS, TAB_GLIDE_TICK_MS, TAB_SPECULAR_SPREAD,
  type RuleLight, type SlidingTabLightsState,
} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, clipLine, displayWidth, safeText} from '../terminal/text.js';
import {inRegion, useAccent, useMouse, usePointer, type Pointer, type Region} from '../terminal/mouse.js';
import {paneTiers} from './split-pane.js';

export function panePadding(width: number): number {return width >= 8 ? 2 : 0;}
interface FrameOptions {
  width: number;
  /** Open top edge, with the rule immediately below the supplied tab strip. */
  tabDivider?: boolean;
  tabs?: ReactNode;
  /** One contextual line above the key hints when there is room. */
  contextFooter?: string;
}
/** Local body and key-hint rows. Pass the same options to the renderer and hit planner. */
export function panelRows(height: number, docked = false, options?: FrameOptions) {
  const bodyY = 2 + Number(options?.tabs != null);
  const bottomRule = !options?.tabDivider && !docked && height >= 4;
  const context = !!options?.contextFooter && height >= paneTiers.compactRows && options.width >= paneTiers.singleColumns;
  const bodyHeight = Math.max(0, height - bodyY - Number(bottomRule) - Number(context) - 1);
  return {bodyY, bodyHeight, footerY: bodyY + bodyHeight + Number(context)};
}
/** A clickable label inside the footer hint text. */
export interface FooterAction {readonly label: string; readonly run: () => void}
export interface FooterPart {readonly text: string; readonly region?: Region; readonly run?: () => void}
/** Splits the (clipped) footer into plain and clickable parts; regions are in screen cells for a frame whose top is `top`. */
export function footerParts(text: string, actions: readonly FooterAction[], width: number, top: number, height: number, docked = false, options?: FrameOptions): readonly FooterPart[] {
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2), y = top + panelRows(height, docked, options).footerY;
  const clipped = clipLine(text, columns), parts: FooterPart[] = [];
  let at = 0;
  for (const action of actions) {
    const index = clipped.indexOf(action.label, at);
    if (index < 0) continue;
    if (index > at) parts.push({text: clipped.slice(at, index)});
    const x0 = padding + displayWidth(clipped.slice(0, index));
    parts.push({text: action.label, region: {y, x0, x1: x0 + displayWidth(action.label)}, run: action.run});
    at = index + action.label.length;
  }
  if (at < clipped.length) parts.push({text: clipped.slice(at)});
  return parts;
}
export function hitFooter(parts: readonly FooterPart[], pointer: Pointer | null): FooterPart | undefined {
  return parts.find(part => part.region !== undefined && inRegion(pointer, part.region));
}
interface FrameLayoutInput extends FrameOptions {
  height: number;
  docked?: boolean;
  /** Screen row of the panel's top edge. */
  top?: number;
  onClose?: () => void;
  onBack?: () => void;
  backLabel?: string;
  backIcon?: string;
}

export function planPanelFrame(input: FrameLayoutInput) {
  const {width, height, top = 0, docked, tabDivider, onClose, onBack, backLabel = 'Back'} = input;
  const padding = panePadding(width), columns = Math.max(1, width - padding * 2);
  const rows = panelRows(height, docked, input), y = top + (tabDivider ? 0 : 1);
  const right = padding + columns;
  const close = onClose ? {text: '×', region: {y, x0: right - 1, x1: right}, run: onClose} : undefined;
  const room = Math.max(0, columns - (close ? 2 : 0));
  const label = (input.backIcon ?? '◀') + ' ' + clipEllipsis(backLabel, room - 2);
  const back = onBack && room >= 3 ? {text: label, region: {y, x0: padding, x1: padding + displayWidth(label)}, run: onBack} : undefined;
  const titleWidth = Math.max(0, room - (back ? displayWidth(label) + 2 : 0));
  const context = input.contextFooter && rows.footerY > rows.bodyY + rows.bodyHeight ? clipEllipsis(input.contextFooter, columns) : undefined;
  return {...rows, padding, columns, titleWidth, back, close, context};
}

type Control = NonNullable<ReturnType<typeof planPanelFrame>['close']>;
function HeaderControl({control}: {control: Control}) {
  const accent = useAccent(), hovered = inRegion(usePointer(), control.region);
  useMouse(event => {
    if (event.action === 'press' && event.button === 0 && inRegion(event, control.region)) control.run();
  });
  return <Text color={hovered ? accent : palette.muted} bold={hovered}>{control.text}</Text>;
}

/** Smoothly glides the active tab specular crest and fades/glides any hovered tab pool over `TAB_GLIDE_MS` (180 ms). */
export function useSlidingTabLights(lights: readonly RuleLight[] | undefined, motion = true): readonly RuleLight[] {
  const state = useRef<SlidingTabLightsState>({});
  const [, tick] = useState(0);
  const step = stepSlidingTabLights(state.current, lights, Date.now(), motion, TAB_GLIDE_MS);
  state.current = step.state;
  useEffect(() => {
    if (!step.busy) return;
    const timer = setTimeout(() => tick(count => count + 1), TAB_GLIDE_TICK_MS);
    return () => clearTimeout(timer);
  });
  return step.lights;
}

/** Single-row tactile specular divider that owns its own 180 ms glide ticks so gliding never re-renders the panel body. */
export function TabDividerRule({columns, color, lights, motion = true, padding = 0}: {
  columns: number; color: string; lights?: readonly RuleLight[] | undefined; motion?: boolean; padding?: number;
}) {
  const animatedLights = useSlidingTabLights(lights, motion);
  const divider = animatedLights.length
    ? litRuleSegments({width: columns, color, baseColor: palette.line, lights: animatedLights, spread: TAB_SPECULAR_SPREAD})
    : undefined;
  return <Box height={1} flexShrink={0} paddingX={padding}>{divider
    ? <Text wrap="truncate">{divider.map((part, at) => <Text key={at} color={part.color}>{part.text}</Text>)}</Text>
    : <Text color={palette.line}>{'─'.repeat(columns)}</Text>}</Box>;
}

/** Shared whitespace and fixed viewport; content components own their keyboard behavior. */
export function PanelFrame(props: FrameLayoutInput & {
  title: string; footer: string; children: ReactNode;
  /** Footer split into clickable parts (already clipped); `hovered` takes `hoverColor`. */
  parts?: readonly FooterPart[]; hovered?: FooterPart | undefined; hoverColor?: string;
  /** Replaces the title text with styled content (already clipped to the columns). */
  header?: ReactNode;
  /** The body draws its own side padding, so rows can carry a full-width background. */
  bleed?: boolean;
  /** Specular hairline lights for `tabDivider` (active tab crest + softer hover pool). */
  tabLights?: readonly RuleLight[] | undefined;
  /** Enables smooth 180 ms gliding tab rail transitions; false snaps immediately with zero timers. */
  motion?: boolean;
}) {
  const {title, width, height, footer, children, docked, parts, hovered, hoverColor, header, bleed, tabs, tabDivider, tabLights, motion = true} = props;
  const {padding, columns, titleWidth, back, close, context, bodyHeight} = planPanelFrame(props);
  const accent = useAccent();
  const bottomRule = !tabDivider && !docked && height >= 4;
  const rule = <Box height={1} flexShrink={0}><Text color={accent} wrap="truncate">{'─'.repeat(width)}</Text></Box>;
  const heading = header ?? <Text bold color={accent} wrap="truncate">{clipLine(safeText(title), titleWidth)}</Text>;
  return <Box width={width} height={height} flexShrink={0} overflow="hidden" flexDirection="column">
    {!tabDivider && rule}
    <Box height={1} flexShrink={0} paddingX={padding}>
      {back && <HeaderControl control={back}/>}
      {back || close ? <Box marginLeft={back && titleWidth ? 2 : 0} width={titleWidth} overflow="hidden">{heading}</Box> : heading}
      {close && <Box flexGrow={1} justifyContent="flex-end"><HeaderControl control={close}/></Box>}
    </Box>
    {tabs != null && <Box height={1} flexShrink={0} paddingX={padding} overflow="hidden">{tabs}</Box>}
    {tabDivider && <TabDividerRule columns={columns} color={accent} lights={tabLights} motion={motion} padding={padding}/>}
    <Box height={bodyHeight} flexShrink={0} overflow="hidden" flexDirection="column" paddingX={bleed ? 0 : padding}>{children}</Box>
    {context !== undefined && <Box height={1} flexShrink={0} paddingX={padding}><Text color={palette.muted} wrap="truncate">{context}</Text></Box>}
    <Box height={1} flexShrink={0} paddingX={padding}><Text color={palette.muted} wrap="truncate">{parts
      ? parts.map((part, index) => <Text key={index} {...(part === hovered && hoverColor ? {color: hoverColor, bold: true} : {})}>{part.text}</Text>)
      : clipLine(footer, columns)}</Text></Box>
    {bottomRule && rule}
  </Box>;
}
