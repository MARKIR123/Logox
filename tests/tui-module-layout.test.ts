import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';

const source = new URL('../../src/tui/', import.meta.url);
const output = new URL('../src/tui/', import.meta.url);
const layout: Record<string, string[]> = {
  appearance: ['call-mark.ts', 'marks.ts', 'working-light.ts', 'page-ground.ts', 'family.ts', 'accent.ts', 'actor-style.ts', 'animation.ts', 'colors.ts', 'emblem.ts', 'hover.ts', 'lighting.ts', 'plan-status.ts', 'selection.ts', 'theme.ts'],
  commands: ['floating-menu.ts', 'menu-shell.ts', 'command-menu.tsx', 'command-suggestions.tsx', 'completion.ts', 'query-match.ts'],
  components: ['activity-heatmap.ts', 'card.tsx', 'group-header.ts', 'hover-tooltip.ts', 'key-hints.tsx', 'kpi-grid.ts', 'list-frame.tsx', 'meter-bar.ts', 'option-row.ts', 'panel-frame.tsx', 'rule-row.ts', 'scroll-thumb.ts', 'split-pane.ts', 'tab-row.ts', 'toggle-marker.ts'],
  gallery: ['marks.tsx', 'working-rows.tsx', 'shell-specimens.tsx', 'card-composition.tsx', 'composition.tsx', 'foundations.tsx', 'gallery.tsx', 'patterns.tsx', 'settings-practice.tsx', 'specimens.tsx'],
  input: ['classic-composer.tsx', 'classic-editor.tsx', 'editor-shell.ts', 'dock-shell.ts', 'dock.ts', 'inbox-model.ts', 'composer-actions.ts', 'composer-fade.tsx', 'composer-lines.tsx', 'echoes-control.ts', 'draft-line.tsx', 'editor.ts', 'focus-regions.ts', 'fullscreen-editor.tsx', 'input-delivery.ts', 'keyboard.ts', 'message-actions.ts', 'mouse-router.ts', 'notice-actions.ts', 'pending-list.ts', 'pending-rows.tsx', 'quote.ts', 'screen-heights.ts', 'shell-context.ts', 'title-editor.ts', 'use-input-history.ts'],
  interactions: ['approval-dock.tsx', 'approval-presentation.ts', 'approval-shell.ts', 'approval-stage.ts', 'question-classic.tsx', 'question-shell.ts', 'answer-actions.ts', 'approval-view.ts', 'choice-style.ts', 'choice-summary.ts', 'interaction-card.tsx', 'production-question.tsx', 'question-dock.tsx', 'question-panel.tsx', 'response-draft.ts', 'review-panel.tsx', 'review-rows.ts', 'tab-bar.ts'],
  login: ['account-panel.tsx', 'login.tsx', 'login-wizard.tsx'],
  panels: ['sidebar-shell.ts', 'anamnesis-layout.ts', 'anamnesis-page.tsx', 'anamnesis-revision.tsx', 'card-frame.ts', 'changes-model.ts', 'command-result.tsx', 'echoes-history.ts', 'echoes-layout.ts', 'echoes-page.tsx', 'echoes-passages.ts', 'echoes-types.ts', 'ensemble-layout.ts', 'ensemble-page.tsx', 'ensemble-tree.ts', 'hover-fade.ts', 'image-lightbox-view.ts', 'image-lightbox.tsx', 'notices-layout.ts', 'notices-page.tsx', 'overlay-page.tsx', 'panel-text.ts', 'permissions-editor.ts', 'picker.tsx', 'plan-goals.ts', 'plan-sidebar-view.tsx', 'providers-layout.ts', 'providers-page.tsx', 'rename-session.tsx', 'session-picker-layout.ts', 'session-picker.tsx', 'settings-layout.ts', 'settings-page.tsx', 'sidebar-frame.ts', 'sidebar-pages.ts', 'sidebar-tabs.ts', 'tabbed-page.tsx', 'team-sidebar.ts', 'team-stage.ts', 'theme-layout.ts', 'theme-page.tsx', 'theme-sample-data.ts', 'theme-sample.ts', 'toggle-list.tsx', 'use-team-sidebar.ts', 'workbench-grid.ts', 'workbench-history.tsx', 'workbench-insights.ts', 'workbench-library.ts', 'workbench-page.tsx'],
  previews: ['provider-wizard-preview.ts', 'question-preview.tsx', 'slash-preview.tsx'],
  status: ['classic-footer.tsx', 'footer-facts.ts', 'footer-shell.ts', 'pill-facts.ts', 'actor-pills.tsx', 'footer-bar.tsx', 'footer-model.ts', 'model-mark.ts', 'notice-line.ts', 'notification-line.ts', 'statusbar-editor.tsx', 'statusbar.ts', 'use-active-pills.ts', 'use-footer-clock.ts', 'use-notices.ts', 'use-persistent-notices.ts'],
  studio: ['server.ts', 'snapshot.ts', 'use-studio.ts', 'workspace.ts'],
  terminal: ['caret.tsx', 'plane-backdrop.ts', 'plane-light.ts', 'clipboard.ts', 'focus.ts', 'image-graphics.ts', 'image-protocol.ts', 'image-raster.ts', 'image-source.ts', 'ink-shadow.ts', 'metrics.ts', 'mouse.ts', 'notify.ts', 'sixel-worker.ts', 'sixel.ts', 'terminal-input.ts', 'terminal-plane.ts', 'terminal.tsx', 'text.ts', 'title.ts', 'win32-input.ts'],
  theater: ['art.ts', 'critter-art.ts', 'critter-click.ts', 'critter-drag.ts', 'critter-ground.ts', 'critter-helpers.ts', 'critter-idle.ts', 'critter-plate.ts', 'critter-symbols.ts', 'critter.ts', 'director.ts', 'facts.ts', 'layout.ts', 'render-halfblock.ts', 'render-sixel.ts', 'use-theater.ts'],
  retro: ['ledger.ts', 'light.ts', 'scroller.ts', 'prose.ts', 'page.ts', 'glaze.ts', 'sidebar.ts', 'approval.ts', 'question.tsx', 'composer.tsx', 'editor.tsx', 'footer.tsx', 'inbox.ts', 'menu.ts', 'sea.ts', 'mark.ts', 'sheet.ts', 'slab.ts', 'start.ts', 'block.ts', 'glass.ts', 'look.ts', 'rows.ts', 'sample.ts', 'tab-light.ts', 'water.ts', 'cabinet.ts', 'recollection.ts', 'weather.ts', 'pixels.ts', 'snow.ts', 'rain.ts', 'aurora.ts'],
  timeline: ['start-shell.ts', 'exchanges.ts', 'look.ts', 'activity-card.tsx', 'actor-dispatch.ts', 'actor-location.ts', 'corner-core.ts', 'corner-row.ts', 'fold-id.ts', 'fold-mark.ts', 'group-row.ts', 'image-links.ts', 'image-thumb.ts', 'latex.ts', 'live-plan.ts', 'live-status.ts', 'markdown-table.ts', 'markdown.ts', 'mermaid.ts', 'message-margin.ts', 'notice-row.ts', 'peer-message.ts', 'report-receipt.ts', 'row-document.ts', 'row-presentation.ts', 'scroller-geometry.ts', 'scroller-lens.ts', 'scroller-preview.ts', 'scroller-text.ts', 'scroller.ts', 'tool-card.ts', 'tool-code.ts',
    'scene.ts', 'segments.ts', 'selection.ts', 'speaker-blocks.ts', 'stage.ts', 'stop-control.ts', 'thinking-groups.ts', 'tool-groups.ts', 'timeline-click.ts', 'timeline-overlay.ts', 'timeline-pane.tsx', 'tool-ui.ts', 'use-reading.ts', 'use-splash.ts', 'viewport.ts'],
};

