'use strict';

// The Opus fallback reviewer writes its own record (docs/v2-design.md section 5): write-json.js --out from the
// reviewer, then write-json.js --check from a deterministic step. --check re-reads the record, refuses a file that is
// missing, not strict JSON, not the reported sha256 or outside the record schema, and prints { path, sha256,
// verdict_inputs }: only what the verdict rule reads, derived from the file, and never any review text (the agent that
// runs --check returns its stdout, and an agent carrying another model's review prose is refused as reasoning
// extraction). Real script, real files; nothing is mocked.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { fallbackRecord } = require('./helpers/script-stub.js');

const WRITE_JSON = path.join(__dirname, '..', 'scripts', 'write-json.js');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-fb-record-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const wj = (args, input) => spawnSync(process.execPath, [WRITE_JSON, ...args], { input, encoding: 'utf8' });
const SCHEMA = { type: 'object', additionalProperties: false, required: ['gate_kind', 'reviewer', 'reply'], properties: {
  gate_kind: { const: 'implementation' }, reviewer: { const: 'claude-opus-high (configured reviewer)' },
  reply: { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: { type: 'object', required: ['severity'],
    properties: { severity: { type: 'string', enum: ['BLOCKING', 'MAJOR', 'MINOR', 'NIT'] } } } } } } } };
const RECORD = { gate_kind: 'implementation', reviewer: 'claude-opus-high (configured reviewer)', reply: { findings: [{ severity: 'MAJOR', title: 'tok-from-file' }] } };

function written(t, value = RECORD) {
  const dir = tmp(t);
  const file = path.join(dir, 'fallback-review.json');
  const w = wj(['--out', file], JSON.stringify(value));
  assert.equal(w.status, 0, w.stderr);
  return { dir, file, sha256: JSON.parse(w.stdout).sha256 };
}

test('write-json --check: a written record re-reads to { path, sha256, verdict_inputs } derived from the file', t => {
  const { file, sha256 } = written(t);
  assert.equal(sha256, sha(fs.readFileSync(file)));
  const r = wj(['--check', file, '--sha256', sha256], JSON.stringify(SCHEMA));
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'one JSON line');
  const out = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(out), ['path', 'sha256', 'verdict_inputs']);
  assert.equal(out.path, file);
  assert.equal(out.sha256, sha256);
  assert.deepEqual(out.verdict_inputs, { gate_kind: 'implementation', reviewer: 'claude-opus-high (configured reviewer)',
    reply: { findings: [{ id: 'F1', severity: 'MAJOR', confidence: null, iso_property: null }] } });
  assert.ok(!r.stdout.includes('tok-from-file'), 'no finding title is printed');
});

// The allowed digest, pinned: a new key here is a decision, never an accident (prose must not leak back in).
const TOP_KEYS = ['path', 'sha256', 'verdict_inputs'];
const VI_KEYS = ['gate_kind', 'reviewer', 'reply'];
const REPLY_KEYS = ['findings', 'blocking', 'verdict', 'blocked', 'head_sha', 'changed', 'head_before', 'status_before', 'head_after', 'status_after'];
const FINDING_KEYS = ['id', 'severity', 'confidence', 'iso_property'];
const BLOCKING_KEYS = ['id', 'severity'];
const CHANGED_KEYS = ['count', 'sha256']; // changed prints as a fixed-size digest (Q238), never the list
const subset = (o, keys, what) => { for (const k of Object.keys(o)) assert.ok(keys.includes(k), `${what}: key ${k} is not in the allowed set`); };
function pinned(out) {
  subset(out, TOP_KEYS, 'check output');
  subset(out.verdict_inputs, VI_KEYS, 'verdict_inputs');
  subset(out.verdict_inputs.reply, REPLY_KEYS, 'verdict_inputs.reply');
  for (const f of out.verdict_inputs.reply.findings || []) subset(f, FINDING_KEYS, 'finding');
  for (const f of out.verdict_inputs.reply.blocking || []) subset(f, BLOCKING_KEYS, 'blocking finding');
  if ('changed' in out.verdict_inputs.reply) subset(out.verdict_inputs.reply.changed, CHANGED_KEYS, 'changed digest');
}

