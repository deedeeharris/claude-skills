'use strict';

// Script-executing stub for mocked v2 workflow tests (plan WP3). A deterministic step of a v2 prompt is one fenced
// ```gp-exec block (untagged; role-tagged relay blocks `gp-exec <role>` are run-workflow.js gpBlocks' business).
// The stub finds every such block in the prompt, FAILS when a deterministic step has none, runs each block
// verbatim with bash in the temp repo (cp, write-json.js, git plumbing, the node scripts), in order, stopping at
// the first nonzero exit, and replies with the real stdout and exit code. Model steps keep scripted replies.
// Everything driven by this stub is MOCKED at the agent boundary only: the scripts and git really run.
//
// API:
//   gpExecBlocks(prompt)                      -> [body, ...] (untagged gp-exec blocks, in order)
//   runBlocks(prompt, { cwd, env })           -> { blocks: [ { body, status, stdout, stderr } ], stdout, exit_code }
//   scriptStep(toReply, { cwd, env })         -> a run-workflow.js reply function: (prompt, options, calls) =>
//                                                toReply({ prompt, options, ...runBlocks(prompt) }); the default
//                                                toReply returns { stdout, exit_code }.
//   fallbackRecord(prompt, reply, { cwd, env }) -> what the Opus fallback reviewer does at the end of a contract 2
//                                                review: it writes its OWN reply as JSON to the prompt's reply file
//                                                (as the Write tool does), runs the ```gp-exec record block unchanged
//                                                and returns only { record_path, record_sha256 } as write-json.js
//                                                printed them; null when the prompt has no record block. Throws when
//                                                the write fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { cleanEnv } = require('./v2-repo.js');

const MOCKED = 'mocked: scripted agent boundary, real scripts';

function gpExecBlocks(prompt) {
  return [...String(prompt).matchAll(/```gp-exec\n([\s\S]*?)\n```/g)].map(m => m[1]);
}

function runBlocks(prompt, { cwd, env } = {}) {
  const bodies = gpExecBlocks(prompt);
  assert.ok(bodies.length > 0, 'a deterministic step must carry a ```gp-exec block; this prompt has none');
  const blocks = [];
  for (const body of bodies) {
    const r = spawnSync('bash', ['-c', body], { cwd, env: env || cleanEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    blocks.push({ body, status: r.status, stdout: r.stdout, stderr: r.stderr });
    if (r.status !== 0) break;
  }
  const last = blocks[blocks.length - 1];
  return { blocks, stdout: blocks.map(b => b.stdout).join(''), exit_code: last.status };
}

function scriptStep(toReply, opts = {}) {
  const reply = toReply || (r => ({ stdout: r.stdout, exit_code: r.exit_code }));
  return (prompt, options, calls) => reply({ prompt, options, calls, ...runBlocks(prompt, opts) });
}

function fallbackRecord(prompt, reply, { cwd, env } = {}) {
  const m = /```gp-exec record\n([\s\S]*?)\n```/.exec(String(prompt));
  if (!m) return null;
  const f = /^Reply file: (\S+)$/m.exec(String(prompt));
  assert.ok(f, 'the prompt names the reply file');
  assert.ok(m[1].includes(`cat '${f[1]}'`), 'the record block reads the reply file');
  fs.writeFileSync(f[1], JSON.stringify(reply));
  const r = spawnSync('bash', ['-c', m[1]], { cwd, env: env || cleanEnv(), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`the fallback record block exited ${r.status}: ${r.stdout}${r.stderr}`);
  const w = JSON.parse(r.stdout.trim().split('\n').pop());
  // A reply that carries changed is answered with that list too (fbAck): the workflow matches it to the record's digest.
  return { record_path: w.path, record_sha256: w.sha256, ...(reply && Array.isArray(reply.changed) ? { changed: reply.changed } : {}) };
}

// The changed_digest a codex review relay copies from setup (Q240), for a mocked relay reply that carries changed: the
// same "<count> <sha256>" write-json.js changedDigest computes. Tests that run the real setup block use its own line.
function relayDigest(list) {
  const { changedDigest } = require('../../scripts/write-json.js');
  const d = changedDigest(list);
  return `${d.count} ${d.sha256}`;
}

module.exports = { gpExecBlocks, runBlocks, scriptStep, fallbackRecord, relayDigest, MOCKED };