const sourceModules = (directory: URL) => readdirSync(directory, {withFileTypes: true})
  .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name)).map(entry => entry.name).sort();
const outputModules = (directory: URL) => readdirSync(directory, {withFileTypes: true})
  .filter(entry => entry.isFile() && /(?:\.js(?:\.map)?|\.d\.ts)$/.test(entry.name)).map(entry => entry.name).sort();
const emitted = (files: string[]) => files.flatMap(file => ['.js', '.js.map', '.d.ts'].map(extension =>
  file.replace(/\.tsx?$/, extension))).sort();

test('UI source and build use responsibility-based directories with only two root entrypoints', () => {
  const entrypoints = ['app.tsx', 'application.tsx'];
  assert.deepEqual(sourceModules(source), entrypoints);
  assert.deepEqual(outputModules(output), emitted(entrypoints), 'Dirty builds remove retired root modules');
  for (const root of [source, output]) {
    const directories = readdirSync(root, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    assert.deepEqual(directories, Object.keys(layout).sort(), 'Only responsibility-based directories remain');
  }
  for (const [directory, files] of Object.entries(layout)) {
    assert.deepEqual(sourceModules(new URL(directory + '/', source)), [...files].sort(), directory + ' source ownership');
    assert.deepEqual(outputModules(new URL(directory + '/', output)), emitted(files), directory + ' build ownership');
  }
  for (const stem of ['dsh-command-suggestions', 'dsh-question-panel']) {
    for (const extension of ['.js', '.js.map', '.d.ts']) {
      assert.equal(existsSync(new URL(stem + '.test' + extension, import.meta.url)), false, stem + extension);
    }
  }
});

test('primitive controls have no business imports and production never imports previews', () => {
  for (const [directory, files] of Object.entries(layout)) {
    for (const name of files) {
      const file = new URL(directory + '/' + name, source);
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\()\s*['"]([^'"]+)['"]/g)) {
        const specifier = match[1]!;
        if (!specifier.startsWith('.')) continue;
        const dependency = new URL(specifier, file);
        const local = dependency.pathname.startsWith(source.pathname) ? dependency.pathname.slice(source.pathname.length) : '../outside-tui';
        if (directory !== 'previews') assert.ok(!local.startsWith('previews/'), directory + '/' + name + ' imports an acceptance preview');
        if (directory === 'components') assert.match(local,
          /^(?:components\/|appearance\/(?:theme|family|page-ground|accent|hover|lighting|selection)\.js$|terminal\/(?:text|mouse)\.js$|input\/editor\.js$)/,
          name + ' must depend only on neutral UI foundations: ' + specifier);
      }
    }
  }
});

test('any retained third-party notices are preserved independently of module layout', () => {
  const name = 'THIRD-PARTY-LICENSES.txt';
  if (!existsSync(new URL(name, source))) {
    assert.equal(existsSync(new URL(name, output)), false, 'Dirty builds remove retired notices');
    return;
  }
  const license = readFileSync(new URL(name, source), 'utf8');
  assert.match(license, /Copyright \(c\) 2026, chimney \(ccch1mneyyy\)/);
  assert.match(license, /Permission is hereby granted/);
  assert.equal(readFileSync(new URL(name, output), 'utf8'), license);
});
