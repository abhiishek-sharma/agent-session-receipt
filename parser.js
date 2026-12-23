// Reads a Claude Code session log and answers one question:
// did any code change after the last check that clearly passed?
// Rule for every doubt: say "unknown", never guess a pass.

const DOCS = /\.(md|mdx|txt|log|rst|png|jpe?g|gif|webp|pdf|csv|jsonl)$/i;
const TEMP = /^(\/private)?\/(tmp|var\/folders)\//;
const READ_ONLY = new Set(('cat head tail less ls ll pwd cd echo printf grep egrep rg find wc sort uniq cut tr awk jq yq diff cmp file stat du df ' +
  'which type command whoami date sleep env export set unset test [ [[ true false exit return read basename dirname realpath readlink tree ps ' +
  'lsof kill pkill wait seq id uname hostname xxd od md5 shasum sha256sum gh open for while until case if elif fi done esac local shift trap : ' +
  'sed curl mkdir touch chmod source . ulimit nl comm column').split(' '));
const GIT_READ = /^(status|diff|log|show|branch|remote|rev-parse|ls-files|ls-remote|blame|fetch|add|commit|push|config|init|describe|tag|grep|cat-file|check-ignore|shortlog|reflog)$/;

function stripHeredocs(s) {
  return s.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=\s*(?:\n|$|\)))/g, '$3');
}

// Splits a command into segments, keeping quotes together and noting file redirects.
function splitShell(raw) {
  const s = stripHeredocs(raw).replace(/\\\n/g, ' ');
  const segs = [];
  let words = [], word = '', has = false, redirects = [], wantTarget = false, depth = 0;
  const endWord = () => {
    if (!has) return;
    if (wantTarget) { redirects.push(word); wantTarget = false; } else words.push(word);
    word = ''; has = false;
  };
  const endSeg = (op) => {
    endWord();
    if (words.length || redirects.length) segs.push({ words, redirects, op });
    else if (segs.length && op !== '\n') segs.at(-1).op = op;
    words = []; redirects = []; wantTarget = false;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i], two = s.slice(i, i + 2);
    if (c === '\\') { word += s[++i] ?? ''; has = true; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== c) { if (c === '"' && s[j] === '\\') j++; j++; }
      word += s.slice(i + 1, j); has = true; i = j; continue;
    }
    if (two === '$(') { depth++; word += two; has = true; i++; continue; }
    if (depth) { if (c === '(') depth++; if (c === ')') depth--; word += c; continue; }
    if (c === '#' && !has) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; continue; }
    if (two === '&&' || two === '||') { endSeg(two); i++; continue; }
    if (c === '>' || two === '&>') {
      if (/^\d$/.test(word)) { word = ''; has = false; }
      endWord();
      if (two === '&>') i++;
      if (s[i + 1] === '>') i++;
      if (s[i + 1] === '&') { i++; while (/[\d-]/.test(s[i + 1] ?? '')) i++; } else wantTarget = true;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n') { endSeg(c); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    if ((c === '(' || c === ')') && !has) continue;
    word += c; has = true;
  }
  endSeg('');
  return segs;
}