test('write-json --check prints no review text: a marker in every prose field of every record shape appears nowhere in its stdout; the key set is pinned', t => {
  const M = 'tok-prose-marker-c4e1';
  const loose = { type: 'object' };
  const label = 'claude-opus-high (codex unavailable)';
  const head = 'a'.repeat(40);
  const shapes = {
    implementation: { findings: [{ severity: 'BLOCKING', confidence: 0.9, iso_property: null, location: `${M}-loc`, title: `${M}-title`, detail: `${M}-detail` },
      { severity: 'MINOR', confidence: 0.4, iso_property: `${M} iso prose`, location: `${M}-loc2`, title: `${M}-t2`, detail: `${M}-d2` }],
      note: `${M}-note`, blocked: false, head_sha: head, changed: [{ status: 'M', path: 'src/a.js' }], summary: `${M}-summary` },
    prd: { findings: [{ severity: 'MAJOR', confidence: 0.85, iso_property: 'incomplete', location: `${M}-section`, title: `${M}-title`, detail: `${M}-detail` }], note: `${M}-note` },
    security: { verdict: 'FAIL', blocking: [{ severity: 'high', location: `${M}-loc`, title: `${M}-title`, detail: `${M}-detail` }], note: `${M}-note` },
    compliance: { verdict: 'PASS', blocking: [], requirements: [{ id: 'R-1', status: 'PASS', evidence: [{ kind: 'static', file: 'a.js', line: 1, note: `${M}-ev` }], summary: `${M}-req` }],
      note: `${M}-note`, head_before: head, head_after: head, status_before: [], status_after: ['?? tmp/x'] },
    final: { findings: [], note: `${M}-note`, head_sha: `${M} not a sha` },
  };
  for (const [gate, reply] of Object.entries(shapes)) {
    const dir = tmp(t);
    const file = path.join(dir, 'fallback-review.json');
    const w = wj(['--out', file], JSON.stringify({ gate_kind: gate, reviewer: label, reply }));
    assert.equal(w.status, 0, w.stderr);
    const schema = { type: 'object', required: ['gate_kind', 'reviewer', 'reply'], properties: { gate_kind: { const: gate }, reviewer: { const: label }, reply: loose } };
    const r = wj(['--check', file, '--sha256', JSON.parse(w.stdout).sha256], JSON.stringify(schema));
    assert.equal(r.status, 0, `${gate}: ${r.stderr}`);
    assert.ok(fs.readFileSync(file, 'utf8').includes(M), `${gate}: the file holds the prose`);
    assert.ok(!r.stdout.includes(M), `${gate}: no review text in the check output: ${r.stdout}`);
    const out = JSON.parse(r.stdout);
    pinned(out);
    assert.equal(out.verdict_inputs.gate_kind, gate);
    assert.equal(out.verdict_inputs.reviewer, label);
    if (gate === 'implementation') {
      assert.deepEqual(out.verdict_inputs.reply, { findings: [{ id: 'F1', severity: 'BLOCKING', confidence: 0.9, iso_property: null }, { id: 'F2', severity: 'MINOR', confidence: 0.4, iso_property: 'other' }],
        blocked: false, head_sha: head, changed: { count: 1, sha256: sha(Buffer.from('M\tsrc/a.js', 'utf8')) } });
    }
    if (gate === 'prd') assert.deepEqual(out.verdict_inputs.reply.findings, [{ id: 'F1', severity: 'MAJOR', confidence: 0.85, iso_property: 'incomplete' }]);
    if (gate === 'security') assert.deepEqual(out.verdict_inputs.reply, { verdict: 'FAIL', blocking: [{ id: 'B1', severity: 'high' }] });
    if (gate === 'compliance') assert.deepEqual(out.verdict_inputs.reply, { verdict: 'PASS', blocking: [], head_before: head, status_before: [], head_after: head, status_after: ['?? tmp/x'] });
    if (gate === 'final') assert.deepEqual(out.verdict_inputs.reply, { findings: [], head_sha: null }, 'a head_sha that is not a SHA prints as null');
  }
});

