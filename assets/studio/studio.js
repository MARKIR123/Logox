import {drawRoom} from './room.js';

const $ = id => document.getElementById(id);
// Keep the capability in the current tab only. No localStorage or cookie.
let token = location.hash.slice(1);
try {
  if (token) sessionStorage.setItem('studio', token);
  else token = sessionStorage.getItem('studio');
} catch { /* Storage is optional. Reopen from the terminal if the tab is refreshed. */ }
history.replaceState(null, '', '/');
const headers = {Authorization: 'Bearer ' + token};
let view, owner = '', kind = 'papers', current, picked, sending = false, online = false;
let motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let timer, frame, rosterKey, markerKey;
let wasLatest = true;
const marks = new Map();
const drafts = new Map();
const empty = {
  papers: ['A quiet desk', 'The next exchange in this session will appear here. Start in the terminal, then come back to select a passage.'],
  changes: ['No edits on the desk', 'Recorded Edit and Write previews appear here as they are saved. Your project files aren’t scanned.'],
  methods: ['Room to grow', 'Project skills shared with the team will appear here. Use /skills in Logox to manage them.'],
};
const time = n => n ? new Date(n).toLocaleString('en-GB', {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
const status = m => ({waiting_input:'Awaiting input', completed:'Finished', cancelled:'Stopped', idle:'At rest', running:'Working', failed:'Interrupted', paused:'Paused', queued:'Queued'})[m.status] ?? m.status;
function element(tag, text) {const e = document.createElement(tag); e.textContent = text; return e;}
function button(name, action) {const e = element('button', '');e.setAttribute('aria-label', name);e.onclick = action;return e;}
function pressed(e, on) {e.setAttribute('aria-pressed', String(on));}
function filter() {return view[kind].filter(p => !owner || p.owner === owner);}
function choose(id) {
  owner = owner === id ? '' : id;
  if (owner && !filter().length) kind = Object.keys(empty).find(k => view[k].some(p => p.owner === owner)) ?? 'papers';
  render(true);
}
function draw(ms = 0) {
  cancelAnimationFrame(frame);
  if (document.hidden || !view) return;
  const positions = drawRoom($('room'), view.members.slice(0,4), owner, motion ? ms / 1000 : 0);
  const key = positions.map(p => p.id).join('\0');
  if (key !== markerKey) {
    markerKey = key; marks.clear(); $('markers').replaceChildren();
    for (const p of positions) {
      const m = view.members.find(m => m.id === p.id);
      if (!m) continue;
      const b = button('See ' + m.name, () => choose(m.id));
      b.className = 'pin'; b.append(element('span', m.name));
      $('markers').append(b); marks.set(m.id, b);
    }
  }
  for (const p of positions) {
    const b = marks.get(p.id); if (!b) continue;
    b.style.left = (100*p.x) + '%'; b.style.top = (100*p.y) + '%'; pressed(b, p.id === owner);
  }
  if (motion && online) frame = requestAnimationFrame(tick);
  function tick(now) {if (now - ms >= 95) draw(now); else frame = requestAnimationFrame(tick);}
}
function motionLabel() {
  $('motion').textContent = motion ? 'Ⅱ' : '▶';
  $('motion').title = motion ? 'Pause animation' : 'Play animation';
  $('motion').setAttribute('aria-label', $('motion').title);
}
function roster() {
  const key = JSON.stringify([owner, view.members]);
  if (key === rosterKey) return;
  rosterKey = key;
  const m = view.members.find(m => m.id === owner);
  $('task').textContent = m ? [m.name,status(m),m.task,m.model].filter(Boolean).join(' · ') : 'Select a colleague to follow their work.';
  pressed($('everyone'), !owner);
  $('cast').replaceChildren(...view.members.map(m => {
    const b = button(m.name, () => choose(m.id)); pressed(b, owner === m.id);
    b.className = m.active ? 'person live' : 'person';
    const sigil = element('i', Array.from(m.name)[0]);
    if (/^#[a-f0-9]{6}$/i.test(m.color)) sigil.style.backgroundColor = m.color + '56';
    b.title = [m.name, status(m), m.task, m.model].filter(Boolean).join(' · ');
    b.append(sigil, element('b',m.name), element('small',m.active && m.task ? m.task : status(m)));
    return b;
  }));
  draw(performance.now());
}
function selection(pick) {
  picked = pick;
  $('picked').hidden = !pick;
  $('picked').firstElementChild.textContent = pick?.text ?? '';
  for (const p of $('text').children) p.classList.toggle('picked', !!pick && Number(p.dataset.offset) === pick.offset && p.textContent === pick.text);
  state();
}
function state(message) {
  const fits = !!picked && picked.text.length <= 4000;
  $('send').disabled = !fits || sending || !online || !view.canReturn;
  $('feedback').textContent = message ?? (!online ? 'Disconnected. Run /studio again.' :
    !view.canReturn ? 'Return to ' + view.recipient + ' in the terminal.' :
    !current ? '' : !picked ? 'Click a passage or select text.' : !fits ? 'Choose up to 4,000 characters.' : 'To ' + view.recipient + ' · Not sent automatically');
}
function remember() {
  if (!current) return;
  if ($('note').value || picked) drafts.set(current.id, {note:$('note').value, picked});
  else drafts.delete(current.id);
}
function show(p, reset = false) {
  const changed = current?.id !== p?.id;
  if (changed) remember();
  if (reset || changed) {getSelection().removeAllRanges(); $('list').hidden = true;}
  const all = filter(), at = p ? all.findIndex(a => a.id === p.id) : -1;
  $('count').textContent = at >= 0 ? (all.length-at) + ' / ' + all.length : 'No items';
  wasLatest = at <= 0;
  $('index').disabled = !all.length;
  $('index').title = 'Browse ' + all.length + ' recent items';
  $('older').disabled = at < 0 || at >= all.length - 1;
  $('newer').disabled = at <= 0;
  if (!reset && !changed && p?.text === current?.text && p?.source === current?.source) return;
  if (!changed && !reset && (picked || !$('note').value && !getSelection().isCollapsed && $('text').contains(getSelection().anchorNode))) return;
  current = p;
  $('when').textContent = time(p?.time);
  $('source').textContent = p?.source || 'Logox Studio';
  $('title').textContent = p ? (kind === 'papers' ? '' : p.title) : owner ? 'No recent items' : empty[kind][0];
  $('title').hidden = !$('title').textContent;
  const body = $('text'); body.replaceChildren(); body.className = kind;
  const text = p ? p.text : owner ? 'Choose Everyone to return to the whole team.' : empty[kind][1];
  // Keep offsets in the original saved preview. Hidden rows are not source text.
  const diff = p && kind === 'changes';
  const passages = diff ? /[^\n]+/gu : /[^\n]+(?:\n(?!\n)[^\n]+)*/gu;
  let omitted = 0;
  function flushOmitted() {
    if (omitted) body.append(element('aside', '− ' + omitted + (omitted === 1 ? ' removed line' : ' removed lines') + ' · text withheld'));
    omitted = 0;
  }
  for (const m of text.matchAll(passages)) {
    if (diff && m[0] === '-…') {omitted++;continue;}
    flushOmitted();
    const block = element('p', m[0]); block.dataset.offset = m.index;
    if (diff) block.className = m[0][0] === '+' ? 'added' : m[0][0] === '-' ? 'removed' : 'meta';
    if (p) block.onclick = () => {if (getSelection().isCollapsed) selection({offset:m.index,text:m[0]});};
    body.append(block);
  }
  flushOmitted();
  if (changed || reset) {
    const prior = p && drafts.get(p.id);
    $('note').value = prior?.note ?? ''; selection(prior?.picked);
    document.querySelector('article').scrollTop = 0;
  }
  $('annotate').hidden = !p;
}
function render(reset = false) {
  if (reset) remember();
  $('project').textContent = view.project;
  $('foot').textContent = view.project + ' · Local to this session';
  roster();
  for (const e of document.querySelectorAll('nav button')) pressed(e, e.dataset.kind === kind);
  const all = filter();
  const same = !reset && all.find(p => p.id === current?.id);
  if (!same && !reset && current && (picked || $('note').value)) {state('This passage left the live view. Your note is still here.');return;}
  // Follow new work only when reading the latest and not writing or selecting.
  const follow = !reset && wasLatest && !picked && !$('note').value && getSelection().isCollapsed && !document.querySelector('article').scrollTop && $('list').hidden;
  show(follow ? all[0] : same || all[0], reset);
}
function readSelection() {
  const sel = getSelection();
  if (!current || sel.isCollapsed) return;
  const range = sel.getRangeAt(0), span = node => node.parentElement?.closest('#text p');
  const a = span(range.startContainer), b = span(range.endContainer);
  if (a && b) {
    const offset = Number(a.dataset.offset) + range.startOffset;
    const text = current.text.slice(offset, Number(b.dataset.offset) + range.endOffset);
    if (kind === 'changes' && /^-…$/m.test(text)) {
      selection(undefined); state('Select visible lines on one side of the hidden text.'); return;
    }
    if (text.trim()) selection({offset, text});
  }
}
$('text').addEventListener('mouseup', readSelection);
document.addEventListener('selectionchange', readSelection);
$('everyone').onclick = () => choose('');
$('motion').onclick = () => {motion = !motion;motionLabel();draw(performance.now());};
$('guide').onclick = () => document.querySelector('dialog').showModal();
$('clear').onclick = () => {getSelection().removeAllRanges();selection(undefined);};
for (const b of document.querySelectorAll('nav button')) b.onclick = () => {kind = b.dataset.kind;render(true);};
$('older').onclick = () => show(filter()[filter().findIndex(p => p.id === current.id)+1]);
$('newer').onclick = () => show(filter()[filter().findIndex(p => p.id === current.id)-1]);
$('index').onclick = () => {
  $('list').hidden = !$('list').hidden;
  if (!$('list').hidden) $('list').replaceChildren(...filter().map(p => {
    const b = button(p.title, () => {remember();show(p,true);}); b.append(element('small', p.source + '   ' + time(p.time)),element('span',p.title)); return b;
  }));
};
$('note').addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing && !e.repeat) {
    e.preventDefault(); $('send').click();
  }
});
$('send').title = 'Add to terminal draft · Ctrl / ⌘ + Enter';
$('send').onclick = async () => {
  const id = current.id, note = $('note').value, sent = picked;
  sending = true;state('Adding to draft…');
  try {
    const r = await fetch('/note', {method:'POST', headers:{...headers,'Content-Type':'application/json'}, body:JSON.stringify({id,...sent,note})});
    if (!r.ok) {state('Check your terminal window, selection and draft, then try again.');return;}
    const prior = drafts.get(id);
    if (prior?.picked === sent && prior.note === note) drafts.delete(id);
    if (current?.id === id && picked === sent && $('note').value === note) {
      getSelection().removeAllRanges();
      $('note').value = '';drafts.delete(id);selection(undefined);
    }
    state('In your terminal draft · Not sent');
  } catch {state('Check your terminal draft before trying again.');}
  finally {sending=false;$('send').disabled = !online || !view.canReturn || !picked || picked.text.length > 4000;}
};
async function refresh() {
  clearTimeout(timer);
  if (document.hidden) return;
  draw(performance.now());
  try {
    if (!token) throw new Error();
    const r = await fetch('/state',{headers});
    if (!r.ok) throw new Error();
    const old = view;view = await r.json();
    if (!view) throw new Error();
    const reconnecting = !online;
    online = true;$('connection').textContent='Live';$('connection').className='live';
    if (reconnecting || JSON.stringify(old) !== JSON.stringify(view)) render(!old);
    if (!current) $('annotate').hidden = true;
    if (reconnecting || old?.canReturn !== view.canReturn) {draw(performance.now());state();}
    timer = setTimeout(refresh, view.members.some(m => m.active) ? 1300 : 3200);
  } catch {
    online = false;$('connection').className='';$('connection').textContent='Offline';state();
    if (!view) $('title').textContent = 'Open /studio from Logox to connect.';
  }
}
document.addEventListener('visibilitychange', refresh);
document.addEventListener('keydown', e => {if (e.key === 'Escape') $('list').hidden = true;});
motionLabel(); refresh();
