// The compact composer body: prompt glyph, visible input lines with the selection fill, the expand button, and the
// one-line choice summary shown while a question owns the keyboard. The shell supplies the same geometry used by the editor.
import {Box, Text} from 'ink';
import {ComposerPrompt} from './composer-fade.js';
import {palette} from '../appearance/theme.js';
import {clipLine} from '../terminal/text.js';
import {COMPOSER_EXPAND_LABEL, COMPOSER_EXPAND_PADDING} from './fullscreen-editor.js';
import {DraftLine} from './draft-line.js';
import {inputViewport, type draftSelection} from './editor.js';

export interface ComposerLinesProps {
  editable: boolean;
  height: number;
  width: number;
  textWidth: number;
  view: ReturnType<typeof inputViewport>;
  selection: ReturnType<typeof draftSelection>;
  promptWidth: number;
  promptGlyph: string;
  promptColor: string;
  /** The composer has the keyboard: its prompt marker is at full colour, otherwise it fades to a muted tone. */
  active?: boolean;
  recalling?: boolean;
  motion?: boolean;
  editingCustom: boolean;
  showExpandButton: boolean;
  imageHover: number | undefined;
  expandHovered: boolean;
  choiceSummary: string;
}

export function ComposerLines({editable, height, width, textWidth, view: inputView, selection: inputSelection, promptWidth, promptGlyph, promptColor: composerPrompt,
  editingCustom, showExpandButton, expandHovered, imageHover, choiceSummary, active = true, motion = true, recalling = false}: ComposerLinesProps) {
  return <Box height={height} flexShrink={0} flexDirection="column" overflow="hidden">
      {editable ? inputView.lines.map((line, index) => <Box key={index} height={1} flexShrink={0}>
        <Box width={textWidth} overflow="hidden"><Text wrap="truncate" color={palette.composerFg}>
          {promptWidth > 0 && (index > 0 ? ' '.repeat(promptWidth) : editingCustom ? <Text color={palette.user}>{promptGlyph}</Text>
            : <ComposerPrompt glyph={promptGlyph} color={composerPrompt} active={active} motion={motion} recalling={recalling}/>)}
          <DraftLine line={line} selection={inputSelection} hover={imageHover}/>
        </Text></Box>
        {showExpandButton && index === 0 && <Text color={expandHovered ? palette.strong : palette.muted}>{' '.repeat(COMPOSER_EXPAND_PADDING + 1) + COMPOSER_EXPAND_LABEL + ' '.repeat(COMPOSER_EXPAND_PADDING)}</Text>}
      </Box>) : <Text color={palette.muted} wrap="truncate">{clipLine(choiceSummary, width)}</Text>}
    </Box>;
}