function unwrap(words) {
  let w = [...words];
  for (;;) {
    if (/^\w+=/.test(w[0] ?? '') || /^(do|then|else|\{|!|time|sudo|nohup|npx|bunx|exec)$/.test(w[0] ?? '')) w = w.slice(1);
    else if (w[0] === 'timeout') w = w.slice(2);
    else if (/^(uv|poetry|pipenv)$/.test(w[0]) && w[1] === 'run') w = w.slice(2);
    else if (/^(pnpm|yarn|npm)$/.test(w[0]) && /^(exec|dlx)$/.test(w[1])) w = w.slice(2);
    else if (/^python[\d.]*$/.test(w[0]) && w[1] === '-m') w = w.slice(2);
    else break;
  }
  if (w[0]?.includes('/')) w[0] = w[0].split('/').pop();
  return w;
}

function checkKind(w) {
  const [a, b] = w, rest = w.slice(1);
  if (rest.some((x) => /^(--help|-h|--version|--watch|--collect-only|--no-run|--list)$/.test(x))) return null;
  let script = null;
  if (/^(npm|pnpm|yarn|bun)$/.test(a)) {
    const args = rest.filter((x) => !x.startsWith('-'));
    script = args[0] === 'run' ? args[1] : args[0];
    if (script === 't') script = 'test';
  } else if (/^(make|just)$/.test(a)) script = b;
  if (script) {
    if (/^(test|check|verify)(:|$)/.test(script)) return /watch/.test(script) ? null : 'test';
    if (/^lint(:|$)/.test(script)) return 'lint';
    if (/^(typecheck|type-check|tsc)(:|$)/.test(script)) return 'typecheck';
    if (/^build(:|$)/.test(script)) return 'build';
    return null;
  }
  if (/^(pytest|py\.test|jest|mocha|rspec|phpunit|unittest)$/.test(a)) return 'test';
  if (a === 'vitest') return b === 'run' || rest.includes('--run') ? 'test' : null;
  if (a === 'node' && rest.includes('--test')) return 'test';
  if (/^(go|cargo|dotnet|playwright|mvn|gradle|gradlew|swift|deno)$/.test(a) && rest.includes('test')) return 'test';
  if (a === 'eslint' || a === 'golangci-lint' || (a === 'ruff' && b === 'check') || (a === 'biome' && /^(check|lint|ci)$/.test(b)) ||
    (a === 'go' && b === 'vet') || (a === 'cargo' && b === 'clippy') || (a === 'prettier' && rest.includes('--check'))) return 'lint';
  if (/^(tsc|mypy|pyright|vue-tsc)$/.test(a) || (a === 'cargo' && b === 'check')) return 'typecheck';
  if (/^(go|cargo|next|vite|astro|dotnet|swift)$/.test(a) && b === 'build') return 'build';
  return null;
}

// Returns [{certain, target}] for anything the segment changes or might change.
function changesIn(w, redirects) {
  const out = redirects.filter((t) => !t.startsWith('/dev/')).map((target) => ({ certain: true, target }));
  const [a, b] = w, files = w.slice(1).filter((x) => !x.startsWith('-'));
  if (!a) return out;
  const sure = (list) => list.forEach((target) => out.push({ certain: true, target }));
  const maybe = () => out.push({ certain: false, target: null });
  if (a === 'sed' || a === 'perl') { if (w.some((x) => /^-\w*i/.test(x))) sure(files.slice(-1)); else if (a === 'perl') maybe(); }
  else if (a === 'tee' || a === 'rm') sure(files);
  else if (a === 'mv' || a === 'cp') sure(files.slice(-1));
  else if (a === 'git') { const sub = files[0] === undefined ? '' : w.slice(1).find((x, i, l) => !x.startsWith('-') && l[i - 1] !== '-C'); if (sub && !GIT_READ.test(sub)) maybe(); }
  else if (checkKind(w)) { if (w.some((x) => /^(--fix|--write|-w|-u|--updateSnapshot)$/.test(x))) maybe(); }
  else if (w.some((x) => /^(--version|--help)$/.test(x))) { /* prints only */ }
  else if (!READ_ONLY.has(a) && !/^[})]/.test(a)) maybe();
  return out;
}

function fromOutput(text) {
  if (/\b[1-9]\d* (failed|failing|failures?|errors?)\b|^. fail [1-9]|test result: FAILED|^FAIL\b|^FAILED\b|error TS\d+/m.test(text)) return 'failed';
  if (/^. fail 0\b|\b[1-9]\d* (passed|passing)\b|test result: ok/m.test(text)) return 'passed';
  return 'unclear';
}

function checkStatus(segs, i, res, input) {
  if (!res) return ['unclear', 'the log has no result for it'];
  if (input.run_in_background || res.background) return ['unclear', 'it ran in the background'];
  const said = fromOutput(res.text);
  if (res.fromText && !res.isError) return said === 'unclear' ? ['unclear', 'the export does not show if it passed'] : [said, 'read from its output'];
  if (res.isError) {
    const others = segs.filter((s, k) => k !== i && !/^(cd|set|export|echo)$/.test(s.words[0]));
    if (!others.length || said === 'failed') return ['failed', 'the command returned an error'];
    return ['unclear', 'the command failed, but another step may be the cause'];
  }
  const opts = segs.slice(0, i).filter((s) => s.words[0] === 'set').map((s) => s.words.join(' ')).join(' ');
  const pipefail = /pipefail/.test(opts), exitOnError = /(^| )-\w*e/.test(opts);
  let hidden = false;
  for (let k = i; k < segs.length - 1; k++) {
    const op = segs[k].op;
    if (op === '||' || op === '&') hidden = true;
    if ((op === ';' || op === '\n') && !exitOnError) hidden = true;
    if (op === '|' && k === i && !pipefail) hidden = true;
  }
  if (segs[i].op === '&') hidden = true;
  if (!hidden) return ['passed', 'the command finished without an error'];
  if (said !== 'unclear') return [said, 'read from its output'];
  return ['unclear', 'the command hides whether it passed'];
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '');

