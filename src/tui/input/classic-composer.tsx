import {displayWidth} from '../terminal/text.js';
import {rulePill} from '../timeline/timeline-overlay.js';
import {ComposerRule, historyCounter, RecallLight} from './composer-fade.js';
import {ComposerLines} from './composer-lines.js';
import type {ComposerShell} from './dock.js';
import {echoesControl} from './echoes-control.js';
import {draftSelection, layoutInput} from './editor.js';
import {COMPOSER_EXPAND_LABEL, COMPOSER_EXPAND_PADDING} from './fullscreen-editor.js';

export const classicComposer: ComposerShell = {
  layout(model, width, availableRows) {
    const promptGlyph = model.editingCustom ? 'Extra preference › ' : '❯ ';
    const promptWidth = displayWidth(promptGlyph);
    const expandWidth = model.canExpand && width >= 6 ? displayWidth(COMPOSER_EXPAND_LABEL) + COMPOSER_EXPAND_PADDING * 2 : 0;
    const textWidth = width - (expandWidth ? expandWidth + 1 : 0);
    const inputColumns = Math.max(1, textWidth - promptWidth - 1);
    const inputLayout = layoutInput(model.draft, inputColumns);
    const border = availableRows >= 3 ? 1 : 0;
    const inputHeight = model.editable ? Math.max(1, Math.min(5, availableRows - 2 * border - 1, inputLayout.lines.length)) : 1;
    return {width, before: border, after: border, promptGlyph, promptWidth, textWidth, inputColumns, inputLayout, inputHeight,
      expand: expandWidth ? {x: width - expandWidth, width: expandWidth, row: border} : undefined,
      ...(border ? {jumpRow: 0, perchRow: 0, echoesRow: border + inputHeight} : {})};
  },
  historyReserve: position => historyCounter(position)?.reserve,
  jump: rulePill,
  echoes: echoesControl,
  View({model, layout, view, choiceSummary, accent, active, motion, imageHover, expandHovered, paintedColor, perchX, jump, jumpHovered, echoes, echoesHovered}) {
    const {history, editable, editingCustom} = model;
    const {before, after, width, inputHeight, textWidth, promptWidth, promptGlyph, expand} = layout;
    return <RecallLight enabled={!!history && active && motion}>
      {before > 0 && <ComposerRule color={accent} width={width} active={active} motion={motion} paintedColor={paintedColor}
        history={history} perchX={perchX} inset={jump} hovered={jumpHovered}/>}
      <ComposerLines editable={editable} height={inputHeight} width={width} textWidth={textWidth} view={view} selection={draftSelection(model.draft)}
        promptWidth={promptWidth} promptGlyph={promptGlyph} promptColor={accent} active={active} motion={motion} editingCustom={editingCustom} showExpandButton={!!expand}
        recalling={!!history} imageHover={imageHover} expandHovered={expandHovered} choiceSummary={choiceSummary}/>
      {after > 0 && <ComposerRule color={accent} width={width} active={active} motion={motion}
        recalling={!!history} fixed={echoes} hovered={echoesHovered}/>}
    </RecallLight>;
  },
};
