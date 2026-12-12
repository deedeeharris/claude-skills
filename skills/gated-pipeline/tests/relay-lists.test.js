'use strict';

// A list an agent relays back to a workflow (git's changed paths, porcelain status lines, findings, failing test ids,
// files after review) may come back as something that is not that list: a relay that cannot carry a long list replaces
// it with a placeholder string ("<OMITTED: see note>", "[263 entries ... truncated by relay]"), truncates it with a
// marker entry, or drops the field. A workflow never trusts such a value: build re-reads git's changed list for
// base..head_sha in verified pages (a deterministic gp-exec step), and every other stage ends BLOCKED, HEAD_MOVED or
// a relay inconsistency with a clear reason. None of them crashes with a TypeError.
//
// The build rows use a real temp git repo whose change adds 263 files (232 walk screenshots), so the readback block
// really runs git and node; every other agent reply is scripted (run-workflow.js validates it against its schema, and
// the malformed relays are declared nonConforming).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run } = require('./helpers/run-workflow.js');
const { scriptStep } = require('./helpers/script-stub.js');
const { gitEnv } = require('./helpers/git-env.js');

const SHOTS = 232;
const TOTAL = 263;

function bigChangeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-relay-lists-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = gitEnv({ GIT_AUTHOR_NAME: 'gp', GIT_AUTHOR_EMAIL: 'gp@example.invalid', GIT_COMMITTER_NAME: 'gp', GIT_COMMITTER_EMAIL: 'gp@example.invalid' });
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'app.js'), 'module.exports = 1\n');
  fs.writeFileSync(path.join(root, 'old.js'), 'gone\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.mkdirSync(path.join(root, 'walk'));
  fs.mkdirSync(path.join(root, 'src'));
  for (let i = 1; i <= SHOTS; i++) fs.writeFileSync(path.join(root, 'walk', `shot-${String(i).padStart(3, '0')}.png`), `png ${i}\n`);
  // 263 = 232 screenshots + 29 sources + app.js (M) + old.js (D)
  for (let i = 1; i <= TOTAL - SHOTS - 2; i++) fs.writeFileSync(path.join(root, 'src', `m${i}.js`), `module.exports = ${i}\n`);
  fs.writeFileSync(path.join(root, 'app.js'), 'module.exports = 2\n');
  fs.rmSync(path.join(root, 'old.js'));
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const head = git('rev-parse', 'HEAD');
  const changed = git('diff', '--name-status', '--no-renames', base, head).split('\n').map(l => { const [status, p] = l.split('\t'); return { status, path: p }; });
  assert.equal(changed.length, TOTAL);
  return { root, base, head, changed };
}

const digest = 'b'.repeat(64);
const buildArgs = repo => ({
  feature_id: 'feature', repo, work_branch: 'feature/test', run_dir: '/state/build',
  review_runner: '/skill/run-review.js', suite_cmd: 'npm test', security_schema: '/skill/security.schema.json', spec_path: '/state/spec.md',
});
const work = c => ({ blocked: false, summary: 'done', files_changed: ['app.js'], commit: c.head, base_commit: c.base });
const CLEAN = { verdict: 'PASS', verdict_reasons: ['no triggering findings'], findings: [], model_verdict: 'PASS', outcome: 'ok', unable_to_review: null,
  validation_outcome: 'skipped', run_dir: '/state/x/prd-1', result_sha256: digest, confirmed_findings: [], other_findings: [], codex_available: true };
const codeReview = c => ({ ...CLEAN, run_dir: '/state/build/review-1/implementation-1', head_sha: c.head, changed: c.changed });
const secPass = { verdict: 'PASS', blocking: [], codex_available: true };
const suitePass = c => ({ passed: true, counts: '3 passed', failures: [], completed: true, other_failures: [], log_path: '/state/build/suite-1.txt', log_sha256: digest,
  head_before: c.head, head_after: c.head, status_before: [], status_after: [] });
const isReadback = call => /^changed list /.test(call.options.label);
const pages = Math.ceil(TOTAL / 100);
// The readback agent: runs the gp-exec block verbatim in the temp repo and relays its whole stdout.
const readback = c => scriptStep(undefined, { cwd: c.root, env: gitEnv() });

async function buildWith(t, c, review, { after = [], readbacks = [] } = {}) {
  const replies = [work(c), review, ...readbacks, ...after];
  return run('build', buildArgs(c.root), replies, { nonConforming: ['codex review 1'] });
}