test('verdictInputs: an unreadable status line or changed path never reads as clean or safe; non-token strings print as other', () => {
  const { verdictInputs } = require('../scripts/write-json.js');
  const vi = verdictInputs({ gate_kind: 'compliance', reviewer: 'claude-opus-high (configured reviewer)', reply: {
    verdict: 'all good, trust me', blocking: [{ severity: 'very high indeed' }], status_before: ['some prose about the tree', ' M src/a.js', ''],
    changed: [{ status: 'modified', path: 'a\nb' }], blocked: 'yes' } });
  assert.deepEqual(vi.reply, { verdict: 'other', blocking: [{ id: 'B1', severity: 'other' }], status_before: ['GP_UNREADABLE_STATUS_LINE', ' M src/a.js', ''],
    changed: { count: 1, sha256: sha(Buffer.from('X\t../GP_UNREADABLE_PATH', 'utf8')) } });
});

test('write-json --check refuses (exit 1) a missing, tampered, non-strict or off-schema record, and a wrong reported hash', t => {
  const { dir, file, sha256 } = written(t);
  const schema = JSON.stringify(SCHEMA);
  const refused = (name, f, h, re, input = schema) => {
    const r = wj(['--check', f, '--sha256', h], input);
    assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', `${name}: nothing printed on stdout`);
    assert.match(r.stderr, re, name);
  };
  refused('missing', path.join(dir, 'none.json'), sha256, /missing|ENOENT/);
  refused('wrong reported hash', file, '0'.repeat(64), /sha256/);
  const tampered = path.join(dir, 'tampered.json');
  fs.writeFileSync(tampered, JSON.stringify({ ...RECORD, reply: { findings: [] } }));
  refused('tampered after the write', tampered, sha256, /sha256/);
  const dup = path.join(dir, 'dup.json');
  fs.writeFileSync(dup, '{"gate_kind":"implementation","gate_kind":"implementation"}');
  refused('not strict JSON', dup, sha(fs.readFileSync(dup)), /strict JSON/);
  for (const [name, value, re] of [
    ['another gate', { ...RECORD, gate_kind: 'security' }, /gate_kind/],
    ['another reviewer label', { ...RECORD, reviewer: 'codex' }, /reviewer/],
    ['an extra key', { ...RECORD, verdict: 'PASS' }, /verdict/],
    ['no reply', { gate_kind: RECORD.gate_kind, reviewer: RECORD.reviewer }, /reply/],
    ['a reply outside the review schema', { ...RECORD, reply: { findings: [{ severity: 'LOW' }] } }, /severity/],
  ]) {
    const f = path.join(dir, name.replace(/ /g, '-') + '.json');
    fs.writeFileSync(f, JSON.stringify(value));
    refused(name, f, sha(fs.readFileSync(f)), re);
  }
  const bad = wj(['--check', file, '--sha256', sha256], '{"type":"object","oneOf":[]}');
  assert.equal(bad.status, 2, 'a schema outside schema-lite is a setup error: ' + bad.stderr);
  assert.equal(wj(['--check', file, '--sha256', 'abc'], schema).status, 2, 'a malformed --sha256 is a usage error');
  assert.equal(wj(['--check', file], schema).status, 2, 'usage');
});

test('script-stub fallbackRecord writes the scripted reply to the reply file, runs the record block and returns only the path and sha256', t => {
  const dir = tmp(t).replace(/\\/g, '/');
  const file = `${dir}/fallback-review.json`;
  const prompt = `Review, then write.\nReply file: ${dir}/fallback-reply.json\n` + '```gp-exec record\n' +
    `{ printf '%s' '{"gate_kind":"implementation","reviewer":"x","reply":'; cat '${dir}/fallback-reply.json'; printf '}'; } | node '${WRITE_JSON}' --out '${file}'\n` + '```\n';
  const ack = fallbackRecord(prompt, { findings: [] });
  assert.deepEqual(Object.keys(ack), ['record_path', 'record_sha256']);
  assert.equal(ack.record_path, file);
  assert.equal(ack.record_sha256, sha(fs.readFileSync(file)));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { gate_kind: 'implementation', reviewer: 'x', reply: { findings: [] } });
  assert.equal(fallbackRecord('no record block here', {}), null);
  assert.throws(() => fallbackRecord(prompt, { findings: [] }), /already exists/, 'a record is written once');
});

