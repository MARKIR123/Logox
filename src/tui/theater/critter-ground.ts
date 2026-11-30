import {parseHex, toHex} from '../terminal/image-raster.js';
import type {CritterBox} from './critter-drag.js';
import {actorTop, footInset, stageEdge, type ActorView, type StageGeometry, type StageShadow} from './layout.js';

const SHADOW_DARKEN = 0.22;

function shade(color: string, ratio: number): string {
  const {r, g, b} = parseHex(color);
  return toHex(Math.round(r * ratio), Math.round(g * ratio), Math.round(b * ratio));
}

/** Shadows are in screen pixels (virtual half-block pixels when Sixel is off). */
export function critterShadows(actors: readonly ActorView[], destinations: ReadonlyMap<string, CritterBox>,
  geometry: StageGeometry, background: string, drag?: {readonly id: string; readonly x: number}): StageShadow[] {
  const edge = stageEdge(geometry);
  const scale = geometry.pixelScale ?? (geometry.size === 'full' ? 2 : 1);
  const {width: cellW, height: cellH} = geometry.cell;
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
    let top = bottom - (geometry.pixelScale === undefined ? 1 : height);
    let shadowColor = background;
    if (lower?.sprite) {
      const headPixel = lower.sprite.pixels.findIndex(Boolean);
      const headPadding = geometry.spriteCells(lower.art).rows * cellH - lower.sprite.height * scale - footInset(geometry);
      top = actorTop(geometry, lower) * cellH + headPadding + Math.max(0, Math.floor(headPixel / lower.sprite.width)) * scale;
      shadowColor = lower.plateColor ?? lower.color;
    }
    const rasterHeight = Math.min(geometry.pixelScale === undefined ? 1 : height, edge * cellH - top);
    if (top < 0 || rasterHeight <= 0) continue;
    const rasterWidth = leading + width;
    const center = shade(shadowColor, 1 - SHADOW_DARKEN), rim = shade(shadowColor, 1 - SHADOW_DARKEN / 2);
    const edgeRadius = Math.max(0, 1 - 1 / Math.max(2, Math.min(width, rasterHeight)));
    const pixels = Array.from({length: rasterWidth * rasterHeight}, (_, i) => {
      const px = i % rasterWidth - leading, py = Math.floor(i / rasterWidth);
      if (px < 0) return null;
      const dx = (2 * px + 1) / width - 1, dy = (2 * py + 1) / rasterHeight - 1;
      const distance = dx ** 2 + dy ** 2;
      return distance > 1 ? null : distance > edgeRadius ? rim : center;
    });
    shadows.push({id: actor.id, x, y: Math.floor(top / cellH), topPadding: top % cellH,
      sprite: {width: rasterWidth, height: rasterHeight, pixels}, ...(lower && {onActor: lower.id})});
  }
  return shadows;
}
