'use strict';

// Code Mode surface for kaycomm-mcp.
//
// Replaces the ~100 tool schemas in tools/list with four entries:
//   search_tools   - find tools by keyword, returns their input schemas on demand
//   execute_code   - run a JS snippet in a V8 isolate that can call READ tools only
//   run_write_tool - call one write tool by name (one visible call per mutation)
//   health_check   - kept direct
//
// Every inner call goes through the server's own handleToolCall, so argument
// validation, ownership checks, dry-run defaults, write reservations,
// idempotency and the write log all still apply unchanged.
//
// Enabled with MCP_TOOL_SURFACE=code. Default stays the full catalog.

const { fault } = require('./contracts');

const MAX_CALLS = 40;          // tool calls per execute_code run
const MAX_PARALLEL = 6;        // concurrent provider calls per run
const EXEC_BUDGET_MS = 120000; // under TOOL_TIMEOUT_MS (150s) so the outer deadline never fires first
const MAX_OUTPUT_CHARS = 24000;
const MAX_LOG_LINES = 50;

// No `confirm` param but still side effects, so never callable from code.
const EXEC_DENY = new Set(['sync_accounts']);
const DIRECT = new Set(['health_check']);
const NAMES = new Set(['search_tools', 'execute_code', 'run_write_tool']);

const DEFINITIONS = [
  {
    name: 'search_tools',
    description:
      'Find kaycomm tools (Google Ads, Meta, GA4) by keyword and get their input schemas. ' +
      'Call before execute_code or run_write_tool when you do not already know the exact tool name and parameters. ' +
      'kind=read tools are called inside execute_code via kc.call(); kind=write tools via run_write_tool.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, e.g. "search terms", "meta pacing", "negative keywords"' },
        kind: { type: 'string', enum: ['any', 'read', 'write'], description: 'Filter by tool kind (default any)' },
        limit: { type: 'number', description: 'Max matches (default 6, max 15)' },
        include_schema: { type: 'boolean', description: 'Include input schemas (default true)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'execute_code',
    description:
      'Run an async JavaScript snippet against kaycomm READ tools and return only what the snippet returns. ' +
      'Use for multi-account loops, filtering, joins and aggregation so raw rows never enter the conversation. ' +
      'API inside the snippet: `await kc.call(toolName, args)` returns that tool\'s normal JSON result; ' +
      '`await kc.all([[toolName, args], ...])` runs calls in parallel; `console.log()` lines are returned as logs. ' +
      'End with `return <value>`. No network, fs, require or timers. Write tools are blocked here; use run_write_tool. ' +
      `Limits: ${MAX_CALLS} tool calls, ${EXEC_BUDGET_MS / 1000}s, ${MAX_OUTPUT_CHARS} chars of output.`,
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Body of an async function. Example: const p = await kc.call("get_google_pacing", {}); return p.accounts.filter(a => a.pace_pct > 110);' },
        timeout_ms: { type: 'number', description: `Optional, max ${EXEC_BUDGET_MS}` },
      },
      required: ['code'],
    },
  },
  {
    name: 'run_write_tool',
    description:
      'Call one kaycomm WRITE tool by name (pause/enable, budgets, negatives, ad copy, campaign builds, Meta edits). ' +
      'Get the tool\'s schema from search_tools(kind="write") first. Same rules as calling the tool directly: dry run unless ' +
      'args.confirm is true, exact target names for confirmed writes, reuse args.idempotency_key on retries.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Write tool name from search_tools' },
        args: { type: 'object', description: 'Arguments for that tool, exactly per its schema' },
      },
      required: ['tool', 'args'],
    },
  },
];

function isWrite(tool) {
  return !tool.annotations?.readOnlyHint || EXEC_DENY.has(tool.name);
}

// Add the three tools to the existing catalog (after decorateTool) and fix their
// annotations, since decorateTool infers read/write from a `confirm` param.
function register(catalog, decorateTool) {
  for (const def of DEFINITIONS) {
    if (catalog.has(def.name)) continue;
    const tool = decorateTool(structuredClone(def));
    tool.annotations = def.name === 'run_write_tool'
      ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
      : { readOnlyHint: true, destructiveHint: false, idempotentHint: def.name === 'search_tools', openWorldHint: def.name === 'execute_code' };
    catalog.set(def.name, tool);
  }
}

// What tools/list returns.
function listed(catalog, surface = process.env.MCP_TOOL_SURFACE) {
  const all = [...catalog.values()];
  if (surface !== 'code') return all.filter(t => !NAMES.has(t.name));
  return all.filter(t => NAMES.has(t.name) || DIRECT.has(t.name));
}

function handles(name) { return NAMES.has(name); }

async function dispatch(name, args, deps) {
  if (name === 'search_tools') return searchTools(deps.catalog, args);
  if (name === 'execute_code') return executeCode(args, deps);
  if (name === 'run_write_tool') return runWriteTool(args, deps);
  throw fault('UNKNOWN_TOOL', `Unknown code-mode tool: ${name}`);
}

// ---------- search_tools ----------

function words(s) { return String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1); }

