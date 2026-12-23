import {useMemo, useState} from 'react';
import type {SgrMouseEvent} from '../terminal/mouse.js';
import type {PlanePane} from '../terminal/terminal-plane.js';
import type {MenuLayer, MenuModel, MenuOffer, MenuShell} from './menu-shell.js';

/** Refuse a layer outside the plane: the ordinary dock remains available even on tiny terminals. */
export function menuLayer(shell: MenuShell | undefined, model: MenuModel, offer: MenuOffer) {
  if (!shell || !model.items.length || offer.height <= 0 || offer.width <= 0) return;
  const layer = shell(model, offer);
  if (layer && layer.width > 0 && layer.height > 0 && layer.x >= 0 && layer.y >= 0 &&
      layer.x + layer.width <= offer.width && layer.y + layer.height <= offer.height) return layer;
}

export function menuPointer(layer: MenuLayer, event: SgrMouseEvent, hover: (index: number | undefined) => void,
  select: (index: number) => void, step: (direction: number) => void) {
  const {x, y, action} = event;
  const inside = x >= layer.x && y >= layer.y && x < layer.x + layer.width && y < layer.y + layer.height;
  const hit = inside ? layer.hit(x, y) : undefined;
  if (action === 'move') hover(hit);
  if (!inside) return false;
  if (action === 'wheel_up' || action === 'wheel_down') step(action === 'wheel_up' ? -1 : 1);
  if (action === 'press' && event.button === 0 && hit !== undefined) select(hit);
  return true;
}

export function useFloatingMenu(layer: MenuLayer | undefined, select: (index: number) => void, step: (direction: number) => void) {
  const [over, setOver] = useState<{layer: MenuLayer; index: number}>();
  const hovered = over && over.layer === layer ? over.index : undefined;
  const pane = useMemo<PlanePane | undefined>(() => layer && ({...layer, paint: backdrop => layer.paint(backdrop, hovered)}), [layer, hovered]);
  const mouse = layer && ((event: SgrMouseEvent) => menuPointer(layer, event, index => {
    if (index !== hovered) setOver(index === undefined ? undefined : {layer, index});
  }, select, step));
  return {pane, mouse};
}
