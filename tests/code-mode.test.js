'use strict';

// Hermetic: fake catalog + fake handleToolCall, no credentials, no providers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { decorateTool } = require('../src/mcp/contracts');
const cm = require('../src/mcp/code-mode');

let hasIvm = true;
try { require.resolve('isolated-vm'); } catch (_) { hasIvm = false; }
const ivmOnly = { skip: !hasIvm && 'isolated-vm not installed' };

function catalog() {
  const tools = [
    { name: 'get_google_pacing', description: 'Google Ads pacing for all accounts', inputSchema: { type: 'object', properties: { account_name: { type: 'string' } } } },
    { name: 'get_search_terms', description: 'Search terms report for an account', inputSchema: { type: 'object', properties: { account_name: { type: 'string' } } } },
    { name: 'add_negative_keywords', description: 'Add negative keywords', inputSchema: { type: 'object', properties: { account_name: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } }, confirm: { type: 'boolean' } } } },
    { name: 'sync_accounts', description: 'Discover accounts and update accounts.json', inputSchema: { type: 'object', properties: {} } },
    { name: 'health_check', description: 'Server health', inputSchema: { type: 'object', properties: {} } },
  ];
  const map = new Map(tools.map(t => [t.name, decorateTool(t)]));
  cm.register(map, decorateTool);
  return map;
}

function fakeCall(log = []) {
  return async (name, args) => {
    log.push([name, args]);
    if (name === 'get_google_pacing') return { accounts: [{ account: 'A', pace_pct: 130 }, { account: 'B', pace_pct: 95 }], _meta: { status: 'success' } };
    if (name === 'get_search_terms') return { rows: Array.from({ length: 1500 }, (_, i) => ({ term: `t${i}`, cost: i % 7, conversions: i % 50 === 0 ? 1 : 0 })), _meta: { status: 'success' } };
    return { ok: true, args, _meta: { status: 'success' } };
  };
}

test('code surface lists 4 tools, default lists the original catalog', () => {
  const c = catalog();
  assert.deepEqual(cm.listed(c, 'code').map(t => t.name).sort(), ['execute_code', 'health_check', 'run_write_tool', 'search_tools']);
  assert.equal(cm.listed(c, undefined).length, 5);
  assert.equal(c.get('run_write_tool').annotations.destructiveHint, true);
});

test('search_tools ranks by name and filters by kind', () => {
  const c = catalog();
  const r = cm.searchTools(c, { query: 'negative keywords' });
  assert.equal(r.matches[0].name, 'add_negative_keywords');
  assert.equal(r.matches[0].call_via, 'run_write_tool');
  assert.ok(cm.searchTools(c, { query: 'accounts', kind: 'read' }).matches.every(m => m.kind === 'read'));
  assert.equal(cm.searchTools(c, { query: 'sync accounts' }).matches[0].kind, 'write'); // deny-listed counts as write
});

test('execute_code aggregates inside the isolate and returns only the result', ivmOnly, async () => {
  const c = catalog(); const log = [];
  const r = await cm.executeCode({ code: `
    const [p, st] = await kc.all([["get_google_pacing", {}], ["get_search_terms", { account_name: "A" }]]);
    const waste = st.rows.filter(x => x.conversions === 0).reduce((s, x) => s + x.cost, 0);
    console.log("rows", st.rows.length);
    return { over: p.accounts.filter(a => a.pace_pct > 110).map(a => a.account), waste };
  ` }, { catalog: c, callTool: fakeCall(log) });
  assert.deepEqual(r.result.over, ['A']);
  assert.equal(typeof r.result.waste, 'number');
  assert.deepEqual(r.logs, ['rows 1500']);
  assert.equal(r.calls.length, 2);
  assert.equal(log.length, 2);
});

test('execute_code blocks write and deny-listed tools', ivmOnly, async () => {
  const c = catalog(); const log = [];
  for (const name of ['add_negative_keywords', 'sync_accounts', 'run_write_tool']) {
    const r = await cm.executeCode({ code: `return await kc.call("${name}", { confirm: true })` }, { catalog: c, callTool: fakeCall(log) });
    assert.equal(r.code, 'CODE_ERROR');
    assert.match(r.error, /WRITE_BLOCKED|UNKNOWN_TOOL/);
  }
  assert.equal(log.length, 0);
});

test('execute_code has no host access', ivmOnly, async () => {
  const c = catalog();
  for (const code of ['return typeof require', 'return typeof process', 'return typeof fetch', 'return typeof setTimeout']) {
    const r = await cm.executeCode({ code }, { catalog: c, callTool: fakeCall() });
    assert.equal(r.result, 'undefined', code);
  }
  const esc = await cm.executeCode({ code: 'return kc.call.constructor("return typeof process")()' }, { catalog: c, callTool: fakeCall() });
  assert.equal(esc.result, 'undefined');
});

test('execute_code enforces call limit, CPU timeout and output cap', ivmOnly, async () => {
  const c = catalog();
  const many = await cm.executeCode({ code: 'for (let i = 0; i < 50; i++) await kc.call("get_google_pacing", {}); return 1' }, { catalog: c, callTool: fakeCall() });
  assert.match(many.error, /CALL_LIMIT/);
  const spin = await cm.executeCode({ code: 'while (true) {}', timeout_ms: 300 }, { catalog: c, callTool: fakeCall() });
  assert.equal(spin.code, 'CODE_ERROR');
  const big = await cm.executeCode({ code: 'return (await kc.call("get_search_terms", {})).rows' }, { catalog: c, callTool: fakeCall() });
  assert.equal(big.result_truncated, true);
});

test('run_write_tool passes through to the real handler and rejects read tools', async () => {
  const c = catalog(); const log = [];
  const r = await cm.runWriteTool({ tool: 'add_negative_keywords', args: { account_name: 'A', keywords: ['free'] } }, { catalog: c, callTool: fakeCall(log) });
  assert.equal(r.ok, true);
  assert.deepEqual(log[0], ['add_negative_keywords', { account_name: 'A', keywords: ['free'] }]);
  await assert.rejects(cm.runWriteTool({ tool: 'get_google_pacing', args: {} }, { catalog: c, callTool: fakeCall() }), /read-only/);
});
