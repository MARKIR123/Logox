import {cast} from '../../actors/ensemble.js';
import type {Activity} from '../../runtime/contracts.js';
import {deriveActorCardColors} from '../../actors/definitions.js';
import {contrastRatio, relativeLuminance, TEXT_CONTRAST} from '../../config/theme-legibility.js';
import {userLabel} from '../../config/user-profile.js';
import {mixHex} from './colors.js';
import {palette} from './theme.js';

export interface ActivityVerbs {
  readonly search?: readonly string[] | undefined;
  readonly read?: readonly string[] | undefined;
  readonly list?: readonly string[] | undefined;
  readonly browse?: readonly string[] | undefined;
  readonly run?: readonly string[] | undefined;
}
export interface ActorStyle {
  readonly symbol: string;
  readonly name: string;
  readonly title: string;
  readonly color: string;
  readonly cardClosed?: string | undefined;
  readonly cardOpen?: string | undefined;
  readonly thinkingAnimation?: readonly string[] | undefined;
  /** Optional `Gerund/Past` verb pools per tool-group category (see `activity_verbs` in the actor profile). */
  readonly activityVerbs?: ActivityVerbs | undefined;
}
export type ActorStyles = Readonly<Record<string, ActorStyle>>;

// The same stock motifs may also arrive from an installed or exported profile.
// Resolve them at layout time, never rewriting an actor or its other preferences.
const stockMotifs: Readonly<Record<string, string>> = {
  logox: '·⋄◇◈◆◈◇⋄', kalon: '·⋄✧✦★✦✧⋄', aletheia: '·○⊙⊚◉⊚⊙○',
  techne: '\u{F08A1}\u{F00CB}\u{F00C7}\u{F11D9}\u{F0570}\u{F11D9}\u{F00C7}\u{F00CB}',
};
export function customActivityFrames(owner: string, role: ActorStyle | undefined): readonly string[] | undefined {
  const frames = role?.thinkingAnimation;
  if (!frames || !Object.hasOwn(stockMotifs, owner)) return frames;
  const stock = [...stockMotifs[owner]!];
  return frames.length === stock.length && frames.every((glyph, i) => glyph === stock[i]) ? undefined : frames;
}

/** A mounted window keeps its styles while activity progress changes. Preserve
 * first-appearance order for past roles, including when history is cleared. */
export function actorStyleResolver() {
  let prior: {key: string; roles: ActorStyles} | undefined;
  return (definitions: readonly (ActorStyle & {id: string})[] | undefined, activities: readonly Activity[]): ActorStyles => {
    if (!definitions) return cast;
    const known = new Set(definitions.map(d => d.id));
    const past = new Set<string>();
    for (const a of activities) if (a.kind === 'actor' && !known.has(a.ownerId)) past.add(a.ownerId);
    const key = JSON.stringify([definitions.map(d => [d.id, d.symbol, d.name, d.title, d.color,
      d.cardClosed, d.cardOpen, d.thinkingAnimation, d.activityVerbs]), [...past]]);
    if (prior?.key === key) return prior.roles;
    const roles: Record<string, ActorStyle> = Object.fromEntries(definitions.map(role => [role.id, role]));
    for (const id of past) roles[id] = {symbol: '◇', name: id, title: 'Past role', get color() {return palette.accent;}};
    prior = {key, roles};
    return roles;
  };
}

/** Anamnesis is an actor like any other whose identity colour is the theme's `anamnesis` token (read live). */
export function anamnesisStyle(): ActorStyle {
  return {symbol: '◇', name: 'Anamnesis', title: 'Anamnesis', color: palette.anamnesis};
}
/** The style of an owner: its profile, or the Anamnesis identity. */
export function ownerStyle(ownerId: string, roles: ActorStyles = cast): ActorStyle | undefined {
  return roles[ownerId] ?? (ownerId === 'anamnesis' ? anamnesisStyle() : undefined);
}

const isLightCanvas = (): boolean => relativeLuminance(palette.bg) > 0.5;
const LIGHT_COLOR_MIX_STEPS: readonly number[] = [0.85, 0.72, 0.60, 0.48, 0.36];

/** Read profile-owned identity/surfaces; never overwrite them with system theme data. */
export function ownerSurface(ownerId: string, expanded: boolean, roles: ActorStyles = cast): string | undefined {
  const role = ownerStyle(ownerId, roles);
  if (!role) return undefined;
  const colors = deriveActorCardColors(role.color, role.cardClosed, role.cardOpen);
  const surface = expanded ? colors.open : colors.closed;
  if (isLightCanvas() && relativeLuminance(surface) < 0.5) {
    return mixHex(role.color, palette.bg, expanded ? 0.14 : 0.08);
  }
  return surface;
}
export function ownerColor(ownerId: string, roles: ActorStyles = cast): string {
  const raw = ownerId === 'user' ? palette.user : ownerStyle(ownerId, roles)?.color ?? palette.accent;
  return readableActorColor(raw);
}
export function readableActorColor(raw: string): string {
  if (!isLightCanvas() || contrastRatio(raw, palette.bg) >= TEXT_CONTRAST) return raw;
  for (const share of LIGHT_COLOR_MIX_STEPS) {
    const candidate = mixHex(raw, palette.strong, share);
    if (contrastRatio(candidate, palette.bg) >= TEXT_CONTRAST) return candidate;
  }
  return mixHex(raw, palette.strong, 0.35);
}
export function ownerHeader(ownerId: string, roles: ActorStyles = cast): string {
  if (ownerId === 'user') return userLabel();
  const actor = ownerStyle(ownerId, roles);
  return actor ? `${actor.symbol} ${actor.name}` : ownerId;
}
