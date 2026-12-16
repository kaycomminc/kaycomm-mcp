#!/usr/bin/env node
// PreToolUse hook: before a push, deploy or PR merge, scan the branch diff vs
// origin/main for AGENTS.md "Human review flags" triggers. If any hit, return
// permissionDecision "ask" so a human must approve the command.
// With --codex (Codex CLI, which does not support "ask" yet), it returns
// "deny" instead, so the human must run the command themselves.
'use strict';

const CODEX = process.argv.includes('--codex');
let cwd = process.cwd();

const { execFileSync } = require('node:child_process');

const GATED = [
  /\bgit\s+push\b/,
  /\brailway\s+(up|deploy|redeploy)\b/,
  /\bgh\s+pr\s+merge\b/,
  /\bgh\s+api\b.*\/pulls\/\d+\/merge\b/,
];

const PATH_RULES = [
  [/^src\/mcp\/(write-guard|ownership|contracts)\.js$/, 'Mutation safeguards', 'write-guard/ownership/contracts code changed; could let writes skip confirm, ownership or idempotency checks'],
  [/^(railway\.json|server\.js|sync-to-railway\.js|local-env\.js)$/, 'Deployment/runtime config', 'startup, deploy or env handling changed; could break the Railway deploy or /healthz'],
  [/^src\/accounts-github\.js$|^accounts\.json$/, 'Deployment/runtime config', 'account sync/persistence changed; could drop or corrupt live account config'],
  [/(^|\/)\.env|token|oauth|credential|secret/i, 'Auth/credentials', 'auth or credential handling changed; could leak secrets or break provider access'],
  [/budget|bid|pacing/i, 'Spend-affecting logic', 'budget, bidding or pacing code changed; errors could misspend client money'],
  [/^\.(claude|codex)\/|^AGENTS\.md$|^CLAUDE\.md$/, 'Review gate/agent rules', 'agent rules or this review hook changed; could weaken the safeguards themselves'],
];

const CONTENT_RULES = [
  [/\bconfirm\b|dry_?run|dryRun|idempot|redact/i, 'Mutation safeguards', 'lines touching confirm/dry-run/idempotency/redaction changed; could let a write run live'],
  [/api[_-]?version|\/v\d+(\.\d+)?\//i, 'Auth/credentials', 'provider API version references changed; could break provider calls'],
];

function git(args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function ask(reason) {
  const decision = CODEX ? 'deny' : 'ask';
  if (CODEX) {
    reason += '\nBlocked by the review gate. Do not retry or work around it: show this flag to the user and let them run the command themselves after review.';
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
}

let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  let cmd = '';
  try {
    const data = JSON.parse(input);
    cmd = data.tool_input?.command || '';
    if (Array.isArray(cmd)) cmd = cmd.join(' ');
    if (data.cwd) cwd = data.cwd;
  } catch { process.exit(0); }
  if (!GATED.some((re) => re.test(cmd))) process.exit(0);

  let base, files, numstat, added;
  try {
    try { git(['fetch', '-q', 'origin', 'main']); } catch { /* use cached origin/main */ }
    base = git(['merge-base', 'HEAD', 'origin/main']);
    files = git(['diff', '--name-status', `${base}...HEAD`]).split('\n').filter(Boolean);
    numstat = git(['diff', '--numstat', `${base}...HEAD`]).split('\n').filter(Boolean);
    added = git(['diff', '-U0', `${base}...HEAD`]).split('\n')
      .filter((l) => /^[+-][^+-]/.test(l)).join('\n');
  } catch {
    ask('⚠️ NEEDS HUMAN REVIEW\n- Trigger: review gate could not diff against origin/main\n  Why: cannot verify this push/deploy is low-risk\n  Check: inspect the diff manually before approving');
  }
  if (!files.length && !/\brailway\b/.test(cmd)) process.exit(0);

  const hits = new Map(); // trigger -> { why, files:Set }
  const hit = (trigger, why, file) => {
    if (!hits.has(trigger)) hits.set(trigger, { why, files: new Set() });
    if (file) hits.get(trigger).files.add(file);
  };

  const paths = [];
  for (const line of files) {
    const [status, ...rest] = line.split('\t');
    const path = rest[rest.length - 1];
    paths.push(path);
    if (status.startsWith('D')) hit('Deletion', 'files removed; could break tools or lose data handling', path);
    if (path === 'package.json' || path === 'package-lock.json') {
      hit('Dependencies', 'dependency manifest changed; new or upgraded packages need vetting', path);
    }
    for (const [re, trigger, why] of PATH_RULES) if (re.test(path)) hit(trigger, why, path);
  }
  for (const [re, trigger, why] of CONTENT_RULES) if (re.test(added)) hit(trigger, why);

  let lines = 0;
  for (const l of numstat) {
    const [a, d] = l.split('\t');
    lines += (parseInt(a, 10) || 0) + (parseInt(d, 10) || 0);
  }
  if (lines > 300 || paths.length > 10) {
    hit('Large diff', `${paths.length} files / ${lines} lines changed; too big to trust without review`);
  }
  const srcChanged = paths.some((p) => /^src\/|^server\.js$/.test(p));
  const testsChanged = paths.some((p) => /^tests\/|^test\.js$/.test(p));
  if (srcChanged && !testsChanged) hit('Missing tests', 'code changed with no test changes; regressions may go unnoticed');

  if (/\brailway\b/.test(cmd)) hit('Deploy', 'command deploys to Railway; production impact');

  if (!hits.size) process.exit(0);

  const out = ['⚠️ NEEDS HUMAN REVIEW (review gate, AGENTS.md "Human review flags")', `Command: ${cmd.slice(0, 200)}`];
  for (const [trigger, { why, files: f }] of hits) {
    out.push(`- Trigger: ${trigger}`);
    if (f.size) out.push(`  Files: ${[...f].slice(0, 8).join(', ')}${f.size > 8 ? ', …' : ''}`);
    out.push(`  Why: ${why}`);
  }
  out.push('Approve only after reviewing the diff.');
  ask(out.join('\n'));
});