// ---- build: the relayed changed list ------------------------------------------------------------------------------

test('build: a relayed changed list that is a placeholder string -> git readback in pages, PASS with all 263 paths', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await buildWith(t, c, { ...codeReview(c), changed: '[263 entries ... truncated by relay]' },
    { readbacks: Array.from({ length: pages }, () => readback(c)), after: [secPass, suitePass(c)] });
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.deepEqual(result.deleted, ['old.js']);
  assert.equal(result.files.filter(f => f.startsWith('walk/')).length, SHOTS);
  assert.equal(result.review.changed.length, TOTAL);
  assert.equal(result.review.changed_source, 'git readback');
  const rb = calls.filter(isReadback);
  assert.equal(rb.length, pages);
  for (const call of rb) {
    assert.equal(call.options.effort, 'low');
    assert.ok(call.prompt.includes(`git -C '${c.root}' diff --name-status --no-renames -z ${c.base} ${c.head}`), 'git, not an agent, is the source');
  }
});

test('build: a relayed changed list truncated with a marker entry (a list of 263 cut short) -> git readback, PASS with all 263 paths', async (t) => {
  const c = bigChangeRepo(t);
  const cut = [...c.changed.slice(0, 50), '... 213 more entries omitted by relay'];
  const { result, calls } = await buildWith(t, c, { ...codeReview(c), changed: cut },
    { readbacks: Array.from({ length: pages }, () => readback(c)), after: [secPass, suitePass(c)] });
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, pages);
});

test('build: a relay that drops the changed field -> git readback, PASS with all 263 paths', async (t) => {
  const c = bigChangeRepo(t);
  const { changed, ...noChanged } = codeReview(c);
  const { result, calls } = await buildWith(t, c, noChanged,
    { readbacks: Array.from({ length: pages }, () => readback(c)), after: [secPass, suitePass(c)] });
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, pages);
});

test('build: a relay that hands back an empty changed list for a long change -> git readback, PASS with all 263 paths', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [work(c), { ...codeReview(c), changed: [] },
    ...Array.from({ length: pages }, () => readback(c)), secPass, suitePass(c)]);
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, pages);
});

test('build control: an empty changed list that git confirms -> BLOCKED, git shows no change', async (t) => {
  const c = bigChangeRepo(t);
  const same = { ...c, head: c.base };
  const { result, calls } = await run('build', buildArgs(c.root), [work(same), { ...codeReview(same), changed: [] }, readback(same)]);
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.reason, /git shows no change/);
  assert.equal(calls.filter(isReadback).length, 1);
});

// Known gap, kept visible: build cannot tell a relayed list cut short with no marker (every entry well-formed) from a
// complete one without a count from git; completion's E_SCOPE check covers it. A partial check against the agents' own
// file lists was tried and withdrawn: it could BLOCK a correct list (a reverted file, a failed extra readback).
test('build: a short but well-formed relayed list that misses a path the implementer reported -> git readback, PASS with all 263 paths', { todo: 'needs git\'s count from the relay (operator decision)' }, async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [{ ...work(c), files_changed: ['app.js', 'walk/shot-232.png'] }, { ...codeReview(c), changed: c.changed.slice(0, 100) },
    ...Array.from({ length: pages }, () => readback(c)), secPass, suitePass(c)]);
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.ok(result.files.includes('walk/shot-232.png'));
  assert.equal(calls.filter(isReadback).length, pages);
});

test('build: an implementer relay whose files_changed holds a non-string entry -> the string entries still reach the unsafe() check', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [{ ...work(c), files_changed: ['/etc/hosts', 42] }], { nonConforming: ['implement'] });
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.reason, /\/etc\/hosts/);
  assert.equal(calls.length, 1, 'no review runs');
});

test('build: an implementer relay whose files_changed is a placeholder string -> no TypeError; git decides at review', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [{ ...work(c), files_changed: '<263 paths omitted>' }, codeReview(c), secPass, suitePass(c)],
    { nonConforming: ['implement'] });
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, 0);
});

test('build control: a relayed changed list of all 263 entries is used as is, with no readback', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [work(c), codeReview(c), secPass, suitePass(c)]);
  assert.equal(result.status, 'PASS');
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, 0);
  assert.equal(result.review.changed_source, undefined);
});