// Live: a reviewer ran its record block with the two-space indentation of the prompt kept. The indented `  GP_JSON` did
// not end the heredoc, so bash handed the terminator to stdin (E_PARSE: unexpected "G"). write-json.js drops one final
// GP_JSON line with optional blanks before parsing; the rest must still be one strict JSON object.
test('write-json: a record block run indented (body and terminator) writes the record, and --check reads it with an indented schema heredoc', t => {
  const dir = tmp(t);
  const file = path.join(dir, 'fallback-review.json');
  const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
  const block = `  node ${q(WRITE_JSON)} --out ${q(file)} <<'GP_JSON'\n  ${JSON.stringify(RECORD)}\n  GP_JSON\n`;
  const w = spawnSync('bash', ['-c', block], { encoding: 'utf8' });
  assert.equal(w.status, 0, w.stdout + w.stderr);
  const printed = JSON.parse(w.stdout.trim());
  const bytes = fs.readFileSync(file);
  assert.equal(printed.sha256, sha(bytes), 'the printed hash is the hash of the written bytes');
  assert.equal(bytes.toString('utf8'), `  ${JSON.stringify(RECORD)}\n`, 'the terminator line is not in the record');
  const check = `\tnode ${q(WRITE_JSON)} --check ${q(file)} --sha256 ${printed.sha256} 2>&1 <<'GP_JSON'\n\t${JSON.stringify(SCHEMA)}\n\t GP_JSON \n`;
  const c = spawnSync('bash', ['-c', check], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stdout);
  assert.equal(JSON.parse(c.stdout.trim()).verdict_inputs.reply.findings[0].severity, 'MAJOR');
});

test('write-json: only one final GP_JSON line is dropped; anything after it, or other trailing text, is still refused, and the record stays strict JSON', t => {
  const dir = tmp(t);
  const body = JSON.stringify(RECORD);
  for (const [name, input] of [['after', `${body}\n  GP_JSON\necho more\n`], ['twice', `${body}\n  GP_JSON\n  GP_JSON\n`], ['inline', `${body} GP_JSON\n`],
    ['other word', `${body}\n  GP_JSONX\n`], ['not json', `{"a":1,}\n  GP_JSON\n`]]) {
    const file = path.join(dir, `${name.replace(/ /g, '-')}.json`);
    const w = wj(['--out', file], input);
    assert.equal(w.status, 1, `${name}: ${w.stdout}${w.stderr}`);
    assert.match(w.stderr, /not strict JSON/);
    assert.ok(!fs.existsSync(file), `${name}: nothing written`);
  }
  // an unindented terminator never reaches stdin; a bare trailing one (no newline) is dropped too
  const ok = path.join(dir, 'ok.json');
  const w = wj(['--out', ok], `${body}\nGP_JSON`);
  assert.equal(w.status, 0, w.stderr);
  assert.equal(fs.readFileSync(ok, 'utf8'), `${body}\n`);
});

// Live: a security reviewer wrote `blocked` beside reply. The record's top level stays closed on purpose (dropping the key
// would turn a review meant as blocked into a gated verdict); a key inside reply that the schema does not name is
// accepted but never read: the verdict inputs are an allowlist.
test('write-json --check: a key beside reply is refused (E_UNKNOWN_FIELD); an unknown key inside reply is never in the verdict inputs', t => {
  const beside = written(t, { ...RECORD, blocked: false });
  const r = wj(['--check', beside.file, '--sha256', beside.sha256], JSON.stringify(SCHEMA));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /E_UNKNOWN_FIELD at "\/blocked"/);
  const inside = written(t, { ...RECORD, reply: { ...RECORD.reply, verdict_override: 'PASS', extra_blocked: true } });
  const ok = wj(['--check', inside.file, '--sha256', inside.sha256], JSON.stringify(SCHEMA));
  assert.equal(ok.status, 0, ok.stderr);
  const vi = JSON.parse(ok.stdout).verdict_inputs;
  assert.deepEqual(Object.keys(vi.reply), ['findings']);
  assert.ok(!ok.stdout.includes('verdict_override') && !ok.stdout.includes('extra_blocked'));
});

