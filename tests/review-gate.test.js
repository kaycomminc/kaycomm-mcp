// Tests for the agent review gate hook (.claude/hooks/review-gate.js), used by
// Claude Code (.claude/settings.json) and Codex (.codex/hooks.json).
// Each test builds a throwaway git repo with a local bare "origin".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const HOOK = path.join(__dirname, "..", ".claude", "hooks", "review-gate.js");
const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
};

function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(dir, file, content) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
}

// Repo on branch "feature", one commit ahead of origin/main with `files`.
function makeRepo(t, files = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "init", "-q", "-b", "main", repo);
    write(repo, "README.md", "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "-b", "feature");
    if (Object.keys(files).length) {
        for (const [f, c] of Object.entries(files)) write(repo, f, c);
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "change");
    }
    return repo;
}

// Runs the hook; returns parsed output, or null when it allows silently.
function runHook(repo, command, { codex = false } = {}) {
    const input = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command } });
    const out = execFileSync(process.execPath, [HOOK, ...(codex ? ["--codex"] : [])], {
        cwd: repo, env: GIT_ENV, input, encoding: "utf8",
    });
    return out.trim() ? JSON.parse(out).hookSpecificOutput : null;
}

test("review gate: ignores commands that are not push, deploy or merge", (t) => {
    const repo = makeRepo(t, { "railway.json": "{}\n" });
    assert.equal(runHook(repo, "ls -la"), null);
    assert.equal(runHook(repo, "git status"), null);
});

test("review gate: allows a low-risk push silently", (t) => {
    const repo = makeRepo(t, { "docs/notes.md": "hello\n" });
    assert.equal(runHook(repo, "git push -u origin feature"), null);
});

test("review gate: allows a push with no changes", (t) => {
    const repo = makeRepo(t);
    assert.equal(runHook(repo, "git push"), null);
});

test("review gate: asks in Claude Code mode when a trigger matches", (t) => {
    const repo = makeRepo(t, { "railway.json": "{}\n" });
    const out = runHook(repo, "git push");
    assert.equal(out.hookEventName, "PreToolUse");
    assert.equal(out.permissionDecision, "ask");
    assert.match(out.permissionDecisionReason, /NEEDS HUMAN REVIEW/);
    assert.match(out.permissionDecisionReason, /Trigger: Deployment\/runtime config/);
    assert.match(out.permissionDecisionReason, /railway\.json/);
    assert.match(out.permissionDecisionReason, /Why: /);
});

test("review gate: denies in Codex mode with a do-not-retry note", (t) => {
    const repo = makeRepo(t, { "railway.json": "{}\n" });
    const out = runHook(repo, "git push", { codex: true });
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /Do not retry or work around it/);
});

test("review gate: flags safeguard keywords in changed lines", (t) => {
    const repo = makeRepo(t, {
        "src/thing.js": "if (!args.confirm) return dryRun();\n",
        "tests/thing.test.js": "// test\n",
    });
    const out = runHook(repo, "git push");
    assert.match(out.permissionDecisionReason, /Trigger: Mutation safeguards/);
    assert.doesNotMatch(out.permissionDecisionReason, /Missing tests/);
});

test("review gate: flags code changes without test changes", (t) => {
    const repo = makeRepo(t, { "src/thing.js": "module.exports = 1;\n" });
    const out = runHook(repo, "git push");
    assert.match(out.permissionDecisionReason, /Trigger: Missing tests/);
});

test("review gate: flags spend, auth, dependency and hook-file changes", (t) => {
    const repo = makeRepo(t, {
        "src/budget-helper.js": "x\n",
        "src/oauth.js": "x\n",
        "package.json": "{}\n",
        ".codex/hooks.json": "{}\n",
        "tests/x.test.js": "x\n",
    });
    const reason = runHook(repo, "git push").permissionDecisionReason;
    for (const trigger of ["Spend-affecting logic", "Auth/credentials", "Dependencies", "Review gate/agent rules"]) {
        assert.match(reason, new RegExp(`Trigger: ${trigger.replace("/", "\\/")}`));
    }
});

test("review gate: flags deletions", (t) => {
    const repo = makeRepo(t);
    git(repo, "rm", "-q", "README.md");
    git(repo, "commit", "-q", "-m", "delete");
    assert.match(runHook(repo, "git push").permissionDecisionReason, /Trigger: Deletion/);
});

test("review gate: flags large diffs", (t) => {
    const repo = makeRepo(t, { "docs/big.md": "line\n".repeat(301) });
    assert.match(runHook(repo, "git push").permissionDecisionReason, /Trigger: Large diff/);
});

test("review gate: always flags Railway deploys", (t) => {
    const repo = makeRepo(t);
    assert.match(runHook(repo, "railway up").permissionDecisionReason, /Trigger: Deploy/);
});

test("review gate: gates PR merges", (t) => {
    const repo = makeRepo(t, { "railway.json": "{}\n" });
    assert.equal(runHook(repo, "gh api -X PUT repos/o/r/pulls/7/merge").permissionDecision, "ask");
    assert.equal(runHook(repo, "gh pr merge 7").permissionDecision, "ask");
});

test("review gate: asks when it cannot diff against origin/main", (t) => {
    const repo = makeRepo(t, { "docs/a.md": "a\n" });
    git(repo, "remote", "remove", "origin");
    assert.match(runHook(repo, "git push").permissionDecisionReason, /could not diff/);
});