test('build negative control: a readback page that lost entries -> BLOCKED E_CHANGED_LIST, nothing after it runs', async (t) => {
  const c = bigChangeRepo(t);
  // The page-2 relay drops its last 40 lines, as a relay that cannot carry a long stdout would.
  const lossy = scriptStep(r => ({ stdout: r.stdout.split('\n').slice(0, -41).join('\n') + '\n', exit_code: r.exit_code }), { cwd: c.root, env: gitEnv() });
  const { result, calls } = await buildWith(t, c, { ...codeReview(c), changed: '<OMITTED: see note>' }, { readbacks: [readback(c), lossy] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'review');
  assert.equal(result.code, 'E_CHANGED_LIST');
  assert.match(result.reason, /page 2/);
  assert.equal(calls.length, 4, 'no security, suite or fix step runs on an unknown change');
});

test('build negative control: a readback page with a rewritten entry (count and numbering kept) -> BLOCKED E_CHANGED_LIST', async (t) => {
  const c = bigChangeRepo(t);
  const rewrite = scriptStep(r => ({ stdout: r.stdout.replace('"path":"src/m15.js"', '"path":"secrets/prod.env"'), exit_code: r.exit_code }), { cwd: c.root, env: gitEnv() });
  const { result, calls } = await buildWith(t, c, { ...codeReview(c), changed: '<OMITTED: see note>' }, { readbacks: [rewrite] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'E_CHANGED_LIST');
  assert.match(result.reason, /page 1/);
  assert.equal(calls.length, 3);
});

test('build negative control: a readback page with a changed status letter -> BLOCKED E_CHANGED_LIST', async (t) => {
  const c = bigChangeRepo(t);
  const flip = scriptStep(r => ({ stdout: r.stdout.replace('"status":"D","path":"old.js"', '"status":"M","path":"old.js"'), exit_code: r.exit_code }), { cwd: c.root, env: gitEnv() });
  const { result } = await buildWith(t, c, { ...codeReview(c), changed: '<OMITTED: see note>' }, { readbacks: [flip] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'E_CHANGED_LIST');
});

test('build: a checked fallback record whose changed list held a marker (write-json prints it as the unreadable sentinel) -> git readback, PASS', async (t) => {
  const c = bigChangeRepo(t);
  const cut = [...c.changed.slice(0, 50), { status: 'X', path: '../GP_UNREADABLE_PATH' }];
  const { result, calls } = await run('build', buildArgs(c.root), [work(c), { ...codeReview(c), changed: cut },
    ...Array.from({ length: pages }, () => readback(c)), secPass, suitePass(c)]);
  assert.equal(result.status, 'PASS', JSON.stringify(result).slice(0, 1500));
  assert.equal(result.files.length + result.deleted.length, TOTAL);
  assert.equal(calls.filter(isReadback).length, pages);
});

test('build negative control: a readback that relays a placeholder instead of stdout -> BLOCKED E_CHANGED_LIST', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await buildWith(t, c, { ...codeReview(c), changed: '<OMITTED: see note>' },
    { readbacks: [{ stdout: '[263 entries ... truncated by relay]', exit_code: 0 }] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'E_CHANGED_LIST');
});

test('build negative control: a failed readback step -> BLOCKED E_CHANGED_LIST', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await buildWith(t, c, { ...codeReview(c), changed: '<OMITTED: see note>' },
    { readbacks: [{ stdout: 'fatal: bad revision', exit_code: 128 }] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'E_CHANGED_LIST');
});

// ---- build: the other relayed lists --------------------------------------------------------------------------------

test('build: a security relay whose blocking is a placeholder string -> BLOCKED at security, no TypeError', async (t) => {
  const c = bigChangeRepo(t);
  const { result, calls } = await run('build', buildArgs(c.root), [work(c), codeReview(c), { ...secPass, blocking: '<OMITTED: see note>' }],
    { nonConforming: ['codex security 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'security');
  assert.equal(calls.length, 3);
});

test('build: a suite relay whose failures is a placeholder string -> BLOCKED at suite, no TypeError', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await run('build', buildArgs(c.root), [work(c), codeReview(c), secPass, { ...suitePass(c), failures: '[40 ids truncated by relay]' }],
    { nonConforming: ['suite 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'suite');
  assert.match(result.reason, /failures/);
});

test('build: a suite relay whose status_before is a placeholder string is never clean -> BLOCKED at suite', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await run('build', buildArgs(c.root), [work(c), codeReview(c), secPass, { ...suitePass(c), status_before: '<OMITTED>' }],
    { nonConforming: ['suite 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'suite');
  assert.match(result.reason, /status_before/);
});

test('build: a codex relay with a non-ok outcome and verdict_reasons as a placeholder string -> BLOCKED, no TypeError', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await run('build', buildArgs(c.root), [work(c), { ...codeReview(c), verdict: 'ERROR', outcome: 'timeout', verdict_reasons: '<OMITTED: see note>' }],
    { nonConforming: ['codex review 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'review');
  assert.match(result.review.reason, /codex-review outcome timeout/);
});

test('build: a review relay with a non-object finding -> BLOCKED (relay inconsistency), no TypeError', async (t) => {
  const c = bigChangeRepo(t);
  const { result } = await run('build', buildArgs(c.root), [work(c), { ...codeReview(c), findings: [null] }], { nonConforming: ['codex review 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'review');
  assert.match(result.review.reason, /relay inconsistency/);
});

// ---- design, verify, land ------------------------------------------------------------------------------------------

const sha = 'a'.repeat(40);
const base = 'c'.repeat(40);
const designArgs = {
  feature_id: 'feature', repo: '/repo', task: 'Build a feature', run_dir: '/state/design',
  review_runner: '/skill/run-review.js', execution_schema: '/skill/execution-plan.schema.json',
};
const docReview = CLEAN;
const prdDraft = { blocked: false, path: '/state/design/prd.md', summary: 'ok' };
const specDraft = { blocked: false, path: '/state/design/spec.md', summary: 'ok' };

test('design: a review relay with a non-object finding -> BLOCKED (relay inconsistency), no TypeError', async () => {
  const { result } = await run('design', designArgs, [prdDraft, { ...docReview, findings: ['[12 findings truncated by relay]'] }], { nonConforming: ['codex prd review 1'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.prd.stage, 'prd review');
  assert.match(result.prd.review.reason, /relay inconsistency/);
});

test('design control: a review relay with real findings is gated as before', async () => {
  const f = { id: 'F1', severity: 'NIT', confidence: 0.9, iso_property: null, validation_status: 'not_required', claim: 'c', evidence: 'e', location: { file: 'a', line: 1, section: null } };
  const { result } = await run('design', designArgs, [prdDraft, { ...docReview, findings: [f], verdict_reasons: ['no triggering findings'] }, specDraft, docReview,
    { blocked: false, spec_sha256: 'd'.repeat(64), manifest_sha256: digest }]);
  assert.equal(result.status, 'PASS');
});

const proof = '/state/verify/completion-proof.json';
const verifyArgs = {
  feature_id: 'feature', repo: '/repo', work_branch: 'feature/test', run_dir: '/state/verify',
  review_runner: '/skill/run-review.js', spec_path: '/state/spec.md', compliance_schema: '/skill/compliance.schema.json',
  base_commit: base, reviewed_sha: sha, completion_runner: '/skill/scripts/check-completion.js',
  manifest_path: '/state/execution-plan.json', manifest_sha256: digest, build_result_path: '/state/build/result.json',
};
const pinned = { head_before: sha, head_after: sha, status_before: [], status_after: [] };
const preflight = { passed: true, manifest_sha256: digest, spec_sha256: 'd'.repeat(64), reviewed_sha: sha };
const finalReview = { ...CLEAN, run_dir: '/state/verify/final-review/implementation-1', head_sha: sha };
const compliance = { verdict: 'PASS', blocking: [], requirements: [], ...pinned, codex_available: true };
const proofs = { blocked: false, ledger_path: '/state/verify/acceptance-ledger.json', ...pinned };
const gate = { passed: true, reviewed_sha: sha, manifest_sha256: digest, proof_path: proof, state_paths: [] };

test('verify: a compliance relay whose blocking is a placeholder string -> BLOCKED at compliance, no TypeError', async () => {
  const { result, calls } = await run('verify', verifyArgs, [preflight, proofs, finalReview, { ...compliance, blocking: '<OMITTED: see note>' }],
    { nonConforming: ['codex spec compliance'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'compliance');
  assert.match(result.reason, /blocking/);
  assert.equal(calls.length, 4);
});

test('verify: a compliance relay with a placeholder blocking and moved heads -> BLOCKED (a human stop) whose reason carries the drift', async () => {
  const { result, calls } = await run('verify', verifyArgs, [preflight, proofs, finalReview, { ...compliance, blocking: '<OMITTED>', head_after: 'f'.repeat(40) }],
    { nonConforming: ['codex spec compliance'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'compliance');
  assert.match(result.reason, /relay inconsistency/);
  assert.match(result.reason, /HEAD was/);
  assert.equal(calls.length, 4, 'nothing runs after it');
});

test('verify: a garbled compliance relay (placeholder blocking, heads dropped) -> BLOCKED relay inconsistency, not HEAD_MOVED', async () => {
  const { head_before, head_after, ...noHeads } = compliance;
  const { result } = await run('verify', verifyArgs, [preflight, proofs, finalReview, { ...noHeads, blocking: '<OMITTED>' }],
    { nonConforming: ['codex spec compliance'] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.stage, 'compliance');
  assert.match(result.reason, /relay inconsistency/);
});

test('verify: a relay whose status_after is a placeholder string is never clean -> HEAD_MOVED, no TypeError', async () => {
  const { result } = await run('verify', verifyArgs, [preflight, { ...proofs, status_after: '[300 lines truncated by relay]' }],
    { nonConforming: ['acceptance proofs'] });
  assert.equal(result.status, 'HEAD_MOVED');
  assert.equal(result.stage, 'acceptance proofs');
  assert.match(result.reason, /status_after/);
});

test('verify: a relay that drops status_after is never clean -> HEAD_MOVED', async () => {
  const { status_after, ...noStatus } = proofs;
  const { result } = await run('verify', verifyArgs, [preflight, noStatus, finalReview, compliance, gate], { nonConforming: ['acceptance proofs'] });
  assert.equal(result.status, 'HEAD_MOVED');
  assert.equal(result.stage, 'acceptance proofs');
  assert.match(result.reason, /status_after/);
});

test('verify control: clean relayed lists still PASS', async () => {
  const { result } = await run('verify', verifyArgs, [preflight, proofs, finalReview, compliance, gate]);
  assert.equal(result.status, 'PASS');
});

const landArgs = {
  feature_id: 'feature', repo: '/repo', work_branch: 'feature/test', trunk_branch: 'main',
  title: 'Feature', body_path: '/state/body.md', reviewed_sha: sha,
  completion_runner: '/skill/scripts/check-completion.js', manifest_path: '/state/execution-plan.json',
  manifest_sha256: digest, spec_path: '/state/spec.md', build_result_path: '/state/build/result.json',
  verify_result_path: '/state/verify/verify-result.json', proof_path: proof,
};
const moved = 'e'.repeat(40);

test('land: a PR relay whose files_after_review is a placeholder string -> HEAD_MOVED (not reported), no TypeError', async () => {
  const pr = { blocked: false, url: 'https://github.com/o/r/pull/1', number: 1, head_sha: moved, reviewed_is_ancestor: true, files_after_review: '<OMITTED: see note>' };
  const { result } = await run('land', landArgs, [gate, pr], { nonConforming: ['open PR'] });
  assert.equal(result.status, 'HEAD_MOVED');
  assert.deepEqual(result.unreviewed, ['(files after review not reported)']);
});

test('land: a PR relay whose files_after_review holds a non-string entry -> HEAD_MOVED (not reported), no TypeError', async () => {
  const pr = { blocked: false, url: 'https://github.com/o/r/pull/1', number: 1, head_sha: moved, reviewed_is_ancestor: true, files_after_review: [null] };
  const { result } = await run('land', landArgs, [gate, pr], { nonConforming: ['open PR'] });
  assert.equal(result.status, 'HEAD_MOVED');
  assert.deepEqual(result.unreviewed, ['(files after review not reported)']);
});

test('land control: a real files_after_review list is still read (app.js is unreviewed)', async () => {
  const pr = { blocked: false, url: 'https://github.com/o/r/pull/1', number: 1, head_sha: moved, reviewed_is_ancestor: true, files_after_review: ['app.js'] };
  const { result } = await run('land', landArgs, [gate, pr]);
  assert.equal(result.status, 'HEAD_MOVED');
  assert.deepEqual(result.unreviewed, ['app.js']);
});