// The reviewer is told the exact keys: the record's three top-level keys and the reply schema's own property names.
test('every fallback record prompt names the exact allowed keys and that the record block reads only the reply file, in design.js, build.js and verify.js alike', () => {
  const src = name => fs.readFileSync(path.join(__dirname, '..', 'workflows', name + '.js'), 'utf8');
  // the definition, from `const fbKeysNote` to the end of its last line (the one that names the closing GP_JSON)
  const note = name => { const s = src(name); const i = s.indexOf('const fbKeysNote'); assert.ok(i >= 0, `${name}.js defines fbKeysNote`); return s.slice(i, s.indexOf('\n', s.indexOf('reads your reply only from the reply file', i))); };
  assert.equal(note('build'), note('verify'));
  assert.equal(note('design'), note('verify'));
  for (const name of ['design', 'build', 'verify']) assert.match(src(name), /gpBlock\('record', record\.body\) \+ fbKeysNote\(record\.schema\)/);
  const fn = new Function(`${note('verify')}\nreturn fbKeysNote`)();
  const text = fn({ type: 'object', properties: { verdict: {}, blocking: {}, note: {}, blocked: {} }, required: ['verdict', 'blocking'] });
  assert.match(text, /exactly the three top-level keys the record block writes: gate_kind, reviewer and reply\. Never add a key beside reply \(blocked included\)/);
  assert.match(text, /allowed keys are exactly verdict, blocking, note, blocked \(required: verdict, blocking\); no other key is read/);
  assert.match(text, /Run the record block as it stands, as one Bash command: it reads your reply only from the reply file/);
});

// Live (2026-11-16, 2026-11-17): fallback replies held a regex quoted from the code under review (\.web\.app, single
// backslashes), and inner double quotes with apostrophes (header values like 'none'). Spliced by hand into a bash
// heredoc they died in bash (unexpected EOF) or reached write-json.js mangled (E_PARSE), so complete reviews ended
// BLOCKED. The reviewer now writes only the reply file, with the Write tool; the record block wraps and pipes it.
const WORKFLOW_NAMES = ['design', 'build', 'verify'];
const workflowSrc = name => fs.readFileSync(path.join(__dirname, '..', 'workflows', name + '.js'), 'utf8');
const LABEL = 'claude-opus-high (configured reviewer)';
// each workflow's own fbRecord, evaluated with that workflow's q and a fixed reviewer label
const fbRecordOf = name => {
  const s = workflowSrc(name);
  const i = s.indexOf('const fbRecord = ');
  assert.ok(i >= 0, `${name}.js defines fbRecord`);
  const def = s.slice(i, s.indexOf('\n}\n', i) + 2);
  const qDef = /^const q = .*$/m.exec(s)[0];
  return new Function(`${qDef}\nconst OPUS_LABEL = ${JSON.stringify(LABEL)}\n${def}\nreturn fbRecord`)();
};
const REPLY = { findings: [{ severity: 'MINOR', title: 'the regex \\.web\\.app and the path C:\\Users\\x',
  detail: 'header value \'none\', a "quoted" word, עברית: בדיקה' }] };

