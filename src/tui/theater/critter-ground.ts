import type {UiSettings} from '../../config/ui-settings.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import type {CritterBox} from './critter-drag.js';
import {actorTop, footInset, stageEdge, type ActorView, type StageGeometry, type StageShadow} from './layout.js';

const bayer = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]] as const;
const shadowCoverage = {light: 3, medium: 6} as const;
const shadowRasterCache = new Map<string, StageShadow['sprite'] | null>();
function shadowSprite(width: number, rasterHeight: number, leading: number, strength: 'light' | 'medium', color: string): StageShadow['sprite'] | null {
  const key = `${width}|${rasterHeight}|${leading}|${strength}|${color}`;
  const cached = shadowRasterCache.get(key);
  if (cached !== undefined) return cached;
  const rasterWidth = leading + width;
  const edgeRadius = Math.max(0, 1 - 1 / Math.max(2, Math.min(width, rasterHeight)));
  const pixels = Array.from({length: rasterWidth * rasterHeight}, (_, i) => {
    const px = i % rasterWidth - leading, py = Math.floor(i / rasterWidth);
    if (px < 0) return null;
    const dx = (2 * px + 1) / width - 1, dy = (2 * py + 1) / rasterHeight - 1;
    const distance = dx ** 2 + dy ** 2;
    const coverage = shadowCoverage[strength] - (distance > edgeRadius ? 1 : 0);
    return distance <= 1 && bayer[py % 4]![px % 4]! < coverage ? color : null;
  });
  const sprite = pixels.some(Boolean) ? {width: rasterWidth, height: rasterHeight, pixels} : null;
  if (shadowRasterCache.size >= 128) shadowRasterCache.delete(shadowRasterCache.keys().next().value!);
  shadowRasterCache.set(key, sprite);
  return sprite;
}

/** Leave holes in the ellipse so the actual terminal backdrop shows through. */
export function critterShadows(actors: readonly ActorView[], destinations: ReadonlyMap<string, CritterBox>,
  geometry: StageGeometry, strength: UiSettings['theaterShadow'], drag?: {readonly id: string; readonly x: number}): StageShadow[] {
  if (strength === 'off' || geometry.pixelScale === undefined) return [];
  const edge = stageEdge(geometry);
  const scale = geometry.pixelScale;
  const {width: cellW, height: cellH} = geometry.cell;
  const color = mixHex(palette.muted, palette.bg, 0.8);
  const shadows: StageShadow[] = [];
  for (const actor of actors) {
    const art = actor.sprite;
    if (!art || art.smoke) continue;
    const box = destinations.get(actor.id) ?? {...geometry.spriteCells(actor.art), x: actor.x, y: actorTop(geometry, actor)};
    const floor = box.y + box.rows;
    const dragged = actor.id === drag?.id;
    const lower = !dragged && floor < edge ? actors.find(other => other.id !== actor.id && other.id !== drag?.id &&
      actorTop(geometry, other) === actorTop(geometry, actor) + box.rows && other.x < actor.x + box.cols &&
      other.x + geometry.spriteCells(other.art).cols > actor.x) : undefined;
    if (!lower && !dragged && floor !== edge) continue;
    const narrow = dragged || Boolean(art.lift) || actorTop(geometry, actor) + box.rows < floor;
    const width = Math.max(1, Math.round((art.width - 2) * scale * (lower ? 0.3 : narrow ? 0.55 : 1)));
    const mid = (dragged ? drag.x : actor.x) * cellW + Math.floor(art.width * scale / 2);
    const left = Math.max(0, Math.min(geometry.cols * cellW - width, mid - Math.floor(width / 2)));
    const x = Math.floor(left / cellW), leading = left % cellW;
    const feet = edge * cellH - footInset(geometry);
    const bottom = Math.min(edge * cellH, feet + Math.ceil(scale / 2));
    const height = lower || narrow ? Math.max(1, Math.ceil(scale / 2)) : Math.min(cellH, 2 * scale);
    let top = bottom - height;
    if (lower?.sprite) {
      const headPixel = lower.sprite.pixels.findIndex(Boolean);
      const headPadding = geometry.spriteCells(lower.art).rows * cellH - lower.sprite.height * scale - footInset(geometry);
      top = actorTop(geometry, lower) * cellH + headPadding + Math.max(0, Math.floor(headPixel / lower.sprite.width)) * scale;
    }
    const rasterHeight = Math.min(height, edge * cellH - top);
    if (top < 0 || rasterHeight <= 0) continue;
    const sprite = shadowSprite(width, rasterHeight, leading, strength, color);
    if (!sprite) continue;
    shadows.push({id: actor.id, x, y: Math.floor(top / cellH), topPadding: top % cellH,
      sprite, ...(lower && {onActor: lower.id})});
  }
  return shadows;
}