function searchTools(catalog, { query, kind = 'any', limit = 6, include_schema = true }) {
  const q = words(query);
  const max = Math.min(Math.max(1, limit | 0 || 6), 15);
  const scored = [];
  for (const tool of catalog.values()) {
    if (NAMES.has(tool.name)) continue;
    const write = isWrite(tool);
    if ((kind === 'read' && write) || (kind === 'write' && !write)) continue;
    const name = words(tool.name);
    const desc = new Set(words(tool.description));
    const params = new Set(Object.keys(tool.inputSchema?.properties || {}).flatMap(words));
    let score = 0;
    for (const w of q) {
      if (name.includes(w)) score += 5;
      else if (name.some(n => n.startsWith(w) || w.startsWith(n))) score += 3;
      if (desc.has(w)) score += 1;
      if (params.has(w)) score += 1;
    }
    if (score > 0) scored.push({ score, tool, write });
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return {
    query,
    matches: scored.slice(0, max).map(({ tool, write }) => ({
      name: tool.name,
      kind: write ? 'write' : 'read',
      call_via: write ? 'run_write_tool' : 'execute_code',
      description: tool.description,
      ...(include_schema ? { input_schema: tool.inputSchema } : {}),
    })),
    more: Math.max(0, scored.length - max),
  };
}

// ---------- run_write_tool ----------

async function runWriteTool({ tool, args }, { catalog, callTool }) {
  const t = catalog.get(tool);
  if (!t || NAMES.has(tool)) throw fault('UNKNOWN_TOOL', `Unknown tool: ${tool}. Use search_tools(kind="write").`);
  if (!isWrite(t)) throw fault('NOT_A_WRITE_TOOL', `${tool} is read-only. Call it from execute_code with kc.call().`);
  // Inner call gets its own validation, ownership check, reservation and write log entry.
  return callTool(tool, args || {});
}

// ---------- execute_code ----------

let ivm;
function loadIvm() {
  if (ivm) return ivm;
  try { ivm = require('isolated-vm'); } catch (_) {
    throw fault('CODE_MODE_UNAVAILABLE', 'execute_code needs the isolated-vm package (npm i isolated-vm).');
  }
  return ivm;
}

function limiter(max) {
  let active = 0; const queue = [];
  const next = () => { if (active < max && queue.length) { active++; queue.shift()(); } };
  return async fn => {
    await new Promise(resolve => { queue.push(resolve); next(); });
    try { return await fn(); } finally { active--; next(); }
  };
}

const PRELUDE = `
const kc = Object.freeze({
  call: async (name, args = {}) => {
    const out = JSON.parse(await $call.apply(undefined, [String(name), JSON.stringify(args)], { result: { promise: true } }));
    if (out && out.__kc_error) throw new Error(out.__kc_error);
    return out;
  },
  all: (list) => Promise.all(list.map(([name, args]) => kc.call(name, args))),
});
const console = Object.freeze({
  log: (...a) => $log.applySync(undefined, [a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')]),
});
`;

async function executeCode({ code, timeout_ms }, { catalog, callTool, ivmModule }) {
  const vm = ivmModule || loadIvm();
  const budget = Math.min(Number(timeout_ms) || EXEC_BUDGET_MS, EXEC_BUDGET_MS);
  const calls = [];
  const logs = [];
  const limit = limiter(MAX_PARALLEL);
  let done = false;

  // Never rejects on the host side: errors cross as data and are rethrown in the isolate.
  const bridge = (name, argsJson) => callOne(name, argsJson)
    .catch(error => JSON.stringify({ __kc_error: String(error?.message || error) }));

  const callOne = async (name, argsJson) => {
    if (done) throw new Error('EXECUTION_ENDED');
    const tool = catalog.get(name);
    if (!tool || NAMES.has(name)) throw new Error(`UNKNOWN_TOOL: ${name}. Use search_tools.`);
    if (isWrite(tool)) throw new Error(`WRITE_BLOCKED: ${name} is a write tool. Use run_write_tool.`);
    if (calls.length >= MAX_CALLS) throw new Error(`CALL_LIMIT: max ${MAX_CALLS} tool calls per execution.`);
    const entry = { tool: name, status: 'pending', ms: 0 };
    calls.push(entry);
    return limit(async () => {
      const started = Date.now();
      try {
        const result = await callTool(name, JSON.parse(argsJson || '{}'));
        entry.status = result?._meta?.status || 'unknown';
        return JSON.stringify(result);
      } catch (error) {
        entry.status = 'error';
        throw error;
      } finally {
        entry.ms = Date.now() - started;
      }
    });
  };

  const isolate = new vm.Isolate({ memoryLimit: 128 });
  let timer;
  try {
    const context = await isolate.createContext();
    await context.global.set('$call', new vm.Reference(bridge));
    await context.global.set('$log', new vm.Reference(line => {
      if (logs.length < MAX_LOG_LINES) logs.push(String(line).slice(0, 500));
    }));
    const script = await isolate.compileScript(
      `${PRELUDE}\n(async () => {\n${code}\n})().then(r => JSON.stringify(r === undefined ? null : r));`,
      { filename: 'execute_code.js' });
    // `timeout` only bounds synchronous CPU; the race bounds total wall time.
    const run = script.run(context, { timeout: budget, promise: true });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`EXEC_TIMEOUT: exceeded ${budget}ms`)), budget);
    });
    const out = await Promise.race([run, deadline]);
    return shape(out, calls, logs);
  } catch (error) {
    return { error: String(error?.message || error).slice(0, 2000), code: 'CODE_ERROR', calls, logs };
  } finally {
    done = true;
    clearTimeout(timer);
    if (!isolate.isDisposed) isolate.dispose();
  }
}

function shape(out, calls, logs) {
  const text = typeof out === 'string' ? out : JSON.stringify(out ?? null);
  if (text.length > MAX_OUTPUT_CHARS) {
    return {
      result_truncated: true,
      result_chars: text.length,
      result_preview: text.slice(0, MAX_OUTPUT_CHARS),
      note: 'Output too large. Aggregate, filter or slice inside the snippet and return less.',
      calls, logs,
    };
  }
  return { result: JSON.parse(text), calls, logs };
}

module.exports = { register, listed, handles, dispatch, searchTools, executeCode, runWriteTool, isWrite, DEFINITIONS };