test('every fallback record note has the reviewer write the reply file with the Write tool, carries the JSON escaping rule, and allows one retry only after a pre-write strict-JSON refusal, in design.js, build.js and verify.js alike', () => {
  const END = "record_sha256 null.'";
  const note = name => { const s = workflowSrc(name); const i = s.indexOf('const FB_RECORD_NOTE'); assert.ok(i >= 0, `${name}.js defines FB_RECORD_NOTE`); return s.slice(i, s.indexOf(END, i) + END.length); };
  assert.equal(note('build'), note('verify'));
  assert.equal(note('design'), note('verify'));
  const text = new Function(`${note('verify')}\nreturn FB_RECORD_NOTE`)();
  assert.match(text, /with the Write tool \(never a shell command, so no shell quoting touches it\), write your whole reply/);
  assert.match(text, /inside every JSON string write each backslash as \\\\ and each double quote as \\"/);
  assert.match(text, /apostrophes and non-ASCII text such as Hebrew go in as they are/);
  assert.match(text, /never edit the record/);
  assert.match(text, /if write-json\.js refused with "stdin is not strict JSON" \(it then wrote nothing\), correct the reply file with the Write tool and run the record block one more time, unchanged/);
  assert.match(text, /Never retry after it printed \{ path, sha256 \}, after any other refusal, or a second time/);
  assert.match(text, /refused the record and no retry is left, return blocked=true/);
  assert.doesNotMatch(text, /GP_REPLY/);
  // the note's own example holds: its escaped form is the JSON for the raw regex, and the raw form is not JSON
  const m = /the regex (\S+) is written ("[^"]*")/.exec(text);
  assert.ok(m, 'the note gives the regex example');
  assert.equal(m[1], '\\.web\\.app');
  assert.equal(JSON.parse(m[2]), m[1]);
  assert.throws(() => JSON.parse(`"${m[1]}"`), SyntaxError);
});

test('the real record block of design.js, build.js and verify.js records a reply with backslashes, double quotes, apostrophes and Hebrew unchanged, and --check reads it', t => {
  for (const name of WORKFLOW_NAMES) {
    const dir = tmp(t).replace(/\\/g, '/');
    const file = `${dir}/fallback-review.json`;
    const rec = fbRecordOf(name)(WRITE_JSON, file, 'implementation', SCHEMA.properties.reply);
    assert.equal(rec.reply, `${dir}/fallback-reply.json`, `${name}: the reply file sits beside the record`);
    assert.doesNotMatch(rec.body, /GP_REPLY|GP_JSON/, `${name}: no reply is spliced into the shell command`);
    fs.writeFileSync(rec.reply, JSON.stringify(REPLY, null, 2) + '\n'); // what the Write tool leaves
    const w = spawnSync('bash', ['-c', rec.body], { encoding: 'utf8' });
    assert.equal(w.status, 0, `${name}: ${w.stdout}${w.stderr}`);
    const printed = JSON.parse(w.stdout.trim());
    const bytes = fs.readFileSync(file);
    assert.equal(printed.sha256, sha(bytes), `${name}: the printed hash is the hash of the written bytes`);
    assert.deepEqual(JSON.parse(bytes.toString('utf8')), { gate_kind: 'implementation', reviewer: LABEL, reply: REPLY }, `${name}: the reply is recorded unchanged`);
    const c = wj(['--check', file, '--sha256', printed.sha256], JSON.stringify(SCHEMA));
    assert.equal(c.status, 0, `${name}: ${c.stderr}`);
    assert.deepEqual(JSON.parse(c.stdout).verdict_inputs.reply.findings.map(f => f.severity), ['MINOR']);
  }
});

test('the record block refuses a hand-escaped reply before any write; one corrected run records it; a run after the write is refused and the record stays', t => {
  for (const name of WORKFLOW_NAMES) {
    const dir = tmp(t).replace(/\\/g, '/');
    const file = `${dir}/fallback-review.json`;
    const rec = fbRecordOf(name)(WRITE_JSON, file, 'implementation', SCHEMA.properties.reply);
    fs.writeFileSync(rec.reply, '{"findings":[{"severity":"MINOR","title":"the regex \\.web\\.app"}]}\n'); // single backslashes, as observed
    const first = spawnSync('bash', ['-c', rec.body], { encoding: 'utf8' });
    assert.equal(first.status, 1, `${name}: ${first.stdout}${first.stderr}`);
    assert.match(first.stderr, /write-json: stdin is not strict JSON: E_PARSE/, `${name}: the refusal carries the text the retry rule names`);
    assert.ok(!fs.existsSync(file), `${name}: a strict-JSON refusal writes nothing`);
    fs.writeFileSync(rec.reply, JSON.stringify({ findings: [{ severity: 'MINOR', title: 'the regex \\.web\\.app' }] }));
    const retry = spawnSync('bash', ['-c', rec.body], { encoding: 'utf8' });
    assert.equal(retry.status, 0, `${name}: ${retry.stdout}${retry.stderr}`);
    const bytes = fs.readFileSync(file);
    assert.equal(JSON.parse(bytes.toString('utf8')).reply.findings[0].title, 'the regex \\.web\\.app');
    fs.writeFileSync(rec.reply, JSON.stringify({ findings: [] }));
    const again = spawnSync('bash', ['-c', rec.body], { encoding: 'utf8' });
    assert.equal(again.status, 1, `${name}: a run after a successful write is refused`);
    assert.match(again.stderr, /already exists; records are written once/);
    assert.deepEqual(fs.readFileSync(file), bytes, `${name}: the record is unchanged`);
  }
});

// Q238: --check printed reply.changed in full. A build whose change had 757 paths (744 PNGs) made its one stdout line
// ~89 KB; the low-effort record relay returned a ~2 KB summary instead, the workflow found no --check line and the stage
// BLOCKED although the record was correct. --check now prints changed as { count, sha256 } (a fixed size): sha256 of the
// "<status>\t<path>" lines, sorted, joined with "\n" (UTF-8), so a changed, added, dropped or re-statused path changes it.
const changedLines = list => list.map(c => `${c.status}\t${c.path}`).sort().join('\n');
const walk = n => Array.from({ length: n }, (_, i) => ({ status: i % 50 === 0 ? 'M' : 'A', path: `public/assets/walk/frame-${String(i).padStart(4, '0')}-a-long-directory-name.png` }));
const changedSchema = { type: 'object', required: ['gate_kind', 'reviewer', 'reply'], properties: { gate_kind: { const: 'implementation' },
  reviewer: { const: 'claude-opus-high (codex unavailable)' }, reply: { type: 'object' } } };
const checkChanged = (t, changed) => {
  const w = written(t, { gate_kind: 'implementation', reviewer: 'claude-opus-high (codex unavailable)', reply: { findings: [], head_sha: 'a'.repeat(40), changed } });
  const r = wj(['--check', w.file, '--sha256', w.sha256], JSON.stringify(changedSchema));
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('write-json --check: a 757-path changed list prints as a fixed-size { count, sha256 } digest, never the list', t => {
  const list = walk(757);
  const stdout = checkChanged(t, list);
  assert.ok(stdout.length < 1024, `the --check line is fixed-size, not ${stdout.length} bytes`);
  assert.ok(!stdout.includes('frame-0001'), 'no path is printed');
  const out = JSON.parse(stdout);
  pinned(out);
  assert.deepEqual(out.verdict_inputs.reply.changed, { count: 757, sha256: sha(Buffer.from(changedLines(list), 'utf8')) });
  assert.equal(checkChanged(t, walk(1)).length, checkChanged(t, walk(999)).length - 2, 'only the count digits differ in size');
});

test('write-json --check: the changed digest is order-free but any changed, dropped, added or re-statused path changes it', t => {
  const { changedDigest } = require('../scripts/write-json.js');
  const list = walk(757);
  const d = changedDigest(list);
  assert.deepEqual(changedDigest([...list].reverse()), d, 'the list is sorted before hashing');
  const variants = {
    'one path renamed': list.map((c, i) => (i === 400 ? { ...c, path: c.path.replace('frame', 'franc') } : c)),
    'one path dropped': list.slice(1),
    'one path added': [...list, { status: 'A', path: 'src/extra.js' }],
    'one status changed': list.map((c, i) => (i === 3 ? { ...c, status: 'D' } : c)),
    'one path replaced by one holding a tab': [{ status: 'A', path: 'a\tb' }, ...list.slice(1)],
  };
  for (const [name, v] of Object.entries(variants)) assert.notEqual(changedDigest(v).sha256, d.sha256, name);
  assert.deepEqual(JSON.parse(checkChanged(t, list)).verdict_inputs.reply.changed, d, '--check prints changedDigest of the record');
  // non-ASCII paths hash their UTF-8 bytes; an unreadable entry hashes as its fixed unsafe stand-in
  assert.equal(changedDigest([{ status: 'A', path: 'דוגמה/קובץ.js' }]).sha256, sha(Buffer.from('A\tדוגמה/קובץ.js', 'utf8')));
  assert.deepEqual(changedDigest([{ status: 'modified', path: 'a\nb' }]), changedDigest([{ status: 'X', path: '../GP_UNREADABLE_PATH' }]));
});

// The workflows compute the same digest with their own SHA-256 (a workflow script has no crypto module): the copy in
// design.js, build.js and verify.js is byte-identical, matches Node's sha256 on every padding boundary and on non-ASCII
// and lone-surrogate text, and its changedDigest equals write-json.js's for any bounded list.
test('the workflows\' changedDigest is byte-identical in design.js, build.js and verify.js and equals write-json.js changedDigest', () => {
  const { changedDigest } = require('../scripts/write-json.js');
  const src = name => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'workflows', `${name}.js`), 'utf8');
    const m = /\n(function sha256Utf8\(str\) \{[\s\S]*?\nconst changedError = )/.exec(text);
    assert.ok(m, `${name}.js holds sha256Utf8 ... changedDigest`);
    return m[1];
  };
  const [design, build, verify] = ['design', 'build', 'verify'].map(src);
  assert.equal(build, design, 'design.js copy');
  assert.equal(build, verify, 'verify.js copy');
  const wf = new Function(`${build.replace(/\nconst changedError = $/, '')}\nreturn { sha256Utf8, changedDigest }`)();
  const strings = ['', 'abc', 'דוגמה/קובץ.js', 'emoji 😀 path', 'lone \ud800 surrogate', 'end \udc00', '\t\n'];
  for (let n = 0; n <= 200; n++) strings.push('x'.repeat(n));
  strings.push('y'.repeat(100000));
  for (const s of strings) assert.equal(wf.sha256Utf8(s), sha(Buffer.from(s, 'utf8')), `sha256 of a ${s.length}-char string`);
  const list = walk(757).concat([{ status: 'R100', path: 'דוגמה/קובץ.js' }, { status: 'A', path: 'a b\tc' }]);
  assert.deepEqual(wf.changedDigest(list), changedDigest(list));
  assert.deepEqual(wf.changedDigest([]), changedDigest([]));
});

