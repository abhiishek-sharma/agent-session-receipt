import { analyze } from './parser.js';
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const COPY_LOG = 'cp "$(ls -t ~/.claude/projects/*/*.jsonl | head -1)" ~/Desktop/session-log.jsonl';

function list(title, items) {
  if (!items.length) return [];
  const ul = el('ul');
  for (const [main, note] of items) { const li = el('li'); li.append(el('code', main), el('span', note, 'dim')); ul.append(li); }
  return [el('h2', title), ul];
}
function show(raw, name) {
  const r = analyze(raw);
  const change = (c) => [c.target ?? c.how, [`line ${c.line}`, c.target && c.how !== c.target ? c.how : '', c.note].filter(Boolean).join(' · ')];
  $('out').replaceChildren(
    el('p', r.headline, r.verdict), el('p', r.reason),
    el('h2', 'Next step'), el('p', r.next.text), ...(r.next.command ? [el('code', r.next.command)] : []),
    ...(r.format === 'text' ? [
      el('p', 'On a Mac, paste this in Terminal. It copies your most recently used session to your Desktop:'),
      el('code', COPY_LOG),
      el('p', 'Then drop session-log.jsonl from your Desktop here. For an older session, pick its .jsonl file from ~/.claude/projects/.'),
    ] : []),
    ...list('Last passing check', r.lastPass ? [[r.lastPass.command, `line ${r.lastPass.line} · ${r.lastPass.kind} · ${r.lastPass.why}`]] : []),
    ...list('What happened after it', r.after.map(change)),
    ...list('Steps this export hides', r.format === 'text' && !r.lastPass ? r.changes.filter((c) => !c.target).map(change) : []),
    ...list('All checks', r.checks.map((c) => [c.command, `line ${c.line} · ${c.kind} · ${c.status}: ${c.why}`])),
    el('p', `${name}: ${r.changes.length} changes or possible changes, ${r.checks.length} checks, ${r.badLines} unreadable lines. This shows what the log says, not that the code is correct.`, 'dim'),
  );
  $('out').firstChild.id = 'answer';
  $('out').hidden = false;
}
const read = async (f) => { if (f) show(await f.text(), f.name); };
$('file').onchange = (e) => { read(e.target.files[0]); e.target.value = ''; };
$('drop').ondragover = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = (e) => { e.preventDefault(); $('drop').classList.remove('over'); read(e.dataTransfer.files[0]); };
$('sample').onclick = async () => show(await (await fetch('sample.jsonl')).text(), 'Made-up sample');
