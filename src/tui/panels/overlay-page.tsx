// The full-screen takeovers that replace the whole layout: the expanded composer and the result, settings, ensemble and
// tabbed-page surfaces. Returns null when none applies. It is a plain function (not a component) so the tree `App` returns,
// including its `MouseHost` root, is exactly what the inline branches used to return.
import type {ReactElement} from 'react';
import {FullscreenEditor} from '../input/fullscreen-editor.js';
import type {ShellContext} from '../input/shell-context.js';
import {MouseHost} from '../terminal/mouse.js';
import {copyToClipboard} from '../terminal/clipboard.js';
import {CommandResultPanel} from './command-result.js';
import {AnamnesisPage} from './anamnesis-page.js';
import {EnsemblePage} from './ensemble-page.js';
import {ImageLightbox} from './image-lightbox.js';
import {Gallery} from '../gallery/gallery.js';
import {NoticesPage} from './notices-page.js';
import {runNoticeAction} from '../input/notice-actions.js';
import {PlanOverlay} from './plan-sidebar-view.js';
import {SettingsPage} from './settings-page.js';
import {WorkbenchPage} from './workbench-page.js';
import {TabbedPage} from './tabbed-page.js';
import {ThemePage} from './theme-page.js';

export function overlayPage(ctx: ShellContext): ReactElement | null {
  const {close, closing, composerExpanded, composerMode, currentView, draft, exitDeadline, flash, interrupt, motion = true, notice, onDraft, roles, screenRows,
      sendSceneInput, setComposerMode, setDraft, setNotice, steerInput, subscribeMouse, surface, surfaces,
      width, windowColor, planSidebar, notices, noticeBoard} = ctx;
  if (composerExpanded) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <FullscreenEditor imageDir={ctx.imageDir} openImage={path => surfaces?.openImage(path)} flash={flash} draft={draft} width={width} height={screenRows} disabled={closing} title={'Compose · ' + (roles[currentView]?.name ?? currentView)}
      to={{name: roles[currentView]?.name ?? currentView, symbol: roles[currentView]?.symbol}} motion={motion} notice={notice}
      onEdit={update => {setDraft(update); onDraft?.(); exitDeadline.current = 0; if (notice) setNotice('');}}
      onCollapse={() => {setComposerMode(null); exitDeadline.current = 0;}}
      onSubmit={() => sendSceneInput()} onSteer={steerInput}
      onCopy={text => {exitDeadline.current = 0; return copyToClipboard(ctx, text);}}
      onInterrupt={interrupt} onClose={close}
      scrollOffset={composerMode?.scrollOffset ?? null}
      onScroll={scrollOffset => setComposerMode(previous => previous && previous.scrollOffset !== scrollOffset ? {...previous, scrollOffset} : previous)}/>
  </MouseHost>;
  if (surface?.kind === 'result' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <CommandResultPanel key={surface.id} title={surface.title} text={surface.text} styled={surface.lines} markdown={surface.markdown === true} width={width} height={screenRows}
      onClose={() => surfaces.cancel()} onCopy={text => {exitDeadline.current = 0; return copyToClipboard(ctx, text);}}/>
  </MouseHost>;
  if (surface?.kind === 'image' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <ImageLightbox key={surface.id} path={surface.path} width={width} height={screenRows} onClose={() => surfaces.cancel()}/>
  </MouseHost>;
  if (surface?.kind === 'gallery' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <Gallery key={surface.id} width={width} height={screenRows} roles={roles} motion={motion && !surface.staticMode}
      address={surface.address} onCopy={text => copyToClipboard(ctx, text)}
      onCompare={axis => surfaces.compareTheme(surface.id, axis)} onClose={() => surfaces.cancel()}/>
  </MouseHost>;
  if (surface?.kind === 'notices' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <NoticesPage key={surface.id} notices={notices} width={width} height={screenRows} onClose={() => surfaces.cancel()}
      onAction={action => {surfaces.cancel(); runNoticeAction(ctx, action);}}
      onDismiss={id => {noticeBoard?.dismiss(id);}} onDismissAll={() => {noticeBoard?.dismissAll();}}/>
  </MouseHost>;
  if (surface?.kind === 'settings' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}><SettingsPage key={surface.id} items={surface.items} pages={surface.pages}
    width={width} height={screenRows} motion={motion} saving={surface.saving ?? false} error={surface.error ?? ''} notice={notice} sub={surface.sub} theme={surface.theme}
    onPreviewTheme={name => surfaces.previewTheme(surface.id, name)} onToggleThemeBackground={name => surfaces.toggleThemeBackground(surface.id, name)} onChooseTheme={name => {void surfaces.chooseTheme(surface.id, name);}} onCloseTheme={() => surfaces.cancel()}
    onSave={changes => {void surfaces.saveSettings(surface.id, changes);}} onPreview={(key, value) => surfaces.previewSetting(surface.id, key, value)}
    onDiscard={() => surfaces.cancel()} onOpenPage={id => surfaces.openSettingsPage(surface.id, id)} onCloseSub={() => surfaces.closeSettingsPage(surface.id)}
    onSubSave={(tabId, items, appearance) => surfaces.saveToggles(surface.id, tabId, items, appearance)}
    onSubAction={(tabId, action) => {void surfaces.triggerTabAction(surface.id, tabId, action);}}/></MouseHost>;
  if (surface?.kind === 'theme' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}><ThemePage key={surface.id} themes={surface.themes} current={surface.current} backgrounds={surface.backgrounds}
    width={width} height={screenRows} saving={surface.saving ?? false} error={surface.error ?? ''} notice={notice}
    onPreview={name => surfaces.previewTheme(surface.id, name)} onToggleBackground={name => surfaces.toggleThemeBackground(surface.id, name)} onChoose={name => {void surfaces.chooseTheme(surface.id, name);}} onCancel={() => surfaces.cancel()}/></MouseHost>;
  if (surface?.kind === 'ensemble' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}><EnsemblePage key={surface.id} data={surface.data} width={width} height={screenRows} notice={notice}
    onClose={() => surfaces.cancel()} onModel={actorId => {void surfaces.ensembleModel(surface.id, actorId).catch(error => flash(error instanceof Error ? error.message : String(error), 3500, 'error'));}}
    onNotice={text => flash(text, 3500, 'info')}
    onRestore={name => {void surfaces.ensembleRestore(surface.id, name).then(result => flash(result.message, 3500, result.ok ? 'success' : 'error'));}}
    onSkill={action => {void surfaces.ensembleSkill(surface.id, action).then(result => flash(result.message, 4000, result.ok ? 'success' : 'error'));}}
    onEdit={path => {void surfaces.ensembleEdit(surface.id, path).then(result => flash(result.message, 5000, result.ok ? 'success' : 'error'));}}/></MouseHost>;
  if (surface?.kind === 'anamnesis' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}><AnamnesisPage key={surface.id} data={surface.data} width={width} height={screenRows} motion={motion} error={surface.error ?? ''} notice={notice}
    onClose={() => surfaces.cancel()}
    onRevision={target => surfaces.anamnesisRevision(surface.id, target)}
    onRestore={(target, token) => surfaces.anamnesisRestoreRevision(surface.id, target, token)}
    onMarkRead={(kind, id) => {void surfaces.anamnesisMarkRead(surface.id, kind, id);}}
    onEdit={(kind, id) => {void surfaces.anamnesisEdit(surface.id, kind, id).then(result => {if (result.message) flash(result.message, 5000, result.ok ? 'success' : 'error');});}}
    onRemove={(kind, id) => {void surfaces.anamnesisRemove(surface.id, kind, id).then(result => {if (result.message) flash(result.message, 3500, result.ok ? 'success' : 'error');});}}
    onPromote={(kind, id) => {void surfaces.anamnesisPromote(surface.id, kind, id).then(result => {if (result.message) flash(result.message, 4000, result.ok ? 'success' : 'error');});}}
    onControl={id => {void surfaces.anamnesisControl(surface.id, id).then(result => {if (!result.close && result.message) flash(result.message, 3500, result.ok ? 'success' : 'error');});}}/></MouseHost>;
  if (surface?.kind === 'page' && surface.workbench && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}>
    <WorkbenchPage key={surface.id} view={surface.workbench} telemetry={surfaces.workbenchTelemetry} history={surfaces.workbenchHistory} evals={surfaces.workbenchEvals}
      width={width} height={screenRows} motion={motion} onClose={() => surfaces.cancel()}/>
  </MouseHost>;
  if (surface?.kind === 'page' && surfaces) return <MouseHost subscribe={subscribeMouse} color={windowColor}><TabbedPage key={surface.id} title={surface.title} tabs={surface.tabs}
    initialTab={surface.initialTab} width={width} height={screenRows} motion={motion} onClose={() => surfaces.cancel()}
    saving={surface.saving ?? false} error={surface.error ?? ''} notice={notice} onSave={(tabId, items, appearance) => surfaces.saveToggles(surface.id, tabId, items, appearance)}
    {...(surface.confirm ? {confirm: surface.confirm} : {})}
    onAction={(tabId, action) => {void surfaces.triggerTabAction(surface.id, tabId, action);}}/></MouseHost>;
  // A terminal too narrow to dock the plan sidebar opens it as a panel on the right edge, over everything else.
  if (!surface && planSidebar.overlay && planSidebar.panelVisible) {
    const panel = planSidebar.render(screenRows);
    if (panel) return <MouseHost subscribe={subscribeMouse} color={windowColor}><PlanOverlay lines={panel.lines} x={planSidebar.overlayX} width={planSidebar.overlayWidth} height={screenRows}/></MouseHost>;
  }
  return null;
}