// Review of #75: the whole new relay code (fbAck through changedError, and fbAckError through fbReply) is pinned identical
// across the three workflows, not only the hash; the pre-existing pathForm lines between them differ by design.
const relaySegments = name => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'workflows', `${name}.js`), 'utf8');
  const a = /\n(const fbAck = [\s\S]*?\n)(?:\/\/ (?:Windows|On Windows)|const fbAckError = )/.exec(text);
  const b = /\n(const fbAckError = [\s\S]*?\n\/\/ --- end of the review relay block\n)/.exec(text);
  assert.ok(a && b, `${name}.js holds fbAck ... fbCheck and fbAckError ... the end of the review relay block`);
  assert.match(a[1], /const changedError = [\s\S]*const fbCheck = /, `${name}.js: the first segment runs through changedError and fbCheck`);
  assert.match(b[1], /const fbReply = /, `${name}.js: the second segment holds fbReply`);
  return [a[1], b[1]];
};
test('the review relay code fbAck..fbCheck and fbAckError..fbReply is byte-identical in design.js, build.js and verify.js', () => {
  const [design, build, verify] = ['design', 'build', 'verify'].map(relaySegments);
  assert.deepEqual(design, build, 'design.js copy');
  assert.deepEqual(verify, build, 'verify.js copy');
});

