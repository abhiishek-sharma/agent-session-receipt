import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from './parser.js';

let n = 0;
const call = (name, input, content = '', isError = false, extra = {}) => {
  const id = `t${++n}`;
  return [
    { type: 'assistant', cwd: '/app', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', cwd: '/app', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] }, ...extra },
  ].map((x) => JSON.stringify(x)).join('\n');
};
const sh = (command, out, err, extra) => call('Bash', { command }, out, err, extra);
const edit = (f = '/app/src/a.js', err = false) => call('Edit', { file_path: f, old_string: 'a', new_string: 'b' }, 'ok', err);
const verdict = (...lines) => analyze(lines.join('\n')).verdict;

test('edit then passing test: no', () => assert.equal(verdict(edit(), sh('npm test')), 'no'));
test('edit after passing test: yes', () => assert.equal(verdict(sh('npm test'), edit()), 'yes'));
test('failed test does not count as passing', () => {
  const r = analyze([sh('npm test'), edit(), sh('npm test', 'Exit code 1', true)].join('\n'));
  assert.equal(r.verdict, 'yes');
  assert.equal(r.checks.at(-1).status, 'failed');
});
test('code changed and no check ran: a clear warning', () => assert.equal(verdict(edit()), 'yes'));
test('empty log: cannot tell', () => assert.equal(verdict(''), 'unknown'));
test('failed edit is ignored', () => assert.equal(verdict(sh('npm test'), edit('/app/a.js', true)), 'no'));
test('docs edit is not a code change', () => assert.equal(verdict(sh('npm test'), edit('/app/README.md')), 'no'));
test('shell edits count: sed -i, redirect, heredoc', () => {
  for (const c of ["sed -i '' s/a/b/ src/a.js", 'echo x > src/a.js', "cat > src/a.js <<'EOF'\nnpm test\nEOF", 'rm src/a.js'])
    assert.equal(verdict(sh('npm test'), sh(c)), 'yes', c);
});
test('reading is not changing', () => {
  for (const c of ['cat src/a.js', 'git status && git diff', 'ls 2>&1 | head -5', "grep '>' src/a.js", 'ls >/dev/null'])
    assert.equal(verdict(sh('npm test'), sh(c)), 'no', c);
});
test('a script that might write files: cannot tell', () => assert.equal(verdict(sh('npm test'), sh('python3 migrate.py')), 'unknown'));
test('order inside one command matters', () => {
  assert.equal(verdict(sh('echo x > a.js && npm test')), 'no');
  assert.equal(verdict(sh('npm test && echo x > a.js')), 'yes');
});
test('hidden exit code is not a pass', () => {
  for (const c of ['npm test | tail -5', 'npm test || true', 'npm test; echo done'])
    assert.equal(analyze(sh(c, 'some output')).checks[0].status, 'unclear', c);
});
test('hidden exit code, but the output shows the result', () => {
  assert.equal(analyze(sh('npm test | tail -5', '# pass 9\n# fail 0')).checks[0].status, 'passed');
  assert.equal(analyze(sh('npm test | tail -5', '# pass 8\n# fail 1')).checks[0].status, 'failed');
  assert.equal(analyze(sh('pytest | tail -1', '1 failed, 3 passed in 0.1s')).checks[0].status, 'failed');
});
test('pipefail keeps the exit code', () => assert.equal(analyze(sh('set -o pipefail; npm test | tail -5')).checks[0].status, 'passed'));
test('unclear check after an edit: cannot tell', () => assert.equal(verdict(sh('npm test'), edit(), sh('npm test | tail')), 'unknown'));
test('background check is unclear', () => assert.equal(analyze(call('Bash', { command: 'npm test', run_in_background: true })).checks[0].status, 'unclear'));
test('mentioning or installing a test tool is not a check', () => {
  for (const c of ['echo "npm test"', 'pip install pytest', 'grep jest package.json', 'pytest --version'])
    assert.equal(analyze(sh(c)).checks.length, 0, c);
});
test('denied command did not run', () => assert.equal(analyze(sh('npm test', 'Permission for this command was denied', true, { toolDenialKind: 'x' })).checks.length, 0));
test('subagent work is not visible: cannot tell', () => assert.equal(verdict(sh('npm test'), call('Agent', { prompt: 'x' })), 'unknown'));
test('broken lines are counted; affect confidence in a no', () => {
  const r = analyze(['{broken', edit(), sh('npm test')].join('\n'));
  assert.equal(r.badLines, 1);
  assert.equal(r.verdict, 'no');
  assert.equal(verdict(edit(), sh('npm test'), '{broken'), 'unknown');
});
test('repeated entries are counted once', () => { const e = edit(); assert.equal(analyze(e + '\n' + e).changes.length, 1); });

// Text exports (/export). They often collapse commands, so they can prove "yes" but never "no".
const PASS = '⏺ Bash(npm test)\n  ⎿  # pass 8\n     # fail 0\n';
const UPDATE = '⏺ Update(src/a.js)\n  ⎿  Updated src/a.js with 1 addition\n';
test('txt: collapsed commands are never a pass or a no', () => {
  const r = analyze('❯ fix the bug\n\n⏺ On it.\n\n  Ran 2 shell commands (ctrl+o to expand)\n\n⏺ Done. All tests pass.\n');
  assert.equal(r.format, 'text');
  assert.equal(r.verdict, 'unknown');
  assert.equal(r.hidden, 1);
  assert.equal(r.checks.length, 0);
});
test('txt: visible pass, then visible edit: yes', () => assert.equal(verdict(PASS, UPDATE), 'yes'));
test('txt: visible edit, then pass: still cannot say no', () => assert.equal(verdict(UPDATE, PASS), 'unknown'));
test('txt: silence is not a pass', () => assert.equal(analyze('⏺ Bash(npm test)\n  ⎿  (No output)\n').checks[0].status, 'unclear'));
test('txt: failed check is read as failed', () => assert.equal(analyze('⏺ Bash(npm test)\n  ⎿  Error: Exit code 1\n     # fail 1\n').checks[0].status, 'failed'));
test('txt: cut-off command is hidden, not guessed', () => {
  const r = analyze('⏺ Bash(npm test && echo x > src/a…)\n  ⎿  # pass 8\n');
  assert.equal(r.checks.length, 0);
  assert.equal(r.hidden, 1);
});
test('txt: failed edit is ignored', () => assert.equal(analyze('⏺ Update(src/a.js)\n  ⎿  Error editing file\n').changes.length, 0));
test('txt: prompts and prose are not commands', () => assert.equal(analyze('❯ run this\n  Bash(npm test)\n\n⏺ I ran npm test and it passed.\n').checks.length, 0));
test('txt: Windows line endings', () => assert.equal(verdict((PASS + UPDATE).replace(/\n/g, '\r\n')), 'yes'));
test('a random text file is rejected clearly', () => {
  const r = analyze('shopping list\nmilk\n');
  assert.equal(r.verdict, 'unknown');
  assert.match(r.reason, /does not look like/);
});

test('files outside the project are not a sure code change', () => {
  for (const c of ['cp a.js ~/Desktop/a.js', 'cp a.js $HOME/a.js', 'echo x > ../other/a.js'])
    assert.equal(verdict(sh('npm test'), sh(c)), 'unknown', c);
  assert.equal(verdict(sh('npm test'), sh('ls | tee /dev/null')), 'no');
  assert.equal(verdict(sh('npm test'), sh('cp ~/a.js src/a.js')), 'yes');
});

test('temp files are not project code', () => {
  assert.equal(verdict(sh('npm test'), sh('echo x > /tmp/a.js')), 'no');
  assert.equal(analyze(sh('npm test') + '\n' + sh('echo x > /tmp/a.js').replaceAll('/app', '/tmp/app')).verdict, 'unknown');
});
test('every result has a specific headline and a next step', () => {
  const head = (...l) => { const r = analyze(l.join('\n')); assert.ok(r.next.text); return [r.headline, r.next.command]; };
  assert.deepEqual(head(sh('npm test'), edit()), ['Not checked: code changed after the last pass', 'npm test']);
  assert.deepEqual(head(edit(), sh('npm test')), ['No code changes found after the last pass', undefined]);
  assert.deepEqual(head(sh('npm test'), sh('python3 a.py'), sh('python3 b.py')), ['2 steps to review after the last pass', 'npm test']);
  assert.deepEqual(head(edit(), sh('npm test | tail')), ['No check clearly passed', 'npm test']);
  assert.deepEqual(head(edit(), sh('npm test', 'Exit code 1', true)), ['The last check failed', 'npm test']);
  assert.deepEqual(head(sh('npm test'), edit(), sh('npm run lint | tail')), ['Code changed, and the re-check is unclear', 'npm run lint']);
  assert.deepEqual(head(edit()), ['Code changed, but no check was found', undefined]);
  assert.deepEqual(head(sh('python3 a.py')), ['No check was found', undefined]);
  assert.deepEqual(head(sh('ls')), ['No code changes found', undefined]);
  assert.deepEqual(head('⏺ Hi\n\n  Ran 1 shell command (ctrl+o to expand)\n'), ['This file is missing the proof', undefined]);
});