// Text exports from /export are a picture of the screen, not the full log.
// Commands are often collapsed to "Ran 1 shell command", and exit codes are missing.
const TEXT_MARK = /^[⏺●❯]/m;
const HARMLESS = /^(Read|Grep|Glob|Search|WebSearch|WebFetch|Fetch|web-fetch|Skill|ToolSearch|Explore)$/;

function readText(raw) {
  const calls = new Map(), results = new Map();
  const lines = raw.split(/\r?\n/);
  const hide = (line, label) => calls.set(`x${line}`, { name: 'Hidden', input: { label }, line });
  for (let i = 0; i < lines.length; i++) {
    const summary = lines[i].match(/^ {2}(\S.*?) \(ctrl\+o to expand\)\s*$/);
    if (summary) { if (!/^(Read|Searched|Listed)\b[^,]*$/.test(summary[1])) hide(i, summary[1]); continue; }
    if (!/^[⏺●] [\w-]+\(/.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !/^\S/.test(lines[end])) end++;
    const block = lines.slice(i, end), at = block.findIndex((l) => /^\s*⎿/.test(l));
    if (at < 0) continue;
    const head = block.slice(0, at).join('\n').trim().match(/^. ([\w-]+)\(([\s\S]*)\)$/);
    if (!head) continue;
    const [, name, arg] = head;
    const text = block.slice(at).join('\n').replace(/^\s*⎿\s*/, '').replace(/^ +/gm, '');
    const isError = /^(Error|Exit code)/.test(text);
    if (HARMLESS.test(name)) continue;
    if (/^(Update|Edit|Write|Create|MultiEdit|NotebookEdit)$/.test(name)) calls.set(`x${i}`, { name: 'Edit', input: { file_path: arg }, line: i });
    else if (name === 'Bash' && !/[\n…]/.test(arg)) calls.set(`x${i}`, { name, input: { command: arg }, line: i });
    else hide(i, `${name}(${arg.replace(/\s+/g, ' ').slice(0, 80)})`);
    results.set(`x${i}`, { text, isError, background: /^Running in the background/i.test(text), denied: false, fromText: true });
  }
  return { calls, results };
}

export function analyze(raw) {
  let calls = new Map(), results = new Map();
  let badLines = 0, lastBad = -1, jsonLines = 0;
  raw.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let o;
    try { o = JSON.parse(line); } catch { badLines++; lastBad = i; return; }
    jsonLines++;
    const content = o?.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type === 'tool_use' && !calls.has(b.id)) calls.set(b.id, { name: b.name, input: b.input ?? {}, line: i, cwd: o.cwd });
      if (b?.type === 'tool_result') {
        const text = textOf(b.content);
        results.set(b.tool_use_id, {
          text, isError: b.is_error === true, background: !!o.toolUseResult?.backgroundTaskId,
          denied: !!o.toolDenialKind || (b.is_error === true && /^(Permission for this|The user doesn|The command was not started)/.test(text)),
        });
      }
    }
  });

  const format = !jsonLines && TEXT_MARK.test(raw) ? 'text' : 'log';
  if (format === 'text') { ({ calls, results } = readText(raw)); badLines = 0; lastBad = -1; }

  const checks = [], changes = [];
  let order = 0, hidden = 0;
  const addChange = (c, line, cwd, how) => {
    const t = c.target;
    if (t && (DOCS.test(t) || t.startsWith('/dev/') || (TEMP.test(t) && !TEMP.test(cwd ?? '')))) return;
    const outside = /^(~|\$HOME|\$\{HOME\}|\.\.)(\/|$)/.test(t ?? '') || (t?.startsWith('/') && cwd && !t.startsWith(cwd.replace(/\/$/, '') + '/'));
    changes.push({ order: order++, line: line + 1, certain: c.certain && !outside, target: t, how, note: outside ? 'outside the project folder' : c.certain ? '' : 'may have changed files' });
  };
  for (const [id, { name, input, line, cwd }] of calls) {
    const res = results.get(id);
    if (res?.denied) continue;
    if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) {
      if (!res?.isError) addChange({ certain: !!res, target: input.file_path ?? input.notebook_path }, line, cwd, name);
    } else if (name === 'Hidden') {
      hidden++;
      addChange({ certain: false, target: null }, line, cwd, input.label);
    } else if (/^(Agent|Task|Workflow)$/.test(name)) {
      addChange({ certain: false, target: null }, line, cwd, `${name}: its work is in a separate log`);
    } else if (name === 'Bash' && typeof input.command === 'string') {
      const segs = splitShell(input.command);
      segs.forEach((seg, i) => {
        const w = unwrap(seg.words), kind = checkKind(w), shown = seg.words.join(' ').slice(0, 160);
        for (const c of changesIn(w, kind ? [] : seg.redirects)) addChange(res?.isError ? { ...c, certain: false } : c, line, cwd, shown);
        if (kind) {
          const [status, why] = checkStatus(segs, i, res, input);
          checks.push({ order: order++, line: line + 1, kind, command: shown, status, why });
        }
      });
    }
  }

  const pass = checks.filter((c) => c.status === 'passed').at(-1);
  const base = { format, hidden, checks, changes, badLines, lastPass: pass ?? null, after: [] };
  const done = (verdict, headline, reason, next, command) => ({ ...base, verdict, headline, reason, next: { text: next, command } });
  const rerun = 'Run this again before you trust "done":';
  if (!raw.trim() || (!jsonLines && format === 'log')) return done('unknown', 'Not a Claude Code log', 'This does not look like a Claude Code log or text export.', 'Drop a .jsonl session log here.');
  if (hidden && !pass) return done('unknown', 'This file is missing the proof', `The text export hides ${hidden} step${hidden > 1 ? 's' : ''} the agent ran.`, 'Use the raw .jsonl log of the same session.');
  if (!pass) {
    const last = checks.at(-1), sureAny = changes.some((c) => c.certain);
    if (last?.status === 'failed') return done('yes', 'The last check failed', 'No check in this log clearly passed, and the last one failed.', 'Fix it, then run:', last.command);
    if (last) return done('unknown', 'No check clearly passed', `The last one is unclear: ${last.why}.`, 'Run it on its own, so the result is visible:', last.command);
    if (sureAny) return done('yes', 'Code changed, but no check was found', 'I found no tests, build, lint or typecheck in this log.', 'Run your tests or build before you trust "done".');
    if (changes.length) return done('unknown', 'No check was found', `${changes.length} step${changes.length > 1 ? 's' : ''} may have changed code, and I found no tests, build, lint or typecheck.`, 'If this session was meant to change code, run your tests or build.');
    if (format === 'text') return done('unknown', 'This file is missing the proof', 'I see no agent steps, but a text export can leave them out.', 'Use the raw .jsonl log of the same session.');
    return done('no', 'No code changes found', 'The agent only read files or talked in this log.', 'Nothing to check.');
  }
  const after = changes.filter((c) => c.order > pass.order);
  base.after = after;
  const lastUnclear = checks.filter((c) => c.status === 'unclear' && c.order > pass.order).at(-1);
  const sure = after.filter((c) => c.certain && c.order > (lastUnclear?.order ?? -1));
  if (sure.length) return done('yes', 'Not checked: code changed after the last pass', `${sure.length} change${sure.length > 1 ? 's' : ''} came after the last check that clearly passed.`, rerun, pass.command);
  if (after.some((c) => c.certain)) return done('unknown', 'Code changed, and the re-check is unclear', `A check ran after the change, but ${lastUnclear.why}.`, 'Run it on its own, so the result is visible:', lastUnclear.command);
  if (after.length) return done('unknown', `${after.length} step${after.length > 1 ? 's' : ''} to review after the last pass`, 'I found no confirmed code change, but these steps could have changed files.', 'Check the steps below, or just run this again:', pass.command);
  if (lastBad + 1 > pass.line) return done('unknown', 'Part of this log is unreadable', 'The unreadable part comes after the last passing check.', rerun, pass.command);
  if (format === 'text') return done('unknown', 'This file cannot prove it', 'I see no later change, but a text export can leave steps out.', 'Use the raw .jsonl log of the same session.');
  return done('no', 'No code changes found after the last pass', 'The last passing check came after every code change I found.', 'Now review what that check covers.');
}