// Review of #75: a status that is not a string (an array such as ['M'] passes a RegExp test by coercion) is refused,
// never gated (a later c.status.startsWith would throw).
test('changedError refuses a changed entry whose status or path is not a string, however it would coerce', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'build.js'), 'utf8');
  const m = /\n(function sha256Utf8\(str\) \{[\s\S]*?\nconst changedError = [\s\S]*?\n)\/\/ The reviewer writes only|\n(function sha256Utf8\(str\) \{[\s\S]*?\nconst changedError = [\s\S]*?\n)const fbRecordSchema/.exec(text);
  assert.ok(m, 'build.js holds sha256Utf8 ... changedError');
  const { changedDigest, changedError } = new Function(`${m[1] || m[2]}\nreturn { changedDigest, changedError }`)();
  const good = [{ status: 'M', path: 'src/a.js' }];
  const d = changedDigest(good);
  assert.equal(changedError(d, good), '');
  for (const bad of [['M'], { toString: () => 'M' }, 77, null, undefined]) {
    const list = [{ status: bad, path: 'src/a.js' }];
    assert.match(changedError(d, list), /unreadable entry/, `status ${JSON.stringify(bad)}`);
  }
  for (const bad of [['src/a.js'], 42, null]) assert.match(changedError(d, [{ status: 'M', path: bad }]), /unreadable entry/, `path ${JSON.stringify(bad)}`);
});

test('the record note asks for changed only when the answer\'s schema has a changed field', () => {
  for (const name of ['design', 'build', 'verify']) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'workflows', `${name}.js`), 'utf8');
    assert.ok(text.includes("only when your answer\\'s schema has a `changed` field"), `${name}.js`);
    assert.ok(!text.includes("only when your answer\\'s schema has changed,"), `${name}.js: the ambiguous wording is gone`);
  }
});
