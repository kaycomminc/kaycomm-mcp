#!/usr/bin/env node
/**
 * KayComm Pacing MCP Server
 * Tools: get_google_pacing, get_meta_pacing, get_full_pacing,
 *        get_account_detail, get_search_terms
 */

const http    = require("http");
const fs      = require("fs");
const path    = require("path");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { SSEServerTransport }   = require("@modelcontextprotocol/sdk/server/sse.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const { fault, decorateTool, validateArgs, writeIdentity, annotateResult } = require("./src/mcp/contracts");
const { FileWriteStore, PostgresWriteStore, assertReserved } = require("./src/mcp/write-guard");
const { sameSecret, readJson, safeHttpHandler } = require("./src/mcp/http");
const { createAccountsSync, syncedWriteAllowed } = require("./src/accounts-github");
const metaBuild = require("./src/meta-campaign-build");
const metaAdsets = require("./src/meta-adsets");
const metaForecast = require("./src/meta-forecast");
const metaPixel = require("./src/meta-pixel");
const metaAudienceRules = require("./src/meta-audience-rules");
const metaMedia = require("./src/meta-media");
const metaBilling = require("./src/meta-billing");
const requestContext = new AsyncLocalStorage();
const TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS) || 150000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.MCP_UPSTREAM_TIMEOUT_MS) || 30000;

const nativeFetch = globalThis.fetch || require("node-fetch");
const fetchFn = (url, options = {}) => {
    const context = requestContext.getStore();
    context?.controller.signal.throwIfAborted();
    const signals = [AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), options.signal, context?.controller.signal].filter(Boolean);
    return nativeFetch(url, { ...options, signal: AbortSignal.any(signals) });
};

// ── Credentials — loaded from environment variables ───────────────────────────
// Set these in Railway → Variables, and in ./.env for local scripts (see local-env.js)
// Locally, fall back to ./.env for anything the Claude Desktop config doesn't set
// (Desktop can rewrite its config on quit and drop newly added vars). No-op on Railway.
// Tests (MCP_TEST=1) stay hermetic: real .env credentials must not leak in.
if (process.env.MCP_TEST !== "1") require("./local-env").loadLocalEnv();
const GOOGLE_DEVELOPER_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;
const GOOGLE_CLIENT_ID       = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET   = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REFRESH_TOKEN   = process.env.GOOGLE_REFRESH_TOKEN;
const GOOGLE_API_VERSION     = "v24";

const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN;
const META_APP_ID       = process.env.META_APP_ID;
const META_APP_SECRET   = process.env.META_APP_SECRET;
const META_API_VERSION  = "v25.0";

const STACKADAPT_API_KEY = process.env.STACKADAPT_API_KEY;
const STACKADAPT_URL     = "https://api.stackadapt.com/graphql";

const LINKEDIN_ACCESS_TOKEN = process.env.LINKEDIN_ACCESS_TOKEN;
const LINKEDIN_API_VERSION  = "202608";

// When bumping GOOGLE_API_VERSION or META_API_VERSION above, update `released`
// here by hand to the new version's release date — health_check uses these to
// warn before the provider sunsets the pinned version out from under us.
const API_VERSION_INFO = {
    google: { version: GOOGLE_API_VERSION, released: "2026-04-22", warnAfterMonths: 9 },   // Google sunsets ~12mo after release
    meta:   { version: META_API_VERSION,  released: "2026-02-18", warnAfterMonths: 21 },   // Meta sunsets ~24mo after release
};

// ── Accounts — loaded from accounts.json ─────────────────────────────────────
// Google fields: name, budget, mcc (login-customer-id), nc_budget?, ga4?,
//                budget_schedule? [{from, budget, nc_budget?}], flight_start?, flight_end?,
//                campaign_budgets? [{label, campaigns: [exact names], budget, start?}] — per-campaign client budgets,
//                health? (object of threshold overrides, or false to exclude from health checks),
//                cpv_goal? (number, $ per view — get_google_pacing shows VIDEO-campaign CPV vs goal)
// Meta fields:   name, budget, budget_schedule?, flight_start?, flight_end?, health?
// Both:          campaign_prefix? (string) - pacing counts only campaigns whose name starts with it
//                (shared client accounts where in-house campaigns also spend)
// Both:          inactive? ("<reason>" skips API calls), notes? [{text, added, expires?}]
//                — notes are the shared "known context" every routine reads via
//                manage_accounts action=context, so status lives here, not in prompts.
// Health thresholds default from top-level health_defaults; accounts without a
// health key are checked with defaults, so new clients are monitored automatically.
// Edit via the manage_accounts tool — changes persist to accounts.json.
// NOTE: on Railway the filesystem is ephemeral. With ACCOUNTS_GITHUB_TOKEN set,
// Railway commits note/rule changes to git itself (see accountsSync below);
// everything else is edited on the Mac and committed by hand.
// Tests can point at a frozen fixture so they don't depend on live client config.
const ACCOUNTS_FILE = (process.env.MCP_TEST && process.env.ACCOUNTS_FILE) || path.join(__dirname, "accounts.json");
let GOOGLE_ACCOUNTS = {};
let META_ACCOUNTS = {};
let STACKADAPT_ADVERTISERS = {};
let LINKEDIN_ACCOUNTS = {};
let HEALTH_DEFAULTS = {};
// Top-level routine_rules: [{id, text, applies_to?, added, expires?}] — standing
// instructions every scheduled routine receives via manage_accounts action=context.
let ROUTINE_RULES = [];

const forecastInputs = require("./src/forecast-inputs");
const forecastPolicy = require("./src/pacing-forecast");
const BUILTIN_HEALTH_DEFAULTS = {
    ...forecastPolicy.defaults,
    pacing_tolerance_pct: 5,
    conversion_dry_spell_hours: 72,
    cpa_tolerance_pct: 25,
    roas_tolerance_pct: 20,
    spend_spike_pct: 75,
    spend_drop_pct: -60,
    ctr_degradation_pct: -20,
    ctr_lookback_days: 30,
    quality_score_floor: 5,
    zero_spend_days_threshold: 7,
    budget_exhaustion_is_lost_pct: 20,
    campaign_delivery_drop_pct: -60,
    campaign_underdelivery_pct: 25,
};

// Top-level keys the code actually reads off a google/meta account entry
// (grepped from info.* accesses across the file, incl. manage_accounts'
// add/update field lists and getEffectiveBudget's budget_schedule).
const KNOWN_ACCOUNT_KEYS = new Set([
    "name", "budget", "mcc", "nc_budget", "ga4", "health", "refresh_token_env",
    "flight_start", "flight_end", "budget_schedule", "pacing_steps", "campaign_budgets",
    "page_id", "instagram_account_id", "inactive", "notes", "cpv_goal", "campaign_prefix",
]);

// Per-account health overrides beyond BUILTIN_HEALTH_DEFAULTS that
// run_health_check/getHealthConfig actually read (grepped for `hc.<key>`).
const KNOWN_HEALTH_EXTRA_KEYS = new Set([
    "conversion_type", "cpa_target", "roas_target", "impression_share_floor", "frequency_cap",
]);

// Validate accounts.json shape without ever throwing — the server must still
// boot even if an entry is malformed. Warnings are prefixed "accounts.json:"
// and the entry id so they're greppable in Railway logs.
function validateAccounts(data) {
    const warn = (id, msg) => console.error(`accounts.json: ${id}: ${msg}`);

    if (data.routine_rules !== undefined && (!Array.isArray(data.routine_rules) || data.routine_rules.some(r => !r || typeof r.text !== "string" || !r.id))) {
        warn("routine_rules", "must be an array of {id, text, applies_to?, added, expires?}");
    }

    for (const platform of ["google", "meta"]) {
        for (const [id, info] of Object.entries(data[platform] || {})) {
            if (typeof info.name !== "string" || !info.name) {
                warn(id, `missing or non-string "name"`);
            }
            if (typeof info.budget !== "number") {
                warn(id, `"budget" is not a number (got ${JSON.stringify(info.budget)})`);
            }
            if (platform === "google" && !info.mcc && !info.refresh_token_env) {
                warn(id, `google entry missing "mcc" (standalone accounts need "refresh_token_env")`);
            }
            if (info.cpv_goal !== undefined && !(typeof info.cpv_goal === "number" && info.cpv_goal > 0)) {
                warn(id, `"cpv_goal" must be a positive number of dollars per view (got ${JSON.stringify(info.cpv_goal)})`);
            }
            if (info.health !== undefined && info.health !== false && typeof info.health !== "object") {
                warn(id, `"health" must be false or an object (got ${JSON.stringify(info.health)})`);
            } else if (info.health && typeof info.health === "object") {
                for (const key of Object.keys(info.health)) {
                    if (!(key in BUILTIN_HEALTH_DEFAULTS) && !KNOWN_HEALTH_EXTRA_KEYS.has(key)) {
                        warn(id, `unknown health key "${key}"`);
                    }
                }
            }
            if (info.notes !== undefined && (!Array.isArray(info.notes) || info.notes.some(n => !n || typeof n.text !== "string"))) {
                warn(id, `"notes" must be an array of {text, added, expires?}`);
            }
            for (const key of Object.keys(info)) {
                if (!KNOWN_ACCOUNT_KEYS.has(key)) {
                    warn(id, `unknown top-level key "${key}"`);
                }
            }
        }
    }
}

function loadAccounts() {
    const data = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8"));
    validateAccounts(data);
    GOOGLE_ACCOUNTS        = data.google     || {};
    for (const [cid, info] of Object.entries(GOOGLE_ACCOUNTS)) {
        if (!info.mcc) info.mcc = cid;
    }
    META_ACCOUNTS          = data.meta       || {};
    STACKADAPT_ADVERTISERS = data.stackadapt || {};
    LINKEDIN_ACCOUNTS      = data.linkedin  || {};
    HEALTH_DEFAULTS        = { ...BUILTIN_HEALTH_DEFAULTS, ...(data.health_defaults || {}) };
    ROUTINE_RULES          = Array.isArray(data.routine_rules) ? data.routine_rules : [];
}

function serializeAccounts() {
    const data = { health_defaults: HEALTH_DEFAULTS, routine_rules: ROUTINE_RULES, google: GOOGLE_ACCOUNTS, meta: META_ACCOUNTS, stackadapt: STACKADAPT_ADVERTISERS, linkedin: LINKEDIN_ACCOUNTS };
    return JSON.stringify(data, null, 2) + "\n";
}

function saveAccounts() {
    requestContext.getStore()?.controller.signal.throwIfAborted();
    fs.writeFileSync(ACCOUNTS_FILE, serializeAccounts());
}

// manage_accounts itself: validates args, mutates the in-memory stores and
// calls saveAccounts() on confirm. Returns the tool result.
function manageAccounts(args) {
    let result;
    const action   = args.action || "list";
    const platform = args.platform;
    const confirm  = args.confirm === true;
    const stores   = { google: GOOGLE_ACCOUNTS, meta: META_ACCOUNTS, stackadapt: STACKADAPT_ADVERTISERS, linkedin: LINKEDIN_ACCOUNTS };

    if (args.campaign_budgets?.some(b => b.protected_until != null && !require("./src/mcp/contracts").validDate(b.protected_until)))
        return { error: "protected_until must be a valid YYYY-MM-DD date." };
    if (args.health && typeof args.health === "object") {
        try { forecastPolicy.policy({ ...HEALTH_DEFAULTS, ...args.health }); }
        catch (error) { return { error: error.message }; }
    }
    if (action === "list") {
        result = {
            accounts_file: ACCOUNTS_FILE,
            google:     Object.entries(GOOGLE_ACCOUNTS).map(([id, a]) => ({ id, ...a })),
            meta:       Object.entries(META_ACCOUNTS).map(([id, a]) => ({ id, ...a })),
            stackadapt: Object.entries(STACKADAPT_ADVERTISERS).map(([id, a]) => ({ id, ...a })),
            linkedin:   Object.entries(LINKEDIN_ACCOUNTS).map(([id, a]) => ({ id, ...a })),
        };
    } else if (action === "add_rule" || action === "remove_rule") {
        if (action === "add_rule" && !args.rule) {
            result = { error: "rule (the instruction text) is required for add_rule." };
        } else if (action === "remove_rule" && !ROUTINE_RULES.some(r => r.id === args.rule_id)) {
            result = { error: `rule_id not found.`, rules: ROUTINE_RULES };
        } else {
            let change;
            if (action === "add_rule") {
                const next = Math.max(0, ...ROUTINE_RULES.map(r => parseInt(String(r.id).replace(/\D/g, ""), 10) || 0)) + 1;
                change = { id: `r${next}`, text: args.rule, applies_to: args.applies_to?.length ? args.applies_to : ["all"], added: getDateInfo().today };
                if (args.rule_expires) change.expires = args.rule_expires;
            } else {
                change = ROUTINE_RULES.find(r => r.id === args.rule_id);
            }
            if (!confirm) {
                result = { dry_run: true, message: "DRY RUN — set confirm=true to save", action, rule: change, current_rules: ROUTINE_RULES };
            } else {
                ROUTINE_RULES = action === "add_rule" ? [...ROUTINE_RULES, change] : ROUTINE_RULES.filter(r => r.id !== args.rule_id);
                saveAccounts();
                result = { success: true, action, rule: change, rules: ROUTINE_RULES, note: "Saved to accounts.json. Commit + push to git so Railway picks it up." };
                if (process.env.PORT) result.ephemeral_warning = "⚠️ This server runs on Railway with an ephemeral filesystem — this change will be LOST on the next deploy. Make changes from the Mac (local server) and commit accounts.json to git.";
            }
        }
    } else if (action === "context") {
        result = buildAccountContext(stores, getDateInfo().today, ROUTINE_RULES);
    } else if (!platform || !stores[platform]) {
        result = { error: "platform (google | meta | stackadapt | linkedin) is required for add/update/remove." };
    } else if (!args.id) {
        result = { error: "id is required for add/update/remove." };
    } else {
        const store = stores[platform];
        const id    = platform === "meta" && !args.id.startsWith("act_") ? `act_${args.id}` : args.id;

        if ((action === "add" || action === "update") && args.pacing_steps?.length) {
            const proposed = { ...store[id], ...args };
            if (!["google", "meta"].includes(platform) || proposed.nc_budget || proposed.campaign_budgets?.length)
                return { error: "Pacing steps require a Google or Meta account without separate allocation lines." };
            const first = args.pacing_steps[0].from;
            const month = first.slice(0, 7);
            const last = new Date(Date.parse(month + "-01T00:00:00Z"));
            if (!Number.isFinite(last.getTime())) return { error: "Invalid pacing month." };
            last.setUTCMonth(last.getUTCMonth() + 1, 0);
            if (!!proposed.flight_start !== !!proposed.flight_end) return { error: "Provide both flight dates." };
            try {
                stepPlan(args.pacing_steps, proposed.flight_start || month + "-01",
                    proposed.flight_end || last.toISOString().slice(0, 10), first, getEffectiveBudget(proposed, first).budget, 0);
            } catch (error) { return { error: error.message }; }
        }

        if (action === "add") {
            if (store[id]) {
                result = { error: `${id} already exists (${store[id].name}). Use action=update to modify it.` };
            } else if (!args.name || args.budget == null) {
                result = { error: "name and budget are required for add." };
            } else {
                const entry = { name: args.name, budget: args.budget };
                if (platform === "google") entry.mcc = args.mcc || id;
                for (const f of ["ga4", "nc_budget", "flight_start", "flight_end", "budget_schedule", "pacing_steps", "campaign_budgets", "health", "page_id", "cpv_goal", "campaign_prefix"]) {
                    if (args[f] != null) entry[f] = args[f];
                }
                if (!confirm) {
                    result = { dry_run: true, message: "DRY RUN — set confirm=true to save", platform, id, entry };
                } else {
                    store[id] = entry;
                    saveAccounts();
                    result = { success: true, platform, id, entry, note: "Saved to accounts.json. Commit + push to git so Railway picks it up." };
                    if (process.env.PORT) result.ephemeral_warning = "⚠️ This server runs on Railway with an ephemeral filesystem — this change will be LOST on the next deploy. Make account changes from the Mac (local server) and commit accounts.json to git.";
                }
            }
        } else if (action === "update") {
            if (!store[id]) {
                result = { error: `${id} not found in ${platform} accounts.`, available: Object.entries(store).map(([k, a]) => `${k} (${a.name})`) };
            } else {
                const changes = {};
                for (const f of ["name", "budget", "mcc", "ga4", "nc_budget", "flight_start", "flight_end", "budget_schedule", "pacing_steps", "campaign_budgets", "health", "page_id", "cpv_goal", "campaign_prefix"]) {
                    if (args[f] != null) changes[f] = args[f];
                }
                if (args.inactive != null) changes.inactive = args.inactive || null;
                let noteError = null, removedNotes = null;
                if (args.remove_note?.length) {
                    const sel = selectNotesToRemove(store[id].notes || [], args.remove_note, { clearNotes: args.clear_notes });
                    if (sel.error) noteError = sel;
                    else removedNotes = sel.removed;
                }
                if (!noteError && (args.clear_notes || args.add_note || removedNotes)) {
                    const today = getDateInfo().today;
                    let notes = args.clear_notes ? [] : [...(store[id].notes || [])];
                    if (removedNotes) notes = notes.filter(n => !removedNotes.includes(n));
                    if (args.add_note) notes.push({ text: args.add_note, added: today, expires: args.note_expires || addDays(today, NOTE_DEFAULT_TTL_DAYS) });
                    changes.notes = notes.length ? notes : null;
                }
                if (noteError) {
                    result = noteError;
                } else if (!Object.keys(changes).length) {
                    result = { error: "No fields to update. Provide name, budget, mcc, ga4, nc_budget, flight_start, flight_end, budget_schedule, campaign_budgets, health, page_id, cpv_goal, inactive, add_note, remove_note, or clear_notes." };
                } else if (!confirm) {
                    result = { dry_run: true, message: "DRY RUN — set confirm=true to save", platform, id, current: store[id], changes, ...(removedNotes ? { removing_notes: removedNotes } : {}) };
                } else {
                    Object.assign(store[id], changes);
                    for (const [k, v] of Object.entries(changes)) if (v === null) delete store[id][k];
                    saveAccounts();
                    result = { success: true, platform, id, account: store[id], note: "Saved to accounts.json. Commit + push to git so Railway picks it up." };
                    if (process.env.PORT) result.ephemeral_warning = "⚠️ This server runs on Railway with an ephemeral filesystem — this change will be LOST on the next deploy. Make account changes from the Mac (local server) and commit accounts.json to git.";
                }
            }
        } else if (action === "remove") {
            if (!store[id]) {
                result = { error: `${id} not found in ${platform} accounts.` };
            } else if (!confirm) {
                result = { dry_run: true, message: "DRY RUN — set confirm=true to remove", platform, id, account: store[id] };
            } else {
                const removed = store[id];
                delete store[id];
                saveAccounts();
                result = { success: true, removed: { id, ...removed }, note: "Saved to accounts.json. Commit + push to git so Railway picks it up." };
                if (process.env.PORT) result.ephemeral_warning = "⚠️ This server runs on Railway with an ephemeral filesystem — this change will be LOST on the next deploy. Make account changes from the Mac (local server) and commit accounts.json to git.";
            }
        }
    }
    return result;
}

// remove_note: each entry must equal one note's full text (trimmed). Notes
// have no IDs, so exact text is the identifier; a partial string only returns
// the notes that contain it, to copy from. Every copy of a matched text goes.
function selectNotesToRemove(notes, texts, { clearNotes } = {}) {
    if (clearNotes) return { error: "Use remove_note or clear_notes, not both." };
    const removed = [];
    for (const raw of texts) {
        const want = String(raw).trim();
        const hits = notes.filter(n => String(n.text).trim() === want);
        if (!hits.length) {
            const lower = want.toLowerCase();
            const candidates = notes.filter(n => String(n.text).toLowerCase().includes(lower));
            return {
                error: `remove_note must be a note's full text. No note matches exactly: '${want.slice(0, 80)}'.`,
                ...(candidates.length ? { candidates } : { notes }),
            };
        }
        for (const h of hits) if (!removed.includes(h)) removed.push(h);
    }
    return { removed };
}

// Replace the in-memory accounts with a file fetched from GitHub.
function applyAccountsText(text) {
    fs.writeFileSync(ACCOUNTS_FILE, text);
    loadAccounts();
}

// GitHub sync (Railway): set ACCOUNTS_GITHUB_TOKEN (fine-grained, Contents
// read/write on the repo only) so manage_accounts writes commit straight to git
// and survive deploys. Unset (the Mac), accounts.json is edited in place and
// committed by hand as before.
const accountsSync = createAccountsSync({
    token:  process.env.ACCOUNTS_GITHUB_TOKEN,
    repo:   process.env.ACCOUNTS_GITHUB_REPO || "kaycomminc/kaycomm-mcp",
    branch: process.env.ACCOUNTS_GITHUB_BRANCH || "main",
    fetch:  (url, options) => fetchFn(url, options),
});
const ACCOUNTS_REFRESH_MS = (Number(process.env.ACCOUNTS_REFRESH_MINUTES) || 5) * 60000;

// Pick up accounts.json changes pushed from the Mac. railway.json's
// watchPatterns skip redeploys for accounts.json-only commits, so this is how
// the running server sees them.
function refreshAccountsFromGitHub() {
    return accountsSync.exclusive(async () => {
        const before = accountsSync.sha;
        const { text, sha } = await accountsSync.pull();
        if (sha !== before && text !== serializeAccounts()) {
            applyAccountsText(text);
            console.error(`[accounts-sync] loaded accounts.json ${sha.slice(0, 7)} from GitHub`);
        }
    }).catch(error => console.error("[accounts-sync] refresh failed", { code: error.code || "ACCOUNTS_SYNC_ERROR" }));
}

function describeAccountsChange(args) {
    const action = args.action;
    if (action === "add_rule") return `add routine rule: ${String(args.rule).slice(0, 60)}`;
    if (action === "remove_rule") return `remove routine rule ${args.rule_id}`;
    const store = { google: GOOGLE_ACCOUNTS, meta: META_ACCOUNTS, stackadapt: STACKADAPT_ADVERTISERS, linkedin: LINKEDIN_ACCOUNTS }[args.platform] || {};
    const id = args.platform === "meta" && args.id && !args.id.startsWith("act_") ? `act_${args.id}` : args.id;
    const who = store[id]?.name || id;
    const parts = [];
    if (args.clear_notes) parts.push("clear notes");
    if (args.remove_note?.length) parts.push(`remove ${args.remove_note.length} note${args.remove_note.length > 1 ? "s" : ""}`);
    if (args.add_note) parts.push("add note");
    if (args.page_id) parts.push(`set page_id ${args.page_id}`);
    return `${who}: ${parts.join(" + ") || action} (${args.platform} ${id})`;
}

// Effective health-check thresholds for an account: null = excluded (health: false),
// otherwise health_defaults merged with the account's overrides.
function getHealthConfig(info) {
    if (info.health === false) return null;
    return { ...HEALTH_DEFAULTS, ...(info.health || {}) };
}

// Account notes default to a 30-day life so "known issue" context can't go
// stale silently: once expired, action=context reports it as needing review.
const NOTE_DEFAULT_TTL_DAYS = 30;

function addDays(ymd, days) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().split("T")[0];
}

// Compact, name-grouped snapshot of accounts.json for scheduled routines:
// what's tracked, current budgets, inactive flags, and live/expired notes.
function buildAccountContext(stores, today, rules = []) {
    const byName = {};
    for (const [platform, store] of Object.entries(stores)) {
        for (const [id, info] of Object.entries(store || {})) {
            const entry = byName[info.name] ||= { name: info.name, platforms: [], notes: [], expired_notes: [] };
            const row = { platform, id };
            if (info.budget != null) row.budget = getEffectiveBudget(info, today).budget;
            if (info.flight_start) row.flight = `${info.flight_start} → ${info.flight_end || "?"}`;
            if (info.campaign_budgets?.length) row.campaign_budgets = info.campaign_budgets.map(c => `${c.label}: $${c.budget}/mo`);
            if (info.campaign_prefix) row.campaign_scope = `paces only campaigns starting "${info.campaign_prefix}"`;
            if (info.inactive) row.inactive = typeof info.inactive === "string" ? info.inactive : true;
            if (info.health === false) row.health_check = "excluded";
            entry.platforms.push(row);
            for (const n of info.notes || []) {
                const note = { platform, ...n };
                (n.expires && n.expires < today ? entry.expired_notes : entry.notes).push(note);
            }
        }
    }
    const accounts = Object.values(byName).map(a => {
        if (!a.notes.length) delete a.notes;
        if (!a.expired_notes.length) delete a.expired_notes;
        return a;
    });
    return {
        as_of: today,
        build_sha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.BUILD_SHA || "local",
        how_to_use: "Ground truth for account status. Only accounts listed here are tracked. Treat notes as known context " +
            "(don't re-report them as new). An account without an inactive flag or note is expected to be working — " +
            "report its errors as real. expired_notes need Jason to confirm or clear them; mention them once, briefly. " +
            "routine_rules are Jason's standing instructions: follow every rule whose applies_to is \"all\" or names your routine, " +
            "and let them override conflicting defaults in your own prompt. expired_rules: mention once as needing review, don't follow.",
        routine_rules: rules.filter(r => !(r.expires && r.expires < today)),
        expired_rules: rules.filter(r => r.expires && r.expires < today),
        accounts,
    };
}

loadAccounts();

// ── Write-action audit log ────────────────────────────────────────────────────
// Every confirmed mutation (any tool called with confirm=true) is appended as a
// JSONL entry — a cross-platform record of what the MCP changed and when.
// NOTE: Railway's filesystem resets on deploy, so the local Mac holds the
// authoritative history.
// On Railway, mount a volume and set WRITE_LOG_FILE=/data/write-log.jsonl so
// the audit log survives deploys; unset, it lives next to server.js.
const WRITE_LOG_FILE = process.env.WRITE_LOG_FILE || path.join(__dirname, "write-log.jsonl");

function logWriteAction(tool, args, result) {
    // Allowlist only operational metadata. Never log audience PII, uploaded media,
    // webhook tokens, targeting, creative text, or provider error payloads.
    try {
        const context = requestContext.getStore();
        const entry = {
            ts: new Date().toISOString(), tool,
            request_id: context?.requestId,
            account: args?.account_name || null,
            ok: result?._meta?.status === "success",
            status: result?._meta?.status || "error",
            codes: result?._meta?.errors?.map(e => e.code) || [],
        };
        const allowed = ["action", "platform", "level", "object_id", "campaign_id", "adset_id", "ad_id",
            "budget", "daily_budget", "lifetime_budget", "new_budget", "target_cpa", "target_roas"];
        entry.args = Object.fromEntries(allowed.filter(k => ["string", "number", "boolean"].includes(typeof args?.[k]))
            .map(k => [k, args[k]]));
        fs.appendFileSync(WRITE_LOG_FILE, JSON.stringify(entry) + "\n", { mode: 0o600 });
        fs.chmodSync(WRITE_LOG_FILE, 0o600);
    } catch (error) {
        console.error("[write-audit] log failed", { code: error.code || "AUDIT_LOG_ERROR" });
    }
}
function readWriteLog({ days = 30, account_name, tool, limit = 50 } = {}) {
    if (!fs.existsSync(WRITE_LOG_FILE)) return [];
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const search = account_name ? account_name.toLowerCase() : null;
    const entries = [];
    for (const line of fs.readFileSync(WRITE_LOG_FILE, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch (_) { continue; }
        if (e.ts < cutoff) continue;
        if (tool && e.tool !== tool) continue;
        if (search && !((e.account || e.args?.account_name || e.args?.name || "").toLowerCase().includes(search))) continue;
        entries.push(e);
    }
    return entries.slice(-limit).reverse(); // newest first
}

// Exact name match wins; otherwise a unique substring match. Ambiguous → error.
function resolveAccount(store, search, { confirmed = false } = {}) {
    const s = (search || "").toLowerCase().trim();
    if (!s) return { error: "account_name is required" };
    const entries = Object.entries(store);
    const exact = entries.filter(([, i]) => i.name.toLowerCase() === s);
    if (exact.length === 1) return { match: exact[0] };
    const partial = entries.filter(([, i]) => i.name.toLowerCase().includes(s));
    if (partial.length === 1) {
        if (confirmed) return { error: confirmExactError(search, partial[0][1].name, "account") };
        return { match: partial[0] };
    }
    if (!partial.length) return { error: `No account matching '${search}'` };
    return { error: `Ambiguous account '${search}' matches: ${partial.map(([, i]) => i.name).join(", ")} — use the exact name` };
}

// resolveAccount settles which account a write lands in; this settles which
// object inside it. Same rules, because the failure is the same: `.find()` on a
// substring silently takes the FIRST match, so campaign_name "Brand" against
// "Brand - Search" / "Brand - Shopping" paused whichever Google returned first.
function matchByName(items, getName, search, { confirmed = false, label = "item" } = {}) {
    const s = (search || "").toLowerCase().trim();
    if (!s) return { error: `${label}_name is required` };
    const exact = items.filter(it => (getName(it) || "").toLowerCase().trim() === s);
    if (exact.length === 1) return { item: exact[0] };
    if (exact.length > 1) {
        return { error: `${exact.length} ${label}s are named '${search}' — cannot disambiguate by name.`, candidates: exact.map(getName) };
    }
    const partial = items.filter(it => (getName(it) || "").toLowerCase().includes(s));
    if (partial.length === 0) return { empty: true };
    if (partial.length > 1) {
        return { error: `Ambiguous ${label} '${search}' matches: ${partial.map(getName).join(", ")} — use the exact name`, candidates: partial.map(getName) };
    }
    if (confirmed) return { error: confirmExactError(search, getName(partial[0]), label), candidates: [getName(partial[0])] };
    return { item: partial[0] };
}

// A partial name is fine for finding something; it is not fine for mutating it.
// Without this, one call carrying confirm=true both picks the target by
// substring and changes it, with no preview in between. The dry run echoes the
// full name, so the caller always has the exact string to re-run with.
function confirmExactError(search, actual, label) {
    return `'${search}' partially matches ${label} '${actual}'. A confirmed write needs the exact name — re-run with the full name, or drop confirm to preview.`;
}

// Run fn over items with at most `limit` in flight; preserves order.
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Resolve an account's budget (and nc_budget) for a given date, honoring an
// optional budget_schedule. Schedule entries: [{ from: "YYYY-MM-DD", budget, nc_budget? }]
// The latest entry whose `from` is on or before `today` wins; otherwise the base budget.
function getEffectiveBudget(info, today) {
    let budget    = info.budget;
    let ncBudget  = info.nc_budget;
    let effective = null;
    if (Array.isArray(info.budget_schedule)) {
        const applicable = info.budget_schedule
            .filter(s => s.from <= today)
            .sort((a, b) => a.from.localeCompare(b.from));
        for (const s of applicable) {
            if (s.budget    != null) budget   = s.budget;
            if (s.nc_budget != null) ncBudget = s.nc_budget;
            effective = s.from;
        }
    }
    return { budget, nc_budget: ncBudget, effective_from: effective };
}

const { buildDailyBudgetRec, applySteps, stepPlan } = require("./src/pacing-plan");
const PACING_TOLERANCE_PCT = 5;

function getPacingLabel(spent, budget, dom, dim, tolerancePct = PACING_TOLERANCE_PCT) {
    if (!budget) return { status: "no_cap" };
    if (!dom)    return { status: "NO_COMPLETE_DAYS_YET", note: "First day of the month — no complete days to pace against yet.", remaining: Math.round((budget - spent) * 100) / 100 };
    const expected    = budget * (dom / dim);
    const pctBudget   = Math.round((spent / budget) * 100 * 10) / 10;
    const pctExpected = expected > 0 ? Math.round((spent / expected) * 100 * 10) / 10 : 0;
    const remaining   = Math.round((budget - spent) * 100) / 100;
    const status      = pctExpected >= 100 + tolerancePct ? "OVERPACING" : pctExpected <= 100 - tolerancePct ? "UNDERPACING" : "ON PACE";
    const projected   = Math.round((spent / dom) * dim * 100) / 100;
    return {
        status, pct_budget: pctBudget, pct_expected: pctExpected, remaining,
        projected_month_end: projected,
        projected_vs_budget: Math.round((projected - budget) * 100) / 100,
    };
}

// Pacing for flight-based budgets (fixed start/end dates instead of calendar months)
function getFlightPacing(spent, budget, flightStart, flightEnd, yesterday, tolerancePct = PACING_TOLERANCE_PCT) {
    const day = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
    const totalDays   = day(flightEnd) - day(flightStart) + 1;
    const elapsedDays = Math.max(0, Math.min(totalDays, day(yesterday) - day(flightStart) + 1));
    const remaining   = Math.round((budget - spent) * 100) / 100;
    const base = {
        flight: `${flightStart} → ${flightEnd}`,
        flight_days: totalDays,
        complete_days_elapsed: elapsedDays,
        budget, remaining,
        pct_budget: budget ? Math.round((spent / budget) * 100 * 10) / 10 : null,
    };
    if (elapsedDays <= 0) return { status: "FLIGHT_NOT_STARTED", ...base };
    if (day(yesterday) >= day(flightEnd)) {
        return { status: "FLIGHT_ENDED", ...base, note: spent < budget * 0.95 ? "Flight ended under budget." : "Flight delivered in full." };
    }
    const expected    = budget * (elapsedDays / totalDays);
    const pctExpected = expected > 0 ? Math.round((spent / expected) * 100 * 10) / 10 : 0;
    const daysLeft    = totalDays - elapsedDays;
    const status      = pctExpected >= 100 + tolerancePct ? "OVERPACING" : pctExpected <= 100 - tolerancePct ? "UNDERPACING" : "ON PACE";
    return {
        status, ...base,
        pct_expected: pctExpected,
        days_remaining: daysLeft,
        needed_per_day: daysLeft > 0 ? Math.round((remaining / daysLeft) * 100) / 100 : null,
        projected_flight_end: Math.round((spent / elapsedDays) * totalDays * 100) / 100,
    };
}

function getDateInfo() {
    // All date math pinned to the agency timezone so the local Mac (ET) and
    // Railway (UTC) produce identical reports, and "yesterday" matches the
    // ad platforms' reporting day.
    const TZ = process.env.REPORT_TIMEZONE || "America/New_York";
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
        .format(new Date()); // en-CA → YYYY-MM-DD
    const [y, m, d] = today.split("-").map(Number);
    const yday = new Date(Date.UTC(y, m - 1, d - 1));
    const fmt  = dt => dt.toISOString().split("T")[0];
    return {
        today,
        yesterday:   fmt(yday),
        month_start: `${y}-${String(m).padStart(2, "0")}-01`,
        dom:         d,                                  // actual calendar day (for display)
        // Complete days elapsed this month. On the 1st, yesterday belongs to the
        // previous month — 0 complete days, not yesterday's date (which would be 28-31).
        pace_dom:    d === 1 ? 0 : yday.getUTCDate(),
        dim:         new Date(Date.UTC(y, m, 0)).getUTCDate(),
    };
}

// Retry helper for read-only fetches: transient 429/5xx and network-level
// failures get retried with exponential backoff + jitter. Never use this for
// mutation calls (googleAds:mutate, metaPost, /copies) — a double-fire on a
// write is worse than a failure, and those callers surface errors directly.
async function fetchWithRetry(url, opts, tries = 3) {
    for (let i = 0; ; i++) {
        try {
            const resp = await fetchFn(url, opts);
            if ((resp.status === 429 || resp.status >= 500) && i < tries - 1) {
                await new Promise(r => setTimeout(r, (2 ** i) * 1000 + Math.random() * 250));
                continue;
            }
            return resp;
        } catch (e) {           // network-level failure
            requestContext.getStore()?.controller.signal.throwIfAborted();
            if (i >= tries - 1) throw e;
            await new Promise(r => setTimeout(r, (2 ** i) * 1000 + Math.random() * 250));
        }
    }
}

// ── Google Auth ───────────────────────────────────────────────────────────────
const _googleTokenCache = {};

function getRefreshTokenForAccount(customerId) {
    const info = GOOGLE_ACCOUNTS[customerId];
    if (info?.refresh_token_env) return process.env[info.refresh_token_env] || null;
    return GOOGLE_REFRESH_TOKEN;
}

async function getGoogleAccessToken(customerId) {
    const refreshToken = customerId ? getRefreshTokenForAccount(customerId) : GOOGLE_REFRESH_TOKEN;
    const cacheKey = refreshToken || "__default__";
    const cached = _googleTokenCache[cacheKey];
    if (cached && Date.now() < cached.expiry) return { token: cached.token, error: null };
    const resp = await fetchWithRetry("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
            refresh_token: refreshToken, grant_type: "refresh_token",
        }),
    });
    const data = await resp.json();
    if (!data.access_token) return { token: null, error: data.error_description || JSON.stringify(data) };
    _googleTokenCache[cacheKey] = { token: data.access_token, expiry: Date.now() + (data.expires_in - 60) * 1000 };
    return { token: data.access_token, error: null };
}

// Google Drive (drive.readonly) for creative intake — a separate refresh token
// so the Ads token's scopes stay untouched. Mint with:
//   node get-refresh-token.js GOOGLE_DRIVE_REFRESH_TOKEN --drive
async function getDriveAccessToken() {
    const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
    if (!refreshToken) return { token: null, error: "GOOGLE_DRIVE_REFRESH_TOKEN is not set" };
    const cached = _googleTokenCache[refreshToken];
    if (cached && Date.now() < cached.expiry) return { token: cached.token, error: null };
    const resp = await fetchWithRetry("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
            refresh_token: refreshToken, grant_type: "refresh_token",
        }),
    });
    const data = await resp.json();
    if (!data.access_token) return { token: null, error: data.error_description || JSON.stringify(data) };
    _googleTokenCache[refreshToken] = { token: data.access_token, expiry: Date.now() + (data.expires_in - 60) * 1000 };
    return { token: data.access_token, error: null };
}
const driveCreative = require("./src/drive-creative");
const driveClient = driveCreative.createDriveClient({ fetch: (...a) => fetchFn(...a), getToken: getDriveAccessToken });

// Expand Drive inputs (a folder link, or file share links when Drive auth is
// configured) into private-download entries. Other entries pass through.
// filters: { match: substring on folder/name, aspects: ["1:1", ...] }
async function expandDriveInputs({ folder, files = [], match, aspects, recursive = true }) {
    const out = [];
    const errors = [];
    const hasDriveAuth = !!process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
    const keep = f => (!match || `${f.folder}/${f.name}`.toLowerCase().includes(String(match).toLowerCase()))
        && (!aspects?.length || aspects.includes(f.fit.aspect));
    if (folder) {
        const link = driveCreative.parseDriveLink(folder);
        if (!link || link.kind === "file") {
            errors.push({ source: folder, error: "folder must be a Google Drive folder link or folder ID" });
        } else {
            try {
                const listed = await driveClient.listMedia(link.id, { recursive });
                for (const f of listed.files.filter(keep)) out.push({ drive_file: f, source: `drive:${f.folder ? f.folder + "/" : ""}${f.name}` });
                if (!out.length) errors.push({ source: folder, error: `No matching images/videos in folder (${listed.files.length} media file(s) before filters)` });
            } catch (e) { errors.push({ source: folder, error: e.message }); }
        }
    }
    for (const f of files) {
        const link = hasDriveAuth && f.source ? driveCreative.parseDriveLink(f.source) : null;
        if (link && link.kind !== "unknown") {
            if (link.kind === "folder") {
                const nested = await expandDriveInputs({ folder: f.source, match, aspects, recursive });
                out.push(...nested.entries); errors.push(...nested.errors);
            } else {
                try {
                    const meta = driveCreative.describeFile(await driveClient.getFile(link.id), "");
                    out.push({ drive_file: meta, source: f.source, name: f.name });
                } catch (_) {
                    // Not reachable privately (auth issue, or not shared with the Drive
                    // account) — fall back to the public share-link download.
                    out.push(f);
                }
            }
        } else {
            out.push(f);
        }
    }
    return { entries: out, errors };
}

// ── Google Ads API ────────────────────────────────────────────────────────────
// Google Ads buries the real failure (error code + field path) in
// error.details[].errors[]; the top-level message is just "Request contains an
// invalid argument." Flatten the detail errors into the message and log the
// full error body so it's visible in Railway logs.
function googleAdsError(data) {
    const detailErrors = (data?.error?.details || []).flatMap(d => d.errors || []);
    if (!detailErrors.length) return data?.error?.message || JSON.stringify(data);
    console.error("Google Ads API error:", JSON.stringify(data.error));
    return detailErrors.map(e => {
        const code = e.errorCode ? Object.values(e.errorCode)[0] : "UNKNOWN";
        const path = (e.location?.fieldPathElements || [])
            .map(p => p.fieldName + (p.index != null ? `[${p.index}]` : ""))
            .join(".");
        const pv = e.details?.policyViolationDetails;
        const policy = pv
            ? ` [policy: ${pv.externalPolicyName || pv.key?.policyName}; text: "${pv.key?.violatingText ?? ""}"; ${pv.isExemptible ? "exemptible" : "not exemptible"}]`
            : "";
        return `${code}: ${e.message}${policy}${path ? ` (at ${path})` : ""}`;
    }).join("; ");
}

async function googleSearch(token, customerId, mccId, query) {
    const results = [];
    let pageToken = null;
    do {
        const resp = await fetchWithRetry(
            `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:search`,
            {
                method: "POST",
                headers: {
                    "Authorization":       `Bearer ${token}`,
                    "developer-token":     GOOGLE_DEVELOPER_TOKEN,
                    "login-customer-id":   mccId,
                    "Content-Type":        "application/json",
                },
                body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
            }
        );
        const data = await resp.json();
        if (!resp.ok) throw new Error(googleAdsError(data));
        results.push(...(data.results || []));
        pageToken = data.nextPageToken || null;
    } while (pageToken);
    return results;
}

// campaign_prefix scope: an account entry with `campaign_prefix` (e.g. "V9 - ")
// paces only campaigns whose name starts with it — for shared client accounts
// where the client's in-house campaigns spend alongside ours.
const inCampaignScope = (name, prefix) => !prefix || String(name || "").startsWith(prefix);

async function fetchGoogleMTD(token, customerId, mccId, monthStart, yesterday, prefix = null) {
    // Pull spend from 1st of month through yesterday (complete days only — excludes today's partial data)
    try {
        const rows = await googleSearch(token, customerId, mccId,
            `SELECT campaign.name, metrics.cost_micros FROM campaign WHERE segments.date BETWEEN '${monthStart}' AND '${yesterday}'`);
        const micros = rows.filter(r => inCampaignScope(r?.campaign?.name, prefix))
            .reduce((sum, r) => sum + parseInt(r?.metrics?.costMicros || 0), 0);
        return { spend: micros / 1_000_000, error: null };
    } catch (e) {
        return { spend: null, error: e.message };
    }
}

async function fetchGoogleMTDbyNC(token, customerId, mccId, monthStart, yesterday) {
    // Returns { nc, other } where nc = NC-tagged campaigns (no PMax), other = everything else incl PMax
    try {
        const rows = await googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.advertising_channel_type, metrics.cost_micros
            FROM campaign WHERE segments.date BETWEEN '${monthStart}' AND '${yesterday}'`);
        let nc = 0, other = 0;
        for (const row of rows) {
            const micros  = parseInt(row.metrics?.costMicros || 0);
            const isPmax  = row.campaign?.advertisingChannelType === "PERFORMANCE_MAX";
            const isNC    = row.campaign?.name?.toUpperCase().includes("NC") && !isPmax;
            if (isNC) nc += micros; else other += micros;
        }
        return { nc: nc / 1_000_000, other: other / 1_000_000, error: null };
    } catch (e) {
        return { nc: null, other: null, error: e.message };
    }
}

// An ENABLED campaign can still be unable to serve: Google marks it ENDED once
// its end date passes (the UI shows "Ended", the API still says ENABLED).
// Treat either signal as ended so budget and list tools don't report it live.
function isGoogleCampaignEnded(campaign, today = getDateInfo().today) {
    if (!campaign) return false;
    if (campaign.servingStatus === "ENDED") return true;
    const end = campaign.endDateTime || campaign.endDate;
    return !!(end && String(end).slice(0, 10) < today);
}

// Sum of enabled campaigns' daily budgets, deduped by budget resource so shared
// budgets count once. NC split follows the same rule as fetchGoogleMTDbyNC.
async function fetchGoogleDailyBudgets(token, customerId, mccId, prefix = null, state = {}) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time,
               campaign.serving_status, campaign_budget.resource_name, campaign_budget.amount_micros
        FROM campaign
        WHERE campaign.status = 'ENABLED'`);
    state.resources = rows;
    // An ENABLED campaign whose end date has passed can't spend, so its budget
    // must not count toward the daily total.
    const today = getDateInfo().today;
    const seen = new Set();
    let total = 0, nc = 0, campaigns = 0;
    for (const row of rows) {
        if (isGoogleCampaignEnded(row.campaign, today)) continue;
        if (row.campaign?.startDateTime?.slice(0, 10) > today) continue;
        if (!inCampaignScope(row.campaign?.name, prefix)) continue;
        campaigns++;
        const res = row.campaignBudget?.resourceName;
        if (res && seen.has(res)) continue;
        if (res) seen.add(res);
        const amt = parseInt(row.campaignBudget?.amountMicros || 0) / 1_000_000;
        total += amt;
        const isPmax = row.campaign?.advertisingChannelType === "PERFORMANCE_MAX";
        if (row.campaign?.name?.toUpperCase().includes("NC") && !isPmax) nc += amt;
    }
    return { total, nc, other: total - nc, enabled_campaigns: campaigns };
}

// ── Meta API ──────────────────────────────────────────────────────────────────
async function fetchMetaMTD(accountId, monthStart, yesterday, prefix = null) {
    // Pull spend from 1st of month through yesterday (complete days only)
    if (prefix) {
        try {
            const rows = await metaGetAll(`${accountId}/insights`, {
                fields: "campaign_name,spend", level: "campaign", limit: 500,
                time_range: JSON.stringify({ since: monthStart, until: yesterday }),
            });
            const spend = rows.filter(r => inCampaignScope(r.campaign_name, prefix))
                .reduce((sum, r) => sum + parseFloat(r.spend || 0), 0);
            return { spend, error: null };
        } catch (e) {
            return { spend: null, error: e.message };
        }
    }
    const params = new URLSearchParams({
        access_token: META_ACCESS_TOKEN,
        fields: "spend",
        time_range: JSON.stringify({ since: monthStart, until: yesterday }),
        level: "account",
    });
    const resp = await fetchWithRetry(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?${params}`);
    const data = await resp.json();
    if (data.error) return { spend: null, error: data.error.message };
    const spend = data.data?.length ? parseFloat(data.data[0].spend || 0) : 0;
    return { spend, error: null };
}

// Lifetime budget as a per-day figure: what is left of it, spread over the days
// left in its schedule (today included). Returns null when it can't be worked
// out (no end date), so the caller keeps the lifetime budget flagged instead.
function metaLifetimeDailyEquivalent(lifetimeBudgetCents, lifetimeSpend, end, now = Date.now()) {
    if (!end) return null;
    const endMs = new Date(end).getTime();
    if (!Number.isFinite(endMs)) return null;
    const daysLeft = Math.max(1, Math.ceil((endMs - now) / 86400000));
    const left = parseInt(lifetimeBudgetCents) / 100 - (parseFloat(lifetimeSpend) || 0);
    return Math.max(0, left) / daysLeft;
}

// Sum of active daily budgets across campaigns (CBO) and ad sets (ABO).
// effective_status filters out anything paused directly or via its parent.
// Lifetime budgets are converted to a daily equivalent (remaining lifetime
// budget / days left) and counted too, so an account running on lifetime
// budgets doesn't read as $0/day. `lifetime_converted` is false when any of
// them couldn't be converted; callers then keep the reduced-confidence wording.
async function fetchMetaDailyBudgets(accountId, prefix = null) {
    const [camps, adsets] = await Promise.all([
        // metaGetAll follows Graph's paging.next cursor. A single metaGet here
        // silently dropped campaigns/ad sets after the first page and could
        // turn an under-counted current budget into a misleading RAISE.
        metaGetAll(`${accountId}/campaigns`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,stop_time", limit: 200 }),
        metaGetAll(`${accountId}/adsets`,    { fields: "id,campaign_id,effective_status,daily_budget,lifetime_budget,end_time", limit: 500 }),
    ]);
    let daily = 0;
    const lifetime = [];
    const campHasBudget = new Set();
    // Out-of-scope campaigns (campaign_prefix) and their ad sets are skipped.
    const outOfScope = new Set(camps.filter(c => !inCampaignScope(c.name, prefix)).map(c => c.id));
    for (const c of camps) {
        if (outOfScope.has(c.id)) continue;
        if (c.effective_status !== "ACTIVE" || metaEnded(c.stop_time)) continue;
        if (Number(c.daily_budget) > 0)    { daily += parseInt(c.daily_budget) / 100; campHasBudget.add(c.id); }
        if (Number(c.lifetime_budget) > 0) { lifetime.push({ id: c.id, budget: c.lifetime_budget, end: c.stop_time }); campHasBudget.add(c.id); }
    }
    for (const s of adsets) {
        if (s.effective_status !== "ACTIVE" || metaEnded(s.end_time)) continue;
        if (campHasBudget.has(s.campaign_id) || outOfScope.has(s.campaign_id)) continue;
        // With a prefix, an ad set whose campaign wasn't returned can't be scoped — skip it.
        if (prefix && !camps.some(c => c.id === s.campaign_id)) continue;
        if (Number(s.daily_budget) > 0)    daily += parseInt(s.daily_budget) / 100;
        if (Number(s.lifetime_budget) > 0) lifetime.push({ id: s.id, budget: s.lifetime_budget, end: s.end_time });
    }
    // Lifetime spend is a separate, best-effort read: only for the few lifetime
    // items, and a failure falls back to the reduced-confidence flag instead of
    // failing the whole budget read.
    const equivalents = await Promise.all(lifetime.map(async item => {
        if (!item.end) return null;
        try {
            const r = await metaGet(`${item.id}/insights`, { date_preset: "maximum", fields: "spend" });
            return metaLifetimeDailyEquivalent(item.budget, r.data?.[0]?.spend ?? 0, item.end);
        } catch (_) { return null; }
    }));
    const hasLifetime = lifetime.length > 0;
    const converted = hasLifetime && equivalents.every(Number.isFinite);
    const lifetimeDaily = converted ? equivalents.reduce((sum, eq) => sum + eq, 0) : 0;
    // Only return a recommendation input after both complete paginated reads
    // succeeded. Callers catch a rejected fetch and omit daily_budget, so a
    // failed/incomplete budget read can never recommend raising spend.
    return {
        total: daily + lifetimeDaily,
        daily_total: daily,
        lifetime_daily_equivalent: Math.round(lifetimeDaily * 100) / 100,
        has_lifetime_budgets: hasLifetime,
        lifetime_converted: converted,
        complete: true,
    };
}

// ── Row builders ──────────────────────────────────────────────────────────────
// On the 1st of the month (or before a flight starts) the spend window is
// empty — monthStart > yesterday. Meta and StackAdapt reject inverted date
// ranges, and the spend is definitionally $0, so skip the fetch entirely.
const emptyWindow = (start, end) => start > end;

// All accounts are fetched in parallel; each row also carries a daily_budget
// block comparing enabled campaigns' daily budgets to the per-day spend needed
// to land on budget (the actionable lever for pacing fixes).
// An account we can no longer reach (cancelled, or access revoked at the MCC)
// returns an error row on every pacing call. Two permanent errors train you to
// skim past error rows — exactly when a NEW failure needs to stand out. Marking
// one `"inactive": "<reason>"` in accounts.json skips the API call and reports
// it separately, with its budget, so nothing silently leaves the roster.
function skippedRow(info) {
    return {
        account: info.name,
        skipped: true,
        budget: info.budget,
        reason: typeof info.inactive === "string" ? info.inactive : "marked inactive in accounts.json",
    };
}

// Splits builder output into live rows and skipped ones. A row carrying `error`
// is still live — a real failure must not be filed away as an expected skip.
function partitionSkipped(rows) {
    return {
        active:  rows.filter(r => !r.skipped),
        skipped: rows.filter(r => r.skipped),
    };
}

function reportingPeriod(info, monthStart, yesterday) {
    if (info.flight_start && info.flight_end) {
        return {
            type: "flight",
            start_date: info.flight_start,
            end_date: info.flight_end,
            spend_through: yesterday < info.flight_end ? yesterday : info.flight_end,
        };
    }
    return { type: "month_to_date", start_date: monthStart, end_date: yesterday };
}

function budgetFetchState(fetcher) {
    return fetcher()
        .then(budgets => ({ budgets }))
        .catch(error => ({
            budgetError: { error: error.message || String(error), code: "BUDGET_FETCH_FAILED" },
        }));
}

// Per-campaign budget lines inside one account (e.g. a client asks for "$300 on
// Downtown catering"). Entries: [{label, campaigns: [exact names], budget, start?}].
// Names match exactly (case-insensitive) — never substring, so a similar name
// can't silently join a group. `start` prorates the first month: a $300 line
// starting Oct 6 is paced against $300 × 26/31 over the days it has existed.
// Resolve each campaign's effective conversion goals. A campaign either follows
// the account defaults (goal_config_level CUSTOMER), sets its own category/origin
// goals (CAMPAIGN), or uses a custom conversion goal (explicit action list).
// For category goals, an action counts when its (category, origin) pair is
// biddable for the campaign AND the action is primary_for_goal.
async function fetchConversionGoals(token, customerId, mccId, campaignFilter) {
    const [configs, campGoals, acctGoals, customGoals, actions] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.status, conversion_goal_campaign_config.goal_config_level,
                   conversion_goal_campaign_config.custom_conversion_goal
            FROM conversion_goal_campaign_config WHERE campaign.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign_conversion_goal.category, campaign_conversion_goal.origin,
                   campaign_conversion_goal.biddable
            FROM campaign_conversion_goal WHERE campaign.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT customer_conversion_goal.category, customer_conversion_goal.origin, customer_conversion_goal.biddable
            FROM customer_conversion_goal`),
        googleSearch(token, customerId, mccId, `
            SELECT custom_conversion_goal.resource_name, custom_conversion_goal.name,
                   custom_conversion_goal.conversion_actions, custom_conversion_goal.status
            FROM custom_conversion_goal`),
        googleSearch(token, customerId, mccId, `
            SELECT conversion_action.resource_name, conversion_action.name, conversion_action.category,
                   conversion_action.origin, conversion_action.primary_for_goal, conversion_action.status
            FROM conversion_action WHERE conversion_action.status = 'ENABLED'`),
    ]);
    const actionList = actions.map(r => r.conversionAction);
    const actionByRes = Object.fromEntries(actionList.map(a => [a.resourceName, a]));
    const customByRes = Object.fromEntries(customGoals.map(r => [r.customConversionGoal.resourceName, r.customConversionGoal]));
    const pair = g => `${g.category}|${g.origin}`;
    const actionsFor = pairs => actionList
        .filter(a => a.primaryForGoal && pairs.has(`${a.category}|${a.origin}`))
        .map(a => a.name).sort();

    const biddableByCampaign = {};
    for (const r of campGoals) {
        if (!r.campaignConversionGoal.biddable) continue;
        (biddableByCampaign[r.campaign.name] ||= new Set()).add(pair(r.campaignConversionGoal));
    }
    const acctPairs = new Set(acctGoals.filter(r => r.customerConversionGoal.biddable).map(r => pair(r.customerConversionGoal)));
    const filter = (campaignFilter || "").toLowerCase();

    const campaigns = configs
        .filter(r => !filter || r.campaign.name.toLowerCase().includes(filter))
        .map(r => {
            const cfg = r.conversionGoalCampaignConfig || {};
            const out = { campaign: r.campaign.name, status: r.campaign.status, goal_level: cfg.goalConfigLevel };
            const custom = cfg.customConversionGoal && customByRes[cfg.customConversionGoal];
            if (custom) {
                out.goal_source = `custom goal: ${custom.name}`;
                out.counted_actions = (custom.conversionActions || []).map(res => actionByRes[res]?.name || res).sort();
            } else {
                const pairs = biddableByCampaign[r.campaign.name] || new Set();
                out.goal_source = cfg.goalConfigLevel === "CAMPAIGN" ? "campaign-specific goals" : "account default goals";
                out.goal_categories = [...pairs].map(p => p.split("|")[0]).sort();
                out.counted_actions = actionsFor(pairs);
            }
            return out;
        })
        .sort((a, b) => a.campaign.localeCompare(b.campaign));

    return {
        account_default_actions: actionsFor(acctPairs),
        custom_goals: customGoals.map(r => ({
            name: r.customConversionGoal.name, status: r.customConversionGoal.status,
            actions: (r.customConversionGoal.conversionActions || []).map(res => actionByRes[res]?.name || res).sort(),
        })),
        campaigns,
    };
}

async function copyConversionGoals(token, customerId, mccId, targetName, sourceName, confirm) {
    const esc = n => n.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const [configs, goals] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, conversion_goal_campaign_config.resource_name,
                   conversion_goal_campaign_config.goal_config_level, conversion_goal_campaign_config.custom_conversion_goal
            FROM conversion_goal_campaign_config
            WHERE campaign.name IN ('${esc(targetName)}', '${esc(sourceName)}') AND campaign.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign_conversion_goal.resource_name, campaign_conversion_goal.category,
                   campaign_conversion_goal.origin, campaign_conversion_goal.biddable
            FROM campaign_conversion_goal
            WHERE campaign.name IN ('${esc(targetName)}', '${esc(sourceName)}') AND campaign.status != 'REMOVED'`),
    ]);
    const cfgOf = n => configs.filter(r => r.campaign.name === n);
    if (cfgOf(targetName).length !== 1) return { error: `Expected exactly one campaign named '${targetName}', found ${cfgOf(targetName).length}` };
    if (cfgOf(sourceName).length !== 1) return { error: `Expected exactly one campaign named '${sourceName}', found ${cfgOf(sourceName).length}` };
    const src = cfgOf(sourceName)[0].conversionGoalCampaignConfig;
    const dst = cfgOf(targetName)[0].conversionGoalCampaignConfig;

    const key = g => `${g.category}|${g.origin}`;
    const srcBiddable = new Map(goals.filter(r => r.campaign.name === sourceName).map(r => [key(r.campaignConversionGoal), !!r.campaignConversionGoal.biddable]));
    const goalOps = [], goalChanges = [];
    for (const r of goals.filter(r => r.campaign.name === targetName)) {
        const g = r.campaignConversionGoal;
        const want = srcBiddable.get(key(g)) ?? false;
        if (!!g.biddable === want) continue;
        goalChanges.push({ category: g.category, origin: g.origin, biddable: want });
        goalOps.push({ campaignConversionGoalOperation: { update: { resourceName: g.resourceName, biddable: want }, updateMask: "biddable" } });
    }
    const cfgUpdate = { resourceName: dst.resourceName, goalConfigLevel: src.goalConfigLevel };
    const mask = ["goal_config_level"];
    if (src.customConversionGoal || dst.customConversionGoal) {
        cfgUpdate.customConversionGoal = src.customConversionGoal || null;
        mask.push("custom_conversion_goal");
    }
    const ops = [{ conversionGoalCampaignConfigOperation: { update: cfgUpdate, updateMask: mask.join(",") } }, ...goalOps];

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({ mutateOperations: ops, validateOnly: !confirm }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    const summary = {
        campaign: targetName, copied_from: sourceName,
        goal_level: `${dst.goalConfigLevel} → ${src.goalConfigLevel}`,
        custom_goal: src.customConversionGoal || dst.customConversionGoal ? `${dst.customConversionGoal || "none"} → ${src.customConversionGoal || "none"}` : undefined,
        category_goal_changes: goalChanges,
    };
    return confirm ? { success: true, ...summary } : { dry_run: true, validation: "PASSES", message: "DRY RUN — set confirm=true to apply", ...summary };
}

async function updateCustomConversionGoal(token, customerId, mccId, goalName, addNames, removeNames, confirm) {
    if (!addNames.length && !removeNames.length) return { error: "Provide add_actions and/or remove_actions." };
    const [goals, actions] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT custom_conversion_goal.resource_name, custom_conversion_goal.name, custom_conversion_goal.conversion_actions
            FROM custom_conversion_goal WHERE custom_conversion_goal.status = 'ENABLED'`),
        googleSearch(token, customerId, mccId, `
            SELECT conversion_action.resource_name, conversion_action.name
            FROM conversion_action WHERE conversion_action.status = 'ENABLED'`),
    ]);
    const goal = goals.map(r => r.customConversionGoal).filter(g => g.name === goalName);
    if (goal.length !== 1) return { error: `Expected one enabled custom goal named '${goalName}', found ${goal.length}`, available: goals.map(r => r.customConversionGoal.name) };
    const resByName = Object.fromEntries(actions.map(r => [r.conversionAction.name, r.conversionAction.resourceName]));
    const nameByRes = Object.fromEntries(actions.map(r => [r.conversionAction.resourceName, r.conversionAction.name]));
    const unknown = [...addNames, ...removeNames].filter(n => !resByName[n]);
    if (unknown.length) return { error: `Unknown conversion action(s): ${unknown.join(", ")}` };

    const before = goal[0].conversionActions || [];
    const removeRes = new Set(removeNames.map(n => resByName[n]));
    const after = [...new Set([...before.filter(r => !removeRes.has(r)), ...addNames.map(n => resByName[n])])];
    const names = list => list.map(r => nameByRes[r] || r).sort();
    if (after.length === before.length && after.every(r => before.includes(r))) return { message: "No change — goal already has these actions.", actions: names(before) };

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{ customConversionGoalOperation: {
                    update: { resourceName: goal[0].resourceName, conversionActions: after },
                    updateMask: "conversion_actions",
                } }],
                validateOnly: !confirm,
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    const summary = { goal: goalName, before: names(before), after: names(after) };
    return confirm ? { success: true, ...summary } : { dry_run: true, validation: "PASSES", message: "DRY RUN — set confirm=true to apply", ...summary };
}

async function fetchGoogleCampaignLines(token, customerId, mccId, monthStart, yesterday) {
    const [spendRows, campRows] = await Promise.all([
        emptyWindow(monthStart, yesterday) ? [] : googleSearch(token, customerId, mccId, `
            SELECT campaign.name, metrics.cost_micros
            FROM campaign WHERE segments.date BETWEEN '${monthStart}' AND '${yesterday}'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.status, campaign.serving_status, campaign.end_date_time,
                   campaign_budget.amount_micros
            FROM campaign WHERE campaign.status != 'REMOVED'`),
    ]);
    const today = getDateInfo().today;
    const spend = {}, daily = {}, status = {};
    for (const r of spendRows) {
        const k = r.campaign.name.toLowerCase();
        spend[k] = (spend[k] || 0) + parseInt(r.metrics?.costMicros || 0) / 1_000_000;
    }
    for (const r of campRows) {
        const k = r.campaign.name.toLowerCase();
        status[k] = r.campaign.status;
        const live = r.campaign.status === "ENABLED" && !isGoogleCampaignEnded(r.campaign, today);
        daily[k] = live ? parseInt(r.campaignBudget?.amountMicros || 0) / 1_000_000 : 0;
    }
    return { spend, daily, status };
}

function buildCampaignBudgetLines(items, data, monthStart, paceDom, dim, tolerance) {
    const monthEnd = `${monthStart.slice(0, 8)}${String(dim).padStart(2, "0")}`;
    return items.map(item => {
        const keys    = (item.campaigns || []).map(n => n.toLowerCase());
        const missing = (item.campaigns || []).filter(n => !(n.toLowerCase() in data.status));
        const spend   = Math.round(keys.reduce((s, k) => s + (data.spend[k] || 0), 0) * 100) / 100;
        const current = keys.reduce((s, k) => s + (data.daily[k] || 0), 0);
        const line = { label: item.label, campaigns: item.campaigns, monthly_budget: item.budget, mtd_spend: spend };
        if (item.protected_until) line.protected_until = item.protected_until;
        if (missing.length) line.missing_campaigns = missing;
        if (item.start && item.start > monthEnd) return { ...line, status: "NOT_STARTED", start: item.start };

        const startDom   = item.start && item.start > monthStart ? +item.start.slice(8, 10) : 1;
        const activeDays = dim - startDom + 1;
        const elapsed    = Math.max(0, paceDom - startDom + 1);
        const budget     = Math.round(item.budget * activeDays / dim * 100) / 100;
        if (startDom > 1) { line.start = item.start; line.prorated_budget = budget; }
        Object.assign(line, elapsed
            ? getPacingLabel(spend, budget, elapsed, activeDays, tolerance)
            : { status: "NO_COMPLETE_DAYS_YET", remaining: Math.round((budget - spend) * 100) / 100 });
        const rec = buildDailyBudgetRec(current, budget - spend, dim - Math.max(paceDom, startDom - 1), tolerance);
        if (rec) line.daily_budget = rec;
        return line;
    });
}

async function attachCampaignBudgets(row, info, token, cid, monthStart, yesterday, paceDom, dim, tolerance) {
    if (!Array.isArray(info.campaign_budgets) || !info.campaign_budgets.length) return row;
    try {
        const data = await fetchGoogleCampaignLines(token, cid, info.mcc, monthStart, yesterday);
        row.campaign_budgets = buildCampaignBudgetLines(info.campaign_budgets, data, monthStart, paceDom, dim, tolerance);
    } catch (e) {
        row.campaign_budgets_error = e.message || String(e);
    }
    return row;
}

function withReportingPeriod(row, info, monthStart, yesterday) {
    return { ...row, period: reportingPeriod(info, monthStart, yesterday) };
}

function selectDetailAccounts(search) {
    const stores = [
        ["Meta", META_ACCOUNTS], ["Google", GOOGLE_ACCOUNTS],
        ["StackAdapt", STACKADAPT_ADVERTISERS], ["LinkedIn", LINKEDIN_ACCOUNTS],
    ];
    const normalized = String(search || "").trim().toLowerCase();
    if (!normalized) return { error: "account_name is required" };

    // Resolve the client name globally first. If one platform has an exact
    // client name, do not mix it with partial matches from another platform.
    const exact = stores.flatMap(([platform, store]) => Object.entries(store)
        .filter(([, info]) => info.name.toLowerCase().trim() === normalized)
        .map(match => ({ platform, match })));
    if (exact.length) {
        const selected = {};
        for (const { platform, match } of exact) {
            if (selected[platform]) return { error: `Ambiguous account '${search}' matches multiple ${platform} entries` };
            selected[platform] = match;
        }
        return { selected };
    }

    const selected = {};
    for (const [platform, store] of stores) {
        const resolved = resolveAccount(store, search);
        if (resolved.match) selected[platform] = resolved.match;
        else if (resolved.error?.startsWith("Ambiguous")) return { error: resolved.error };
    }
    return { selected };
}

function forecastDates(today) {
    return Array.from({ length: 8 }, (_, i) => addDays(today, -i));
}

async function attachForecast(row, info, today, dim, read) {
    if (!forecastInputs.eligible(row, info, today)) return row;
    try {
        const dates = forecastDates(today);
        const data = await read(dates[7]);
        if (getDateInfo().today !== today) throw new Error("Reporting day changed. Refresh pacing.");
        return forecastInputs.attach(row, info, dates, dim, getHealthConfig(info) || {}, data);
    } catch (error) {
        row.forecast_error = error.message;
        for (const { target } of forecastInputs.groups(row)) {
            delete target.forecast;
            if (target.daily_budget?.recommended_daily_budget != null) {
                Object.assign(target.daily_budget, { recommended_daily_budget: null, action: "REVIEW_DATA",
                    recommendation: "REVIEW_DATA — Refresh intraday spend before adjusting funding." });
            }
        }
        return row;
    }
}

async function readGoogleForecast(token, cid, info, start, today, resources) {
    const query = q => googleSearch(token, cid, info.mcc, q);
    const [daily, events] = await Promise.all([
        query(`SELECT segments.date, campaign.name, campaign.advertising_channel_type, metrics.cost_micros
               FROM campaign WHERE segments.date BETWEEN '${start}' AND '${today}'`),
        resources?.length ? query(`SELECT change_event.change_date_time, change_event.change_resource_name,
            change_event.change_resource_type, change_event.resource_change_operation, change_event.changed_fields,
            change_event.old_resource, change_event.new_resource FROM change_event
            WHERE change_event.change_date_time BETWEEN '${start} 00:00:00' AND '${today} 23:59:59'
            AND change_event.change_resource_type IN ('CAMPAIGN_BUDGET', 'CAMPAIGN')
            ORDER BY change_event.change_date_time DESC LIMIT 10000`).catch(() => null) : null,
    ]);
    const scoped = item => inCampaignScope(item.campaign?.name, info.campaign_prefix);
    if (daily.some(r => !r.campaign?.name)) throw new Error("Daily campaign data missing scope.");
    const entries = daily.filter(scoped).map(r => ({
        campaign: r.campaign, date: r.segments?.date, cost: Number(r.metrics?.costMicros) / 1e6,
    }));
    return { entries, resources: resources?.filter(scoped), events };
}

async function buildGoogleRow(defaultToken, pace_dom, dim, today, monthStart, yesterday, cid, info) {
    const state = {};
    const row = await buildGoogleRowCore(defaultToken, pace_dom, dim, today, monthStart, yesterday, cid, info, state);
    applySteps(row, info, today, dim, getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT);
    await attachForecast(row, info, today, dim, start =>
        readGoogleForecast(state.token, cid, info, start, today, state.resources));
    if (info.cpv_goal == null || row.skipped || row.error) return row;
    return attachVideoGoal(row, info, defaultToken, cid, monthStart, yesterday);
}

// VIDEO-campaign CPV over the pacing window (flight or MTD) vs info.cpv_goal.
async function attachVideoGoal(row, info, defaultToken, cid, monthStart, yesterday) {
    const from  = info.flight_start && info.flight_end ? info.flight_start : monthStart;
    const until = info.flight_end && yesterday > info.flight_end ? info.flight_end : yesterday;
    const goal  = Number(info.cpv_goal);
    if (emptyWindow(from, until)) { row.video = { cpv_goal: goal, views: 0, cpv: null, note: "No complete days in window yet" }; return row; }
    try {
        let token = defaultToken;
        if (info.refresh_token_env) {
            const r = await getGoogleAccessToken(cid);
            if (r.error) throw new Error(`Auth failed: ${r.error}`);
            token = r.token;
        }
        const rows = await fetchGoogleVideoRows(token, cid, info.mcc, `BETWEEN '${from}' AND '${until}'`);
        const agg = rows.reduce((a, r) => addVideoAgg(a, r.metrics || {}), emptyVideoAgg());
        const v = shapeVideoAgg(agg);
        row.video = {
            window: `${from} → ${until}`,
            video_spend: Math.round(agg.spend * 100) / 100,
            views: v.views, view_rate: v.view_rate,
            cpv: v.cpv, cpv_goal: goal,
            cpv_vs_goal: v.cpv != null && goal > 0 ? ((v.cpv / goal - 1) * 100 >= 0 ? "+" : "") + ((v.cpv / goal - 1) * 100).toFixed(1) + "%" : null,
            cpv_status: v.cpv == null ? "NO_VIEWS" : v.cpv <= goal ? "AT_OR_BELOW_GOAL" : "ABOVE_GOAL",
            quartile_p100: v.quartile_p100,
        };
    } catch (e) { row.video = { cpv_goal: goal, error: e.message }; }
    return row;
}

async function buildGoogleRowCore(defaultToken, pace_dom, dim, today, monthStart, yesterday, cid, info, state) {
        if (info.inactive) return skippedRow(info);
        let token = defaultToken;
        if (info.refresh_token_env) {
            const { token: t, error } = await getGoogleAccessToken(cid);
            if (error) return { account: info.name, error: `Auth failed: ${error}` };
            token = t;
        }
        const { budget, nc_budget } = getEffectiveBudget(info, today);
        state.token = token;
        const budgetsPromise = budgetFetchState(() => fetchGoogleDailyBudgets(token, cid, info.mcc, info.campaign_prefix, state));

        if (info.flight_start && info.flight_end) {
            // Flight-based budget: spend over the flight window, paced against flight days
            const until = yesterday < info.flight_end ? yesterday : info.flight_end;
            const [{ spend, error }, budgetState] = await Promise.all([
                emptyWindow(info.flight_start, until) ? { spend: 0, error: null }
                    : fetchGoogleMTD(token, cid, info.mcc, info.flight_start, until, info.campaign_prefix), budgetsPromise]);
            if (error) return { account: info.name, error };
            const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
            const pacing = getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday, tolerance);
            const row = { account: info.name, flight_spend: Math.round(spend * 100) / 100, ...pacing };
            if (info.campaign_prefix) row.campaign_scope = `only campaigns starting "${info.campaign_prefix}"`;
            const { budgets, budgetError } = budgetState;
            if (budgetError) row.daily_budget_error = budgetError;
            else if (budgets && pacing.days_remaining > 0) {
                row.daily_budget = buildDailyBudgetRec(budgets.total, pacing.remaining, pacing.days_remaining, tolerance);
            }
            return row;
        }

        if (nc_budget) {
            const [{ nc, other, error }, budgetState] = await Promise.all([
                emptyWindow(monthStart, yesterday) ? { nc: 0, other: 0, error: null }
                    : fetchGoogleMTDbyNC(token, cid, info.mcc, monthStart, yesterday), budgetsPromise]);
            if (error) return { account: info.name, error };
            const total       = nc + other;
            const ncBudget    = nc_budget;
            const otherBudget = budget - ncBudget;
            const daysLeft    = dim - pace_dom;
            const tolerance   = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
            const row = {
                account: info.name, mtd_spend: Math.round(total * 100) / 100,
                budget, ...getPacingLabel(total, budget, pace_dom, dim, tolerance),
                breakdown: {
                    nc:    { spend: Math.round(nc * 100) / 100,    budget: ncBudget,    ...getPacingLabel(nc, ncBudget, pace_dom, dim, tolerance) },
                    other: { spend: Math.round(other * 100) / 100, budget: otherBudget, ...getPacingLabel(other, otherBudget, pace_dom, dim, tolerance) },
                },
            };
            const { budgets, budgetError } = budgetState;
            if (budgetError) row.daily_budget_error = budgetError;
            else if (budgets && budget) {
                row.daily_budget = buildDailyBudgetRec(budgets.total, budget - total, daysLeft, tolerance);
                row.breakdown.nc.daily_budget    = buildDailyBudgetRec(budgets.nc,    ncBudget - nc,       daysLeft, tolerance);
                row.breakdown.other.daily_budget = buildDailyBudgetRec(budgets.other, otherBudget - other, daysLeft, tolerance);
            }
            return attachCampaignBudgets(row, info, token, cid, monthStart, yesterday, pace_dom, dim, tolerance);
        }

        const [{ spend, error }, budgetState] = await Promise.all([
            emptyWindow(monthStart, yesterday) ? { spend: 0, error: null }
                : fetchGoogleMTD(token, cid, info.mcc, monthStart, yesterday, info.campaign_prefix), budgetsPromise]);
        if (error) return { account: info.name, error };
        const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
        const row = {
            account: info.name, mtd_spend: Math.round(spend * 100) / 100,
            budget, ...getPacingLabel(spend, budget, pace_dom, dim, tolerance),
        };
        const { budgets, budgetError } = budgetState;
        if (budgetError) row.daily_budget_error = budgetError;
        else if (budgets && budget) {
            row.daily_budget = buildDailyBudgetRec(budgets.total, budget - spend, dim - pace_dom, tolerance);
        }
        return attachCampaignBudgets(row, info, token, cid, monthStart, yesterday, pace_dom, dim, tolerance);
}

async function buildGoogleRows(defaultToken, pace_dom, dim, today, monthStart, yesterday) {
    const entries = Object.entries(GOOGLE_ACCOUNTS);
    return mapLimit(entries, 5, async ([cid, info]) => {
        try {
            return withReportingPeriod(
                await buildGoogleRow(defaultToken, pace_dom, dim, today, monthStart, yesterday, cid, info),
                info, monthStart, yesterday,
            );
        } catch (error) {
            return { account: info.name, error: error.message || String(error), period: reportingPeriod(info, monthStart, yesterday) };
        }
    });
}

async function buildMetaRow(pace_dom, dim, today, monthStart, yesterday, id, info) {
    const row = await buildMetaRowCore(pace_dom, dim, today, monthStart, yesterday, id, info);
    applySteps(row, info, today, dim, getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT);
    return attachForecast(row, info, today, dim, async start => {
        const rows = await metaGetAll(id + "/insights", {
            fields: "campaign_name,spend,date_start", level: "campaign", time_increment: 1, limit: 500,
            time_range: JSON.stringify({ since: start, until: today }),
        });
        if (rows.some(r => !r.campaign_name)) throw new Error("Daily campaign data missing scope.");
        return { entries: rows.filter(r => inCampaignScope(r.campaign_name, info.campaign_prefix))
            .map(r => ({ campaign: { name: r.campaign_name }, date: r.date_start, cost: Number(r.spend) })) };
    });
}

async function buildMetaRowCore(pace_dom, dim, today, monthStart, yesterday, id, info) {
        if (info.inactive) return skippedRow(info);
        const { budget } = getEffectiveBudget(info, today);
        const budgetsPromise = budgetFetchState(() => fetchMetaDailyBudgets(id, info.campaign_prefix));

        if (info.flight_start && info.flight_end) {
            // Flight-based budget: spend over the flight window, paced against flight days
            const until = yesterday < info.flight_end ? yesterday : info.flight_end;
            const [{ spend, error }, budgetState] = await Promise.all([
                emptyWindow(info.flight_start, until) ? { spend: 0, error: null }
                    : fetchMetaMTD(id, info.flight_start, until, info.campaign_prefix), budgetsPromise]);
            if (error) return { account: info.name, error };
            const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
            const pacing = getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday, tolerance);
            const row = { account: info.name, flight_spend: Math.round(spend * 100) / 100, ...pacing };
            if (info.campaign_prefix) row.campaign_scope = `only campaigns starting "${info.campaign_prefix}"`;
            const { budgets, budgetError } = budgetState;
            if (budgetError) row.daily_budget_error = budgetError;
            else if (budgets?.complete && pacing.days_remaining > 0) {
                row.daily_budget = buildDailyBudgetRec(budgets.total, pacing.remaining, pacing.days_remaining, tolerance, { editableDaily: budgets.daily_total, hasLifetimeBudgets: budgets.has_lifetime_budgets, lifetimeConverted: budgets.lifetime_converted, lifetimeDaily: budgets.lifetime_daily_equivalent });
            }
            return row;
        }

        const [{ spend, error }, budgetState] = await Promise.all([
            emptyWindow(monthStart, yesterday) ? { spend: 0, error: null }
                : fetchMetaMTD(id, monthStart, yesterday, info.campaign_prefix), budgetsPromise]);
        if (error) return { account: info.name, error };
        const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
        const row = {
            account: info.name, mtd_spend: Math.round(spend * 100) / 100,
            budget, ...getPacingLabel(spend, budget, pace_dom, dim, tolerance),
        };
        const { budgets, budgetError } = budgetState;
        if (budgetError) row.daily_budget_error = budgetError;
        else if (budgets?.complete && budget) {
            row.daily_budget = buildDailyBudgetRec(budgets.total, budget - spend, dim - pace_dom, tolerance, { editableDaily: budgets.daily_total, hasLifetimeBudgets: budgets.has_lifetime_budgets, lifetimeConverted: budgets.lifetime_converted, lifetimeDaily: budgets.lifetime_daily_equivalent });
        }
        return row;
}

async function buildMetaRows(pace_dom, dim, today, monthStart, yesterday) {
    const entries = Object.entries(META_ACCOUNTS);
    return mapLimit(entries, 5, async ([id, info]) => {
        try {
            return withReportingPeriod(
                await buildMetaRow(pace_dom, dim, today, monthStart, yesterday, id, info),
                info, monthStart, yesterday,
            );
        } catch (error) {
            return { account: info.name, error: error.message || String(error), period: reportingPeriod(info, monthStart, yesterday) };
        }
    });
}

// ── Negative keyword write ────────────────────────────────────────────────────
async function getCampaigns(token, customerId, mccId) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.id, campaign.name, campaign.status
        FROM campaign
        WHERE campaign.status != 'REMOVED'
        ORDER BY campaign.name`);
    return rows.map(r => ({
        id:           r.campaign.id,
        name:         r.campaign.name,
        status:       r.campaign.status,
        resourceName: `customers/${customerId}/campaigns/${r.campaign.id}`,
    }));
}

async function mutateNegativeKeywords(token, customerId, mccId, campaignResourceName, keywords, matchType) {
    const operations = keywords.map(kw => ({
        campaignCriterionOperation: {
            create: {
                campaign: campaignResourceName,
                negative: true,
                keyword: { text: kw.replace(/^["']|["']$/g, ""), matchType },
            },
        },
    }));

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({ mutateOperations: operations }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data.mutateOperationResponses || [];
}

// ── Meta write helpers ────────────────────────────────────────────────────────
// Shallow-copy a single Meta object via /copies (stays under the 3-object limit).
// `reparent` is { campaign_id } or { adset_id } to place the copy in a new parent.
async function metaCopyOne(id, status, reparent = {}) {
    const body = {
        access_token:  META_ACCESS_TOKEN,
        deep_copy:     false,
        status_option: status.toUpperCase(),
        ...reparent,
    };
    const resp = await fetchFn(
        `https://graph.facebook.com/${META_API_VERSION}/${id}/copies`,
        {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify(body),
        }
    );
    const data = await resp.json();
    if (data.error) {
        const e = data.error;
        const code = e.code;
        // Rate limit — let the caller retry
        if (code === 17 || code === 613 || code === 32) {
            const err = new Error(e.message);
            err.rateLimited = true;
            throw err;
        }
        throw new Error(e.message);
    }
    return data.copied_campaign_id || data.copied_adset_id || data.copied_ad_id || data.id;
}

// Read the full campaign tree: campaign → ad sets → ads per ad set.
async function metaReadCampaignTree(campaignId) {
    const campData = await metaGet(campaignId, {
        fields: "name,objective,status,daily_budget,lifetime_budget,bid_strategy,special_ad_categories,start_time,stop_time",
    });
    const adsets = await metaGetAll(`${campaignId}/adsets`, {
        fields: "id,name,status", limit: 200,
    });
    for (const adset of adsets) {
        const ads = await metaGetAll(`${adset.id}/ads`, {
            fields: "id,name,status", limit: 200,
        });
        adset.ads = ads;
    }
    return { campaign: campData, adsets };
}

// Recursive shallow-copy: campaign shell → each ad set → each ad, one call each.
// Returns { new_campaign_id, id_map: { adsets: [{source,new}], ads: [{source,new}] }, failures: [] }.
async function metaDuplicateCampaign(campaignId, newName, status, opts = {}) {
    const COPY_DELAY_MS = 300;
    const MAX_RETRIES = 3;

    async function copyWithRetry(id, reparent) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await metaCopyOne(id, status, reparent);
            } catch (e) {
                if (e.rateLimited && attempt < MAX_RETRIES - 1) {
                    await new Promise(r => setTimeout(r, (2 ** attempt) * 2000 + Math.random() * 500));
                    continue;
                }
                throw e;
            }
        }
    }

    // 1. Read the source tree
    const tree = await metaReadCampaignTree(campaignId);

    // 2. Copy campaign shell (shallow — no ad sets)
    const newCampaignId = await copyWithRetry(campaignId, {});
    await new Promise(r => setTimeout(r, COPY_DELAY_MS));

    // Set the final name and optional overrides on the new campaign
    const updateBody = { name: newName };
    if (opts.start_time) updateBody.start_time = opts.start_time;
    if (opts.stop_time) updateBody.stop_time = opts.stop_time;
    const dupBudgets = {};
    if (opts.daily_budget != null) dupBudgets.daily_budget = opts.daily_budget;
    if (opts.lifetime_budget != null) dupBudgets.lifetime_budget = opts.lifetime_budget;
    const dupBudgetErrors = validateBudgets(dupBudgets);
    if (dupBudgetErrors) throw new Error("Budget validation failed: " + dupBudgetErrors.join(" | "));
    if (opts.daily_budget != null) updateBody.daily_budget = Math.round(opts.daily_budget * 100);
    if (opts.lifetime_budget != null) updateBody.lifetime_budget = Math.round(opts.lifetime_budget * 100);
    await metaPost(newCampaignId, updateBody);

    const idMap = { adsets: [], ads: [] };
    const failures = [];

    // 3. Copy each ad set into the new campaign
    for (const adset of tree.adsets) {
        let newAdsetId;
        try {
            newAdsetId = await copyWithRetry(adset.id, { campaign_id: newCampaignId });
            idMap.adsets.push({ source_id: adset.id, source_name: adset.name, new_id: newAdsetId });
            await new Promise(r => setTimeout(r, COPY_DELAY_MS));
        } catch (e) {
            failures.push({ level: "adset", source_id: adset.id, source_name: adset.name, error: e.message });
            continue; // skip ads under this ad set
        }

        // 4. Copy each ad into the matching new ad set
        for (const ad of (adset.ads || [])) {
            try {
                const newAdId = await copyWithRetry(ad.id, { adset_id: newAdsetId });
                idMap.ads.push({ source_id: ad.id, source_name: ad.name, new_id: newAdId, adset_source: adset.id, adset_new: newAdsetId });
                await new Promise(r => setTimeout(r, COPY_DELAY_MS));
            } catch (e) {
                failures.push({ level: "ad", source_id: ad.id, source_name: ad.name, parent_adset: adset.name, error: e.message });
            }
        }
    }

    return { new_campaign_id: newCampaignId, new_name: newName, id_map: idMap, failures };
}
// Duplicate under a new objective: fresh campaign, ad sets re-created from
// their read spec with the optimization_goal override, ads /copies'd in.
async function metaReadObjectiveDuplicateTree(campaignId) {
    const campaign = await metaGet(campaignId, { fields: metaAdsets.SOURCE_CAMPAIGN_FIELDS });
    const adsets = await metaGetAll(`${campaignId}/adsets`, { fields: metaAdsets.SOURCE_ADSET_FIELDS, limit: 200 });
    for (const adset of adsets) {
        adset.ads = await metaGetAll(`${adset.id}/ads`, { fields: "id,name,status", limit: 200 });
    }
    return { campaign, adsets };
}

async function metaDuplicateCampaignWithObjective(accountId, plan, adStatus) {
    const COPY_DELAY_MS = 300;
    const budgetErr = validateBudgets({
        ...(plan.campaign.body.daily_budget ? { daily_budget: plan.campaign.body.daily_budget / 100 } : {}),
        ...(plan.campaign.body.lifetime_budget ? { lifetime_budget: plan.campaign.body.lifetime_budget / 100 } : {}),
    });
    if (budgetErr) throw new Error("Budget validation failed: " + budgetErr.join(" | "));
    const camp = await metaPost(`${metaActId(accountId)}/campaigns`, plan.campaign.body);
    const idMap = { adsets: [], ads: [] };
    const failures = [];
    for (const s of plan.adsets) {
        let newAdsetId;
        try {
            newAdsetId = (await metaPost(`${metaActId(accountId)}/adsets`, { ...s.body, campaign_id: camp.id })).id;
            idMap.adsets.push({ source_id: s.source_id, source_name: s.name, new_id: newAdsetId });
            await new Promise(r => setTimeout(r, COPY_DELAY_MS));
        } catch (e) {
            failures.push({ level: "adset", source_id: s.source_id, source_name: s.name, error: e.message });
            continue;
        }
        for (const ad of s.ads) {
            try {
                const newAdId = await metaCopyOne(ad.id, adStatus, { adset_id: newAdsetId });
                idMap.ads.push({ source_id: ad.id, source_name: ad.name, new_id: newAdId, adset_source: s.source_id, adset_new: newAdsetId });
                await new Promise(r => setTimeout(r, COPY_DELAY_MS));
            } catch (e) {
                failures.push({ level: "ad", source_id: ad.id, source_name: ad.name, parent_adset: s.name, error: e.message });
            }
        }
    }
    return { new_campaign_id: camp.id, id_map: idMap, failures };
}

async function metaGet(path, extraParams = {}) {
    const params = new URLSearchParams({ access_token: META_ACCESS_TOKEN, ...extraParams });
    const resp = await fetchWithRetry(`https://graph.facebook.com/${META_API_VERSION}/${path}?${params}`);
    const data = await resp.json();
    if (!resp.ok && !data.error) throw new Error(`Meta API request failed (${resp.status})`);
    if (data.error) throw new Error(data.error.message);
    return data;
}

async function metaPost(path, body = {}) {
    const url = `https://graph.facebook.com/${META_API_VERSION}/${path}`;
    const payload = { access_token: META_ACCESS_TOKEN, ...body };
    const resp = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (data.error) {
        const e = data.error;
        const parts = [e.message];
        if (e.error_user_msg) parts.push(`Detail: ${e.error_user_msg}`);
        if (e.error_user_title) parts.push(`Title: ${e.error_user_title}`);
        if (e.type) parts.push(`Type: ${e.type}`);
        if (e.code) parts.push(`Code: ${e.code}`);
        if (e.error_subcode) parts.push(`Subcode: ${e.error_subcode}`);
        const err = new Error(parts.join(" | "));
        err.metaPath = path;
        err.metaBody = Object.fromEntries(Object.entries(payload).filter(([k]) => k !== "access_token"));
        throw err;
    }
    return data;
}

async function metaPatch(path, body = {}) {
    const url = `https://graph.facebook.com/${META_API_VERSION}/${path}`;
    const payload = { access_token: META_ACCESS_TOKEN, ...body };
    const resp = await fetchFn(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (data.error) {
        const e = data.error;
        const parts = [e.message];
        if (e.error_user_msg) parts.push(`Detail: ${e.error_user_msg}`);
        if (e.code) parts.push(`Code: ${e.code}`);
        throw new Error(parts.join(" | "));
    }
    return data;
}

async function metaDelete(path) {
    const url = `https://graph.facebook.com/${META_API_VERSION}/${path}?access_token=${META_ACCESS_TOKEN}`;
    const resp = await fetchFn(url, { method: "DELETE" });
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);
    return data;
}

// Single definition of "conversions" for every Meta tool: lead + purchase +
// offsite_conversion.fb_pixel_lead (some accounts report pixel leads only
// under the latter, so dropping it undercounts).
function metaConversions(actions = []) {
    const val = type => parseFloat(actions.find(a => a.action_type === type)?.value || 0);
    const leads      = val("lead");
    const purchases  = val("purchase");
    const pixelLeads = val("offsite_conversion.fb_pixel_lead");
    return { leads, purchases, pixelLeads, conversions: leads + purchases + pixelLeads };
}

// Follows Graph API cursor pagination (paging.next) and returns all rows.
async function metaGetAll(path, extraParams = {}) {
    const rows = [];
    let data = await metaGet(path, extraParams);
    if (!Array.isArray(data.data)) throw new Error("Meta API returned an incomplete paginated response");
    rows.push(...(data.data || []));
    let next = data.paging?.next;
    while (next) {
        const resp = await fetchWithRetry(next); // paging.next carries the access token
        data = await resp.json();
        if (!resp.ok && !data.error) throw new Error(`Meta API request failed (${resp.status})`);
        if (data.error) throw new Error(data.error.message);
        if (!Array.isArray(data.data)) throw new Error("Meta API returned an incomplete paginated response");
        rows.push(...(data.data || []));
        next = data.paging?.next;
    }
    return rows;
}

function metaActId(id) { return id.startsWith("act_") ? id : `act_${id}`; }

// Upload a video's auto-generated thumbnail to the account's image library and
// return its hash (null when Meta has no thumbnail). The CDN URL is signed, so
// Meta's adimages endpoint can't fetch it server-to-server — download it here.
async function uploadMetaVideoThumbnail(accountId, videoId) {
    const thumbRes = await metaGet(videoId, { fields: "thumbnails{uri,is_preferred}" });
    const thumbs = thumbRes.thumbnails?.data || [];
    const thumbUrl = (thumbs.find(t => t.is_preferred) || thumbs[0])?.uri;
    if (!thumbUrl) return null;
    const imgResp = await fetchFn(thumbUrl);
    if (!imgResp.ok) throw new Error(`Thumbnail download failed (${imgResp.status})`);
    const formData = new FormData();
    formData.append("access_token", META_ACCESS_TOKEN);
    formData.append("filename", new Blob([Buffer.from(await imgResp.arrayBuffer())]), "thumbnail.jpg");
    const uploadResp = await fetchFn(`https://graph.facebook.com/${META_API_VERSION}/${metaActId(accountId)}/adimages`, { method: "POST", body: formData });
    const uploadData = await uploadResp.json();
    if (uploadData.error) throw new Error(uploadData.error.message);
    return (uploadData.images ? Object.values(uploadData.images)[0] : uploadData)?.hash || null;
}

// Resolve a get_meta_ad_performance date_range preset to concrete since/until dates.
function metaAdPerfDateRange(dateRange, customStart, customEnd) {
    if (dateRange === "CUSTOM") return { startDate: customStart, endDate: customEnd };
    const { today, yesterday, month_start } = getDateInfo();
    const [y, m] = today.split("-").map(Number);
    const fmt = dt => dt.toISOString().split("T")[0];
    switch (dateRange) {
        case "LAST_7_DAYS":  return { startDate: daysAgo(7, today),  endDate: yesterday };
        case "LAST_MONTH":   return { startDate: fmt(new Date(Date.UTC(y, m - 2, 1))), endDate: fmt(new Date(Date.UTC(y, m - 1, 0))) };
        case "THIS_MONTH":   return { startDate: month_start, endDate: today };
        case "LAST_30_DAYS":
        default:             return { startDate: daysAgo(30, today), endDate: yesterday };
    }
}

const BUDGET_LIMITS = {
    lifetime_budget: 5000,
    spend_cap: 5000,
    lifetime_min_spend_target: 5000,
    lifetime_spend_cap: 5000,
    daily_budget: 500,
    daily_min_spend_target: 500,
    daily_spend_cap: 500,
    bid_amount: 100,
};

function validateBudgets(fields) {
    const errors = [];
    for (const [field, value] of Object.entries(fields)) {
        if (value == null) continue;
        const limit = BUDGET_LIMITS[field];
        if (limit && value > limit) {
            errors.push(`${field} = $${value.toLocaleString()} exceeds safety limit of $${limit.toLocaleString()}. All values must be in DOLLARS (converted to cents automatically). Aborting to prevent overspend.`);
        }
    }
    return errors.length ? errors : null;
}

function budgetConfirmationSummary(fields) {
    const lines = [];
    for (const [field, value] of Object.entries(fields)) {
        if (value != null && BUDGET_LIMITS[field]) {
            lines.push(`  ${field}: $${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
        }
    }
    return lines;
}

async function getMetaPixels(accountId) {
    const rows = await metaGetAll(`${accountId}/adspixels`, { fields: "id,name", limit: 50 });
    return rows.map(p => ({ id: p.id, name: p.name }));
}

async function getMetaCreativeDetails(creativeIds) {
    const results = [];
    for (const cid of creativeIds) {
        const data = await metaGet(cid, { fields: "id,name,object_story_id,object_story_spec,call_to_action_type,url_tags,asset_feed_spec,degrees_of_freedom_spec,image_crops,image_url,thumbnail_url,effective_object_story_id" });
        results.push({
            id: data.id,
            name: data.name,
            object_story_id: data.object_story_id || null,
            call_to_action_type: data.call_to_action_type || null,
            url_tags: data.url_tags || null,
            object_story_spec: data.object_story_spec || null,
            asset_feed_spec: data.asset_feed_spec || null,
            degrees_of_freedom_spec: data.degrees_of_freedom_spec ?? null,
            image_crops: data.image_crops ?? null,
            image_url: data.image_url ?? null,
            thumbnail_url: data.thumbnail_url ?? null,
            effective_object_story_id: data.effective_object_story_id ?? null,
            enhancement_note: "Missing features are unspecified, not necessarily disabled. Enrollment does not guarantee delivery or a crop-free image.",
        });
    }
    return results;
}

// Meta never flips status when a schedule ends: a finished campaign/ad set
// stays status=ACTIVE and effective_status=ACTIVE, and Ads Manager derives
// "Completed" from the end date. Mirror that so a finished flight never reads
// as live (or gets its budget counted in pacing).
const metaEnded = (end) => !!end && new Date(end).getTime() <= Date.now();

function metaDelivery(effectiveStatus, ended) {
    if (ended && (effectiveStatus === "ACTIVE" || !effectiveStatus)) return "COMPLETED";
    return effectiveStatus || null;
}

async function getMetaCampaigns(accountId) {
    const [rows, adsets] = await Promise.all([
        metaGetAll(`${accountId}/campaigns`, {
            fields: "id,name,status,effective_status,daily_budget,lifetime_budget,objective,start_time,stop_time",
            limit: 100,
        }),
        // ABO campaigns usually have no stop_time; their end dates live on the
        // ad sets. A campaign whose every ad set has ended is complete.
        metaGetAll(`${accountId}/adsets`, { fields: "campaign_id,end_time", limit: 500 }),
    ]);
    const adsetEnds = new Map();
    for (const s of adsets) {
        if (!adsetEnds.has(s.campaign_id)) adsetEnds.set(s.campaign_id, []);
        adsetEnds.get(s.campaign_id).push(s.end_time || null);
    }
    return rows.map(c => {
        const ends = adsetEnds.get(c.id) || [];
        const allAdsetsEnded = ends.length > 0 && ends.every(metaEnded);
        const ended = metaEnded(c.stop_time) || allAdsetsEnded;
        const latestAdsetEnd = allAdsetsEnded ? ends.reduce((a, b) => (a > b ? a : b)) : null;
        return {
            id: c.id, name: c.name, status: c.status,
            effective_status: c.effective_status || null,
            delivery: metaDelivery(c.effective_status, ended),
            start_time: c.start_time || null,
            end_time: c.stop_time || latestAdsetEnd,
            daily_budget:    c.daily_budget    ? parseFloat(c.daily_budget) / 100    : null,
            lifetime_budget: c.lifetime_budget ? parseFloat(c.lifetime_budget) / 100 : null,
            objective: c.objective,
            level: "campaign",
        };
    });
}

async function getMetaAdsets(accountId) {
    const rows = await metaGetAll(`${accountId}/adsets`, {
        fields: "id,name,status,effective_status,start_time,end_time,daily_budget,lifetime_budget,campaign_id,campaign{name},targeting",
        limit: 200,
    });
    return rows.map(s => metaAdsets.shapeAdset(s, { delivery: metaDelivery }));
}

// Resolve every custom/excluded audience across rows with batched ?ids= reads.
async function metaAudienceMapFor(targetings, warnings) {
    const ids = [...new Set(targetings.flatMap(t => metaAdsets.collectAudienceIds(t || {})))];
    return ids.length ? metaAdsets.resolveAudienceNames(ids, metaGet, warnings) : new Map();
}

// list_adsets: filtering happens in Graph (effective_status, campaign.id,
// name CONTAIN); only COMPLETED (past end_time) is checked locally, and paging
// stops once `limit` rows are kept.
async function listMetaAdsetsFiltered(accountId, { target, campaign, statusFilter, limit = 50 } = {}) {
    const statuses = metaAdsets.normalizeStatusFilter(statusFilter);
    const warnings = [];
    let campaignIds = null;
    let matchedCampaigns = null;
    if (campaign) {
        if (/^\d+$/.test(String(campaign))) {
            campaignIds = [String(campaign)];
        } else {
            const camps = await metaGetAll(`${accountId}/campaigns`, {
                fields: "id,name", limit: 200,
                filtering: JSON.stringify([{ field: "name", operator: "CONTAIN", value: campaign }]),
            });
            matchedCampaigns = camps.map(c => ({ id: c.id, name: c.name }));
            if (!camps.length) return { statuses, matched_campaigns: [], adsets: [], truncated: false, warnings: [`No campaign name contains '${campaign}'`] };
            campaignIds = camps.map(c => c.id);
        }
    }
    const max = Math.max(1, Math.min(Number(limit) || 50, 500));
    const filtering = metaAdsets.buildAdsetFiltering({ nameContains: target, campaignIds, statuses });
    const keep = new Set(statuses);
    const kept = [];
    let truncated = false;
    let data = await metaGet(`${accountId}/adsets`, {
        fields: metaAdsets.ADSET_LIST_FIELDS, limit: Math.min(max, 100), filtering: JSON.stringify(filtering),
    });
    for (;;) {
        if (!Array.isArray(data.data)) throw new Error("Meta API returned an incomplete paginated response");
        for (const row of data.data) {
            if (!keep.has(metaAdsets.adsetBucket(row))) continue;
            if (kept.length >= max) { truncated = true; break; }
            kept.push(row);
        }
        const next = data.paging?.next;
        if (truncated || !next) break;
        const resp = await fetchWithRetry(next);
        data = await resp.json();
        if (data.error) throw new Error(data.error.message);
    }
    const audienceMap = await metaAudienceMapFor(kept.map(r => r.targeting), warnings);
    return {
        statuses, matched_campaigns: matchedCampaigns, truncated, warnings,
        adsets: kept.map(s => metaAdsets.shapeAdset(s, { audienceMap, includeRaw: true, delivery: metaDelivery })),
    };
}

async function getMetaAdsetDetail(adsetId) {
    const row = await metaGet(String(adsetId), { fields: metaAdsets.ADSET_DETAIL_FIELDS });
    const warnings = [];
    const audienceMap = await metaAudienceMapFor([row.targeting], warnings);
    return { adset: metaAdsets.shapeAdsetDetail(row, { audienceMap, delivery: metaDelivery }), warnings };
}

// Ad set spend for one period: one insights read (level=adset, filtered to the
// given ids) instead of one per ad set. Failure is returned, not thrown, so the
// ad set listing still comes back with spend marked as failed.
async function fetchAdsetSpend(accountId, adsetIds, period) {
    if (!period || !adsetIds.length) return { rows: [], ok: true };
    try {
        const rows = await metaGetAll(`${metaActId(accountId)}/insights`, {
            level: "adset", fields: "adset_id,spend,impressions",
            date_preset: metaAdsets.SPEND_PERIODS[period], limit: 500,
            filtering: JSON.stringify([{ field: "adset.id", operator: "IN", value: adsetIds.map(String) }]),
        });
        return { rows, ok: true };
    } catch (e) {
        return { rows: [], ok: false, error: e.message };
    }
}

async function getMetaAds(accountId, filterName) {
    const params = {
        fields: "id,name,status,effective_status,creative{id,name,thumbnail_url,object_story_id},adset{id,name}",
        limit: 200,
    };
    if (filterName) {
        params.filtering = JSON.stringify([{ field: "name", operator: "CONTAIN", value: filterName }]);
    }
    const rows = await metaGetAll(`${accountId}/ads`, params);
    return rows.map(a => ({
        id: a.id, name: a.name, status: a.status, effective_status: a.effective_status,
        adset: a.adset?.name || null,
        creative_id: a.creative?.id || null,
        creative_name: a.creative?.name || null,
        object_story_id: a.creative?.object_story_id || null,
        level: "ad",
    }));
}

// Campaign × 30-day insight rows across accounts, for reach-estimate
// benchmarks. Cached in-process for 6h — the inputs move slowly.
const metaBenchmarkCache = new Map();
async function fetchMetaBenchmarkRows(accounts, days, warnings = []) {
    const until = new Date(Date.now() - 86400000);
    const since = new Date(until.getTime() - (days - 1) * 86400000);
    const fmt = d => d.toISOString().slice(0, 10);
    const timeRange = JSON.stringify({ since: fmt(since), until: fmt(until) });
    const perAccount = await Promise.all(accounts.map(async ([accountId, info]) => {
        const key = `${accountId}|${timeRange}`;
        const hit = metaBenchmarkCache.get(key);
        if (hit && Date.now() - hit.at < 6 * 3600000) return hit.rows;
        try {
            const rows = (await metaGetAll(`${metaActId(accountId)}/insights`, {
                level: "campaign", time_range: timeRange, time_increment: 30, limit: 500,
                fields: "campaign_name,objective,spend,impressions,reach,frequency,inline_link_clicks,actions",
            })).map(r => ({ ...r, account: info.name }));
            metaBenchmarkCache.set(key, { at: Date.now(), rows });
            return rows;
        } catch (e) {
            warnings.push(`Benchmark fetch failed for ${info.name}: ${e.message}`);
            return [];
        }
    }));
    return perAccount.flat();
}

// ── Meta Campaign Creation Helpers ───────────────────────────────────────────

async function metaSearchGeo(query) {
    return metaGet("search", { type: "adgeolocation", q: query, location_types: '["city"]' });
}

async function metaSearchGeoTyped(query, locationTypes) {
    const data = await metaGet("search", { type: "adgeolocation", q: query, location_types: JSON.stringify(locationTypes), limit: "25" });
    return data.data || [];
}

async function metaSearchInterests(query) {
    const data = await metaGet("search", { type: "adinterest", q: query });
    return (data.data || data || []).map(i => ({
        id: i.id, name: i.name,
        audience_size_lower_bound: i.audience_size_lower_bound,
        audience_size_upper_bound: i.audience_size_upper_bound,
        path: i.path, topic: i.topic,
    }));
}

async function metaSearchBehaviors(query) {
    const data = await metaGet("search", { type: "adTargetingCategory", class: "behaviors", q: query });
    return (data.data || data || []).map(b => ({
        id: b.id, name: b.name,
        audience_size_lower_bound: b.audience_size_lower_bound,
        audience_size_upper_bound: b.audience_size_upper_bound,
    }));
}

async function resolveMetaInterestsByName(names) {
    const resolved = [];
    const unresolved = [];
    for (const name of (names || [])) {
        const results = await metaSearchInterests(name);
        const match = results.find(r => r.name.toLowerCase() === name.toLowerCase()) || results[0];
        if (match) resolved.push({ id: match.id, name: match.name });
        else unresolved.push(name);
    }
    return { resolved, unresolved };
}

async function resolveMetaBehaviorsByName(names) {
    const resolved = [];
    const unresolved = [];
    for (const name of (names || [])) {
        const results = await metaSearchBehaviors(name);
        const match = results.find(r => r.name.toLowerCase() === name.toLowerCase()) || results[0];
        if (match) resolved.push({ id: match.id, name: match.name });
        else unresolved.push(name);
    }
    return { resolved, unresolved };
}

async function buildMetaTargetingSpec(targeting, raw = null) {
    const spec = {};
    const warnings = [];
    const errors = [];
    let geoResolution = null;

    // Geo targeting
    if (targeting.geos?.length && (targeting.geo_raw || targeting.geo || targeting.countries?.length)) {
        warnings.push("targeting.geos is set, so geo / geo_raw / countries are ignored.");
    }
    if (targeting.geos?.length) {
        const geo = await metaBuild.resolveMetaGeos(targeting.geos, { searchGeo: metaSearchGeoTyped });
        warnings.push(...geo.warnings);
        errors.push(...geo.errors);
        geoResolution = geo.resolved;
        if (Object.keys(geo.geo_locations).length) spec.geo_locations = geo.geo_locations;
    } else if (targeting.geo_raw) {
        spec.geo_locations = targeting.geo_raw;
    } else if (targeting.countries?.length) {
        spec.geo_locations = { countries: targeting.countries };
    } else if (targeting.geo) {
        const geoResult = await metaSearchGeo(targeting.geo);
        const cities = geoResult.data || geoResult || [];
        if (cities.length === 0) {
            warnings.push(`No geo results for '${targeting.geo}'`);
        } else {
            const city = cities[0];
            spec.geo_locations = {
                cities: [{
                    key: city.key,
                    radius: targeting.geo_radius || 25,
                    distance_unit: "mile",
                }],
            };
        }
    }

    // Age
    if (targeting.age_min) spec.age_min = targeting.age_min;
    if (targeting.age_max) spec.age_max = targeting.age_max;
    if (targeting.genders?.length) spec.genders = targeting.genders;

    // Interests + behaviors → flexible_spec
    const flexSpec = {};
    if (targeting.interests?.length) {
        const { resolved, unresolved } = await resolveMetaInterestsByName(targeting.interests);
        if (unresolved.length) warnings.push(`Could not resolve interests: ${unresolved.join(", ")}`);
        if (resolved.length) flexSpec.interests = resolved;
    }
    if (targeting.behaviors?.length) {
        const { resolved, unresolved } = await resolveMetaBehaviorsByName(targeting.behaviors);
        if (unresolved.length) warnings.push(`Could not resolve behaviors: ${unresolved.join(", ")}`);
        if (resolved.length) flexSpec.behaviors = resolved;
    }
    if (Object.keys(flexSpec).length) spec.flexible_spec = [flexSpec];

    // Custom audiences
    if (targeting.custom_audiences?.length) {
        spec.custom_audiences = targeting.custom_audiences.map(id => ({ id }));
    }
    if (targeting.excluded_audiences?.length) {
        spec.exclusions = { custom_audiences: targeting.excluded_audiences.map(id => ({ id })) };
    }
    if (targeting.excluded_interests?.length) {
        const { resolved, unresolved } = await resolveMetaInterestsByName(targeting.excluded_interests);
        if (unresolved.length) warnings.push(`Could not resolve excluded interests: ${unresolved.join(", ")}`);
        if (resolved.length) spec.exclusions = { ...spec.exclusions, interests: resolved };
    }

    // Placements (omit for Advantage+)
    if (targeting.placements === "manual") {
        if (targeting.publisher_platforms) spec.publisher_platforms = targeting.publisher_platforms;
        if (targeting.facebook_positions) spec.facebook_positions = targeting.facebook_positions;
        if (targeting.instagram_positions) spec.instagram_positions = targeting.instagram_positions;
    }

    // Pass through any additional targeting fields not handled above
    const handled = new Set(["geo", "geo_radius", "geo_raw", "geos", "countries", "age_min", "age_max", "genders",
        "interests", "behaviors", "custom_audiences", "excluded_audiences", "excluded_interests",
        "placements", "publisher_platforms", "facebook_positions", "instagram_positions", "targeting_raw"]);
    for (const [k, v] of Object.entries(targeting)) {
        if (!handled.has(k) && v != null) spec[k] = v;
    }

    // targeting_raw merges verbatim over the built spec; then house defaults fill gaps
    // (locales, no audience expansion, Advantage+ audience off, mobile+desktop on manual placements).
    const finalSpec = metaBuild.applyTargetingDefaults(spec, { targeting, raw: raw || targeting.targeting_raw });

    return { spec: finalSpec, warnings, errors, geo_resolution: geoResolution };
}

// Upload raw image bytes to the account's image library.
async function metaUploadImageBuffer(accountId, buffer, name) {
    const formData = new FormData();
    formData.append("access_token", META_ACCESS_TOKEN);
    formData.append("filename", new Blob([buffer]), name);
    const resp = await fetchFn(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/adimages`, { method: "POST", body: formData });
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);
    const img = data.images ? Object.values(data.images)[0] : data;
    return { hash: img.hash };
}

// Dimensions Meta recorded for an uploaded image (used when we never held the bytes).
async function metaImageDimensions(accountId, hash) {
    const res = await metaGet(`${accountId}/adimages`, { hashes: JSON.stringify([hash]), fields: "hash,name,width,height" });
    const img = (res.data || [])[0];
    return img ? { width: img.width ?? null, height: img.height ?? null } : { width: null, height: null };
}

// Staged chunked uploads for upload_meta_media_chunk (in-memory, 30-min TTL).
const metaChunkUploads = metaMedia.createChunkStore();

const DEFAULT_META_URL_TAGS = "utm_source=facebook&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_term={{adset.name}}&utm_content={{ad.name}}&placement={{placement}}";

async function createMetaCampaignFull(accountId, pageId, config, instagramAccountId) {
    const results = { campaign: null, ad_sets: [], debug: [] };

    // Auto-detect or create Instagram actor ID if not provided
    if (!instagramAccountId && pageId) {
        const sources = [
            { endpoint: `${accountId}/instagram_accounts`, type: "ad_account_instagram" },
            { endpoint: `${pageId}/page_backed_instagram_accounts`, type: "page_backed" },
            { endpoint: `${pageId}/instagram_accounts`, type: "page_connected" },
        ];
        for (const src of sources) {
            if (instagramAccountId) break;
            try {
                const res = await metaGet(src.endpoint);
                if (res.data?.length) {
                    instagramAccountId = res.data[0].id;
                    results.debug.push({ step: "instagram_auto_detect", type: src.type, id: instagramAccountId });
                }
            } catch (e) {
                results.debug.push({ step: "instagram_auto_detect", source: src.type, error: e.message });
            }
        }
        // If still no IG account, try creating a Page-Backed Instagram Account
        if (!instagramAccountId) {
            try {
                const createRes = await metaPost(`${pageId}/page_backed_instagram_accounts`, {});
                if (createRes.id) {
                    instagramAccountId = createRes.id;
                    results.debug.push({ step: "instagram_pbia_created", id: instagramAccountId });
                }
            } catch (e) {
                results.debug.push({ step: "instagram_pbia_create_failed", error: e.message });
            }
        }
    }

    // Validate all budgets upfront
    const campaignBudgets = {};
    if (config.lifetime_budget) campaignBudgets.lifetime_budget = config.lifetime_budget;
    if (config.daily_budget) campaignBudgets.daily_budget = config.daily_budget;
    const campBudgetErrors = validateBudgets(campaignBudgets);
    if (campBudgetErrors) throw new Error("Campaign budget validation failed: " + campBudgetErrors.join(" | "));
    for (const adSet of (config.ad_sets || [])) {
        const adSetBudgets = {};
        if (adSet.daily_budget) adSetBudgets.daily_budget = adSet.daily_budget;
        if (adSet.bid_amount) adSetBudgets.bid_amount = adSet.bid_amount;
        if (adSet.daily_spend_cap) adSetBudgets.daily_spend_cap = adSet.daily_spend_cap;
        if (adSet.daily_min_spend_target) adSetBudgets.daily_min_spend_target = adSet.daily_min_spend_target;
        const adSetBudgetErrors = validateBudgets(adSetBudgets);
        if (adSetBudgetErrors) throw new Error(`Ad set "${adSet.name}" budget validation failed: ` + adSetBudgetErrors.join(" | "));
    }

    if (config.existing_campaign_id) {
        // Use existing campaign — skip creation
        results.campaign = { id: config.existing_campaign_id, name: config.campaign_name || "(existing)", existing: true };
        results.debug.push({ step: "campaign_reuse", id: config.existing_campaign_id });
    } else {
        try {
            // Step 1: Create campaign
            const campaignBody = {
                name: config.campaign_name,
                objective: config.objective,
                status: "PAUSED",
                special_ad_categories: config.special_ad_categories || [],
            };
            if (config.special_ad_category_country?.length) campaignBody.special_ad_category_country = config.special_ad_category_country;
            if (config.cbo) {
                campaignBody.bid_strategy = config.campaign_bid_strategy || "LOWEST_COST_WITHOUT_CAP";
                if (config.lifetime_budget) {
                    campaignBody.lifetime_budget = Math.round(config.lifetime_budget * 100);
                } else {
                    campaignBody.daily_budget = Math.round(config.daily_budget * 100);
                }
            } else {
                campaignBody.is_adset_budget_sharing_enabled = false;
            }
            results.debug.push({ step: "campaign", body: campaignBody });
            const campRes = await metaPost(`${accountId}/campaigns`, campaignBody);
            results.campaign = { id: campRes.id, name: config.campaign_name };
        } catch (e) {
            e.message = `Campaign creation failed: ${e.message}`;
            if (e.metaBody) e.message += ` | Request body: ${JSON.stringify(e.metaBody)}`;
            throw e;
        }
    }

    // Step 2: Create ad sets + ads
    for (const [adSetIndex, adSetDef] of (config.ad_sets || []).entries()) {
        // Support "existing:<adset_id>" in name to add ads to an existing ad set
        const existingAdsetId = adSetDef.existing_adset_id || (adSetDef.name?.startsWith("existing:") ? adSetDef.name.split(":")[1] : null);
        let targetingSpec = {};
        if (!existingAdsetId) {
            targetingSpec = config.targeting_specs?.[adSetIndex] || (await buildMetaTargetingSpec(adSetDef.targeting || {}, adSetDef.targeting_raw)).spec;
        }

        const adSetBody = metaBuild.buildAdSetBody(adSetDef, { campaignId: results.campaign.id, cbo: config.cbo, targetingSpec });
        if (!adSetBody.promoted_object && adSetBody.optimization_goal === "OFFSITE_CONVERSIONS") {
            const pixels = await getMetaPixels(accountId);
            if (pixels.length === 1) {
                adSetBody.promoted_object = { pixel_id: pixels[0].id, custom_event_type: "LEAD" };
                results.auto_pixel = { id: pixels[0].id, name: pixels[0].name };
            } else if (pixels.length > 1) {
                results.available_pixels = pixels;
                throw new Error(`Multiple pixels found — pass promoted_object: {pixel_id: "...", custom_event_type: "Lead"}. Available: ${pixels.map(p => `${p.name} (${p.id})`).join(", ")}`);
            }
        }

        let adSetId;
        if (existingAdsetId) {
            // Use existing ad set — skip creation
            adSetId = existingAdsetId;
            results.debug.push({ step: "adset_reuse", name: adSetDef.name, id: adSetId });
        } else {
            let adSetRes;
            try {
                results.debug.push({ step: "adset", name: adSetDef.name, body: adSetBody });
                adSetRes = await metaPost(`${accountId}/adsets`, adSetBody);
            } catch (e) {
                e.message = `Ad set "${adSetDef.name}" creation failed: ${e.message}`;
                if (e.metaBody) e.message += ` | Request body: ${JSON.stringify(e.metaBody)}`;
                throw e;
            }
            adSetId = adSetRes.id;
        }
        const adSetResult = { name: adSetDef.name, id: adSetId, ads: [], existing: !!existingAdsetId };

        // Step 3: Create ads (creative + ad for each)
        for (const adDef of (adSetDef.ads || [])) {
            let storySpec;
            let assetFeedSpec = null;
            if (adDef.asset_feed_spec) {
                // Dynamic creative / flexible format: assets and copy live in
                // asset_feed_spec; object_story_spec only carries identity.
                assetFeedSpec = metaBuild.buildAssetFeedSpec(adDef, { dynamicCreative: !!adSetDef.is_dynamic_creative });
                storySpec = { page_id: pageId };
            } else if (adDef.placement_videos?.length) {
                const placementVideos = require('./src/meta-placement-videos');
                const { variants } = placementVideos.validateVideoVariants(adDef.placement_videos);
                const thumbs = new Map();
                const thumbFor = async (videoId, explicit) => {
                    if (explicit) return { thumbnail_hash: explicit };
                    if (!thumbs.has(videoId)) {
                        let hash = null;
                        try { hash = await uploadMetaVideoThumbnail(accountId, videoId); }
                        catch (e) { results.debug.push({ step: "thumbnail_auto", video_id: videoId, error: e.message }); }
                        thumbs.set(videoId, hash);
                    }
                    return thumbs.get(videoId) ? { thumbnail_hash: thumbs.get(videoId) } : {};
                };
                const withThumbs = [];
                for (const v of variants) withThumbs.push({ ...v, ...await thumbFor(v.video_id, v.image_hash) });
                assetFeedSpec = placementVideos.buildPlacementVideoFeedSpec({
                    defaultVideo: { video_id: adDef.video_id, ...await thumbFor(adDef.video_id, adDef.image_hash) },
                    variants: withThumbs,
                    copy: { body: adDef.primary_text, title: adDef.headline, description: adDef.description || "", link: adDef.url, cta: adDef.cta || "LEARN_MORE" },
                });
                storySpec = { page_id: pageId };
            } else if (adDef.video_id) {
                let videoThumbHash = adDef.image_hash || null;
                if (!videoThumbHash) {
                    try {
                        videoThumbHash = await uploadMetaVideoThumbnail(accountId, adDef.video_id);
                    } catch (e) {
                        results.debug.push({ step: "thumbnail_auto", video_id: adDef.video_id, error: e.message });
                    }
                }
                storySpec = {
                    page_id: pageId,
                    video_data: {
                        message: adDef.primary_text,
                        video_id: adDef.video_id,
                        title: adDef.headline,
                        link_description: adDef.description || "",
                        call_to_action: {
                            type: adDef.cta || "LEARN_MORE",
                            value: { link: adDef.url },
                        },
                        ...(videoThumbHash ? { image_hash: videoThumbHash } : {}),
                    },
                };
            } else if (adDef.carousel_cards?.length) {
                const childAttachments = adDef.carousel_cards.map(card => ({
                    image_hash: card.image_hash,
                    link: card.url || adDef.url,
                    name: card.headline || adDef.headline,
                    description: card.description || adDef.description || "",
                    call_to_action: { type: card.cta || adDef.cta || "LEARN_MORE", value: { link: card.url || adDef.url } },
                }));
                storySpec = {
                    page_id: pageId,
                    link_data: {
                        message: adDef.primary_text,
                        link: adDef.url,
                        child_attachments: childAttachments,
                        multi_share_end_card: false,
                    },
                };
            } else {
                storySpec = {
                    page_id: pageId,
                    link_data: {
                        message: adDef.primary_text,
                        link: adDef.url,
                        name: adDef.headline,
                        description: adDef.description || "",
                        call_to_action: {
                            type: adDef.cta || "LEARN_MORE",
                            value: { link: adDef.url },
                        },
                    },
                };
                if (adDef.image_hash) storySpec.link_data.image_hash = adDef.image_hash;
            }

            if (instagramAccountId) storySpec.instagram_user_id = instagramAccountId;

            // Creative is embedded inline on the ad call (not created standalone and
            // swapped in) so Ads Manager's edit form shows headline/description.
            let creative;
            if (adDef.creative_id) {
                creative = { creative_id: adDef.creative_id };
                results.debug.push({ step: "creative_reuse", name: adDef.name, creative_id: adDef.creative_id });
            } else {
                creative = adDef.object_story_id
                    ? { name: `${adDef.name} Creative`, object_story_id: adDef.object_story_id }
                    : { name: `${adDef.name} Creative`, object_story_spec: storySpec };
                if (assetFeedSpec) creative.asset_feed_spec = assetFeedSpec;
                creative.contextual_multi_ads = JSON.stringify({ enroll_status: "OPT_OUT" });
                creative.url_tags = adDef.url_tags || adSetDef.url_tags || DEFAULT_META_URL_TAGS;
                if (adDef.lead_gen_form_id) creative.lead_gen_form_id = adDef.lead_gen_form_id;
            }

            try {
                const adBody = { name: adDef.name, adset_id: adSetId, creative, status: "PAUSED" };
                results.debug.push({ step: "ad", name: adDef.name, body: adBody });
                const adRes = await metaPost(`${accountId}/ads`, adBody);
                let finalCreativeId = adDef.creative_id;
                if (!finalCreativeId) {
                    try {
                        finalCreativeId = (await metaGet(adRes.id, { fields: "creative" })).creative?.id;
                    } catch (e) {
                        results.debug.push({ step: "creative_lookup", ad_id: adRes.id, error: e.message });
                    }
                }
                adSetResult.ads.push({ name: adDef.name, ad_id: adRes.id, creative_id: finalCreativeId, url_tags: creative.url_tags });
            } catch (e) {
                e.message = `Ad "${adDef.name}" creation failed: ${e.message}`;
                if (e.metaBody) e.message += ` | Request body: ${JSON.stringify(e.metaBody)}`;
                throw e;
            }
        }

        results.ad_sets.push(adSetResult);
    }

    return results;
}

// ── Google Analytics 4 ───────────────────────────────────────────────────────
function getGA4DateRange(range) {
    const { today, month_start } = getDateInfo();
    const [y, m] = today.split("-").map(Number);
    const fmt = dt => dt.toISOString().split("T")[0];
    switch (range) {
        case "THIS_MONTH":   return { startDate: month_start, endDate: "today" };
        case "LAST_MONTH":   return { startDate: fmt(new Date(Date.UTC(y, m - 2, 1))), endDate: fmt(new Date(Date.UTC(y, m - 1, 0))) };
        case "LAST_7_DAYS":  return { startDate: "7daysAgo",  endDate: "yesterday" };
        case "LAST_30_DAYS": return { startDate: "30daysAgo", endDate: "yesterday" };
        case "LAST_90_DAYS":  return { startDate: "90daysAgo", endDate: "yesterday" };
        case "YEAR_TO_DATE": return { startDate: `${y}-01-01`, endDate: "yesterday" };
        default:             return { startDate: "30daysAgo", endDate: "yesterday" };
    }
}

const GA4_DIMENSION_MAP = {
    channel:       "sessionDefaultChannelGroup",
    source_medium: "sessionSourceMedium",
    landing_page:  "landingPagePlusQueryString",
    device:        "deviceCategory",
    date:          "date",
    campaign:      "sessionGoogleAdsCampaignName",
};

async function fetchGA4Report(token, propertyId, dateRange, breakdownBy = "channel", customStart, customEnd) {
    const { startDate, endDate } = (dateRange === "CUSTOM" && customStart && customEnd)
        ? { startDate: customStart, endDate: customEnd }
        : getGA4DateRange(dateRange);
    const dimensionName = GA4_DIMENSION_MAP[breakdownBy] || GA4_DIMENSION_MAP.channel;

    const body = {
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: dimensionName }],
        metrics: [
            { name: "sessions" },
            { name: "totalUsers" },
            { name: "newUsers" },
            { name: "screenPageViews" },
            { name: "bounceRate" },
            { name: "averageSessionDuration" },
            { name: "engagementRate" },
            { name: "conversions" },
            { name: "totalRevenue" },
        ],
        orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
        limit: 50,
    };

    const resp = await fetchWithRetry(
        `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`,
        {
            method: "POST",
            headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }
    );
    const data = await resp.json();
    if (!resp.ok) {
        const msg = data?.error?.message || JSON.stringify(data);
        if (msg.includes("insufficient authentication scopes")) {
            throw new Error("GA4 scope missing — the current OAuth token was generated for Google Ads only. A new refresh token with analytics.readonly scope is needed.");
        }
        throw new Error(msg);
    }

    const dimHeaders = (data.dimensionHeaders || []).map(h => h.name);
    const metHeaders = (data.metricHeaders  || []).map(h => h.name);
    const rows = (data.rows || []).map(row => {
        const r = {};
        (row.dimensionValues || []).forEach((v, i) => r[dimHeaders[i]] = v.value);
        (row.metricValues    || []).forEach((v, i) => r[metHeaders[i]]  = v.value);
        return r;
    });

    // Totals
    const totals = data.totals?.[0];
    let summary = null;
    if (totals) {
        const mv = totals.metricValues || [];
        summary = {
            sessions:          parseInt(mv[0]?.value || 0),
            total_users:       parseInt(mv[1]?.value || 0),
            new_users:         parseInt(mv[2]?.value || 0),
            pageviews:         parseInt(mv[3]?.value || 0),
            bounce_rate:       (parseFloat(mv[4]?.value || 0) * 100).toFixed(1) + "%",
            avg_session_dur:   Math.round(parseFloat(mv[5]?.value || 0)) + "s",
            engagement_rate:   (parseFloat(mv[6]?.value || 0) * 100).toFixed(1) + "%",
            conversions:       parseFloat(mv[7]?.value || 0),
            revenue:           parseFloat(mv[8]?.value || 0),
        };
    }

    // Format rows
    const formatted = rows.map(r => ({
        [breakdownBy]:    r[dimHeaders[0]],
        sessions:         parseInt(r.sessions || 0),
        users:            parseInt(r.totalUsers || 0),
        new_users:        parseInt(r.newUsers || 0),
        pageviews:        parseInt(r.screenPageViews || 0),
        bounce_rate:      (parseFloat(r.bounceRate || 0) * 100).toFixed(1) + "%",
        avg_duration:     Math.round(parseFloat(r.averageSessionDuration || 0)) + "s",
        engagement_rate:  (parseFloat(r.engagementRate || 0) * 100).toFixed(1) + "%",
        conversions:      parseFloat(r.conversions || 0),
        revenue:          parseFloat(r.totalRevenue || 0),
    }));

    return { summary, rows: formatted, date_range: { startDate, endDate } };
}

// ── Campaign performance ──────────────────────────────────────────────────────
// ── YouTube / VIDEO metrics ──────────────────────────────────────────────────
// API v24 names: video_trueview_views / video_trueview_view_rate /
// trueview_average_cpv (the old video_views / video_view_rate / average_cpv are
// UNRECOGNIZED_FIELD in v24). Pulled in a separate query restricted to VIDEO
// campaigns so Search/Shopping/PMax queries are untouched.
const VIDEO_METRIC_FIELDS = `metrics.cost_micros, metrics.impressions,
       metrics.video_trueview_views, metrics.video_trueview_view_rate, metrics.trueview_average_cpv,
       metrics.video_quartile_p25_rate, metrics.video_quartile_p50_rate,
       metrics.video_quartile_p75_rate, metrics.video_quartile_p100_rate`;

async function fetchGoogleVideoRows(token, customerId, mccId, dateClause, extraSelect = "") {
    return googleSearch(token, customerId, mccId, `
        SELECT campaign.name${extraSelect ? ", " + extraSelect : ""},
               ${VIDEO_METRIC_FIELDS}
        FROM campaign
        WHERE segments.date ${dateClause}
          AND campaign.advertising_channel_type = 'VIDEO'
          AND metrics.impressions > 0`);
}

// Aggregate video rows: counts sum; rates are impression-weighted; avg CPV is
// view-weighted (matches Google's cost/views definition).
function emptyVideoAgg() { return { spend: 0, impressions: 0, views: 0, cpvMicrosXViews: 0, vr: 0, q25: 0, q50: 0, q75: 0, q100: 0 }; }
function addVideoAgg(a, m) {
    const impr  = parseInt(m.impressions || 0);
    const views = parseInt(m.videoTrueviewViews || 0);
    a.spend          += parseInt(m.costMicros || 0) / 1_000_000;
    a.impressions    += impr;
    a.views          += views;
    a.cpvMicrosXViews += parseFloat(m.trueviewAverageCpv || 0) * views;
    a.vr   += parseFloat(m.videoTrueviewViewRate || 0) * impr;
    a.q25  += parseFloat(m.videoQuartileP25Rate || 0) * impr;
    a.q50  += parseFloat(m.videoQuartileP50Rate || 0) * impr;
    a.q75  += parseFloat(m.videoQuartileP75Rate || 0) * impr;
    a.q100 += parseFloat(m.videoQuartileP100Rate || 0) * impr;
    return a;
}
// Output shape: views, view_rate %, avg_cpv $ (Google's, from micros), cpv $ (spend/views), quartile %s.
function shapeVideoAgg(a, spend = a.spend) {
    const pct = x => a.impressions > 0 ? (x / a.impressions * 100).toFixed(2) + "%" : null;
    return {
        views:        a.views,
        view_rate:    pct(a.vr),
        avg_cpv:      a.views > 0 ? Math.round(a.cpvMicrosXViews / a.views / 1_000_000 * 10000) / 10000 : null,
        cpv:          a.views > 0 ? Math.round(spend / a.views * 10000) / 10000 : null,
        quartile_p25:  pct(a.q25),
        quartile_p50:  pct(a.q50),
        quartile_p75:  pct(a.q75),
        quartile_p100: pct(a.q100),
    };
}

// ── Placements (YouTube / Display) ────────────────────────────────────────────
// group_placement_view = channel/domain/app level; detail_placement_view = individual
// YouTube videos and pages. Both carry video metrics, so VIDEO campaigns report views/CPV.
const PLACEMENT_VIEWS = {
    channel: { resource: "group_placement_view",  extra: "" },
    detail:  { resource: "detail_placement_view", extra: ", detail_placement_view.group_placement_target_url" },
};

async function fetchPlacementPerformance(token, customerId, mccId, dateClause, view, campaignFilter, topN, minImpressions) {
    const v = PLACEMENT_VIEWS[view];
    const nameClause = campaignFilter
        ? `AND campaign.name LIKE '%${String(campaignFilter).replace(/[\\'%_]/g, c => "\\" + c)}%'`
        : "";
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT ${v.resource}.display_name, ${v.resource}.placement, ${v.resource}.placement_type,
               ${v.resource}.target_url${v.extra},
               metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions,
               metrics.video_trueview_views, metrics.video_trueview_view_rate, metrics.trueview_average_cpv
        FROM ${v.resource}
        WHERE segments.date ${dateClause}
          AND metrics.impressions > 0 ${nameClause}`);

    // One row per placement per day-range; roll up by placement key.
    const byKey = new Map();
    const totals = { agg: emptyVideoAgg(), clicks: 0, conversions: 0 };
    for (const r of rows) {
        const p = r[v.resource === "group_placement_view" ? "groupPlacementView" : "detailPlacementView"] || {};
        const key = p.placement || p.displayName || "(unknown)";
        if (!byKey.has(key)) {
            byKey.set(key, {
                name: p.displayName || key, placement: key, type: p.placementType || null,
                url: p.targetUrl || null,
                ...(p.groupPlacementTargetUrl ? { channel_url: p.groupPlacementTargetUrl } : {}),
                agg: emptyVideoAgg(), clicks: 0, conversions: 0,
            });
        }
        const e = byKey.get(key);
        addVideoAgg(e.agg, r.metrics || {});
        addVideoAgg(totals.agg, r.metrics || {});
        const c = parseInt(r.metrics?.clicks || 0), cv = parseFloat(r.metrics?.conversions || 0);
        e.clicks += c; e.conversions += cv; totals.clicks += c; totals.conversions += cv;
    }

    const all = [...byKey.values()]
        .filter(e => e.agg.impressions >= minImpressions)
        .sort((a, b) => b.agg.spend - a.agg.spend);
    const shown = all.slice(0, topN);
    const shape = e => ({
        spend:       Math.round(e.agg.spend * 100) / 100,
        impressions: e.agg.impressions,
        clicks:      e.clicks,
        ctr:         e.agg.impressions > 0 ? (e.clicks / e.agg.impressions * 100).toFixed(2) + "%" : "0.00%",
        conversions: Math.round(e.conversions * 100) / 100,
        ...(({ views, view_rate, avg_cpv, cpv }) => ({ views, view_rate, avg_cpv, cpv }))(shapeVideoAgg(e.agg)),
    });
    return {
        placements: shown.map(e => ({
            name: e.name, type: e.type, placement: e.placement, url: e.url,
            ...(e.channel_url ? { channel_url: e.channel_url } : {}),
            ...shape(e),
        })),
        totals: { ...shape(totals), placements_total: byKey.size },
        returned: {
            rows_returned:  shown.length,
            rows_matching:  all.length,
            truncated:      all.length > shown.length,
            spend_returned: Math.round(shown.reduce((s, e) => s + e.agg.spend, 0) * 100) / 100,
        },
    };
}

async function fetchGoogleCampaignPerf(token, customerId, mccId, dateRange, startDate, endDate, segmentBy) {
    const dateClause = resolveGaqlDateClause(dateRange, startDate, endDate);
    // all_conversion_action uses all_conversions so secondary (non-bidding) actions show up too
    const allConvs     = segmentBy === "all_conversion_action";
    const byConvAction = segmentBy === "conversion_action" || allConvs;

    if (segmentBy === "ad_group") {
        const [rows, videoRows] = await Promise.all([
            googleSearch(token, customerId, mccId, `
                SELECT campaign.name, campaign.status, campaign.advertising_channel_type,
                       ad_group.id, ad_group.name, ad_group.status,
                       metrics.cost_micros, metrics.impressions, metrics.clicks,
                       metrics.conversions, metrics.conversions_value
                FROM ad_group
                WHERE segments.date ${dateClause}
                  AND metrics.impressions > 0
                ORDER BY metrics.cost_micros DESC`),
            googleSearch(token, customerId, mccId, `
                SELECT ad_group.id, ${VIDEO_METRIC_FIELDS}
                FROM ad_group
                WHERE segments.date ${dateClause}
                  AND campaign.advertising_channel_type = 'VIDEO'
                  AND metrics.impressions > 0`).catch(() => []),
        ]);
        const videoAgg = {};
        for (const r of videoRows) {
            const id = r.adGroup.id;
            addVideoAgg(videoAgg[id] || (videoAgg[id] = emptyVideoAgg()), r.metrics);
        }
        return rows.map(r => {
            const m      = r.metrics;
            const spend  = parseInt(m.costMicros || 0) / 1_000_000;
            const impr   = parseInt(m.impressions || 0);
            const clicks = parseInt(m.clicks || 0);
            const convs  = parseFloat(m.conversions || 0);
            const val    = parseFloat(m.conversionsValue || 0);
            const out = {
                campaign:        r.campaign.name,
                campaign_status: r.campaign.status,
                type:            r.campaign.advertisingChannelType,
                ad_group:        r.adGroup.name,
                ad_group_id:     r.adGroup.id,
                status:          r.adGroup.status,
                spend:           Math.round(spend * 100) / 100,
                impressions:     impr,
                clicks,
                ctr:             impr > 0 ? (clicks / impr * 100).toFixed(2) + "%" : "0.00%",
                avg_cpc:         clicks > 0 ? "$" + (spend / clicks).toFixed(2) : null,
                conversions:     convs,
                conv_value:      Math.round(val * 100) / 100,
                cpa:             convs > 0 ? Math.round(spend / convs * 100) / 100 : null,
            };
            const v = videoAgg[r.adGroup.id];
            if (v) {
                Object.assign(out, shapeVideoAgg(v, spend));
                // Impressions that played to 100% (Google's p100 rate x impressions).
                out.est_completed_views = Math.round(v.q100);
            }
            return out;
        });
    }

    if (byConvAction) {
        const convMetric = allConvs ? "all_conversions" : "conversions";
        const [rows, primary] = await Promise.all([
            googleSearch(token, customerId, mccId, `
                SELECT campaign.name, campaign.status, campaign.advertising_channel_type,
                       segments.conversion_action, segments.conversion_action_name,
                       segments.conversion_action_category,
                       metrics.${convMetric}, metrics.${convMetric}_value
                FROM campaign
                WHERE segments.date ${dateClause}
                  AND metrics.${convMetric} > 0
                ORDER BY metrics.${convMetric} DESC`),
            allConvs
                ? googleSearch(token, customerId, mccId, `
                    SELECT conversion_action.resource_name, conversion_action.primary_for_goal
                    FROM conversion_action`).catch(() => [])
                : [],
        ]);
        const isPrimary = Object.fromEntries(primary.map(r =>
            [r.conversionAction.resourceName, !!r.conversionAction.primaryForGoal]));
        const byCampaign = {};
        for (const row of rows) {
            const name = row.campaign.name;
            if (!byCampaign[name]) {
                byCampaign[name] = {
                    campaign: name,
                    status:   row.campaign.status,
                    type:     row.campaign.advertisingChannelType,
                    conversion_actions: [],
                };
            }
            const convs   = parseFloat((allConvs ? row.metrics.allConversions : row.metrics.conversions) || 0);
            const convVal = parseFloat((allConvs ? row.metrics.allConversionsValue : row.metrics.conversionsValue) || 0);
            if (convs === 0 && convVal === 0) continue;
            const entry = {
                conversion_action: row.segments?.conversionActionName || "Unknown",
                category:          row.segments?.conversionActionCategory || null,
                conversions:       convs,
                conv_value:        Math.round(convVal * 100) / 100,
            };
            if (allConvs) entry.primary = isPrimary[row.segments?.conversionAction] ?? null;
            byCampaign[name].conversion_actions.push(entry);
        }
        for (const c of Object.values(byCampaign)) {
            c.conversion_actions.sort((a, b) => b.conversions - a.conversions);
        }
        return Object.values(byCampaign);
    }

    const [rows, videoRows] = await Promise.all([googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.status, campaign.advertising_channel_type,
               metrics.cost_micros, metrics.clicks, metrics.impressions,
               metrics.conversions, metrics.conversions_value,
               metrics.ctr, metrics.average_cpc, metrics.search_impression_share,
               metrics.search_budget_lost_impression_share,
               metrics.search_rank_lost_impression_share,
               metrics.search_top_impression_share,
               metrics.search_absolute_top_impression_share,
               metrics.search_budget_lost_top_impression_share,
               metrics.search_rank_lost_top_impression_share,
               metrics.search_budget_lost_absolute_top_impression_share,
               metrics.search_rank_lost_absolute_top_impression_share,
               metrics.search_exact_match_impression_share
        FROM campaign
        WHERE segments.date ${dateClause}
          AND metrics.impressions > 0
        ORDER BY metrics.cost_micros DESC`),
        // Video query failing must never break the main report
        fetchGoogleVideoRows(token, customerId, mccId, dateClause).catch(e => ({ error: e.message }))]);

    const videoByCampaign = {};
    if (Array.isArray(videoRows)) {
        for (const v of videoRows) videoByCampaign[v.campaign.resourceName] = v.metrics || {};
    }

    return rows.map(row => {
        const spend   = parseInt(row.metrics.costMicros || 0) / 1_000_000;
        const convs   = parseFloat(row.metrics.conversions || 0);
        const convVal = parseFloat(row.metrics.conversionsValue || 0);
        const cpa     = convs > 0 ? Math.round((spend / convs) * 100) / 100 : null;
        const roas    = spend > 0 && convVal > 0 ? Math.round((convVal / spend) * 100) / 100 : null;
        const vm      = videoByCampaign[row.campaign.resourceName];
        const video   = vm ? shapeVideoAgg(addVideoAgg(emptyVideoAgg(), vm), spend) : {};
        if (!vm && row.campaign.advertisingChannelType === "VIDEO" && videoRows?.error) video.video_metrics_error = videoRows.error;
        return {
            campaign:         row.campaign.name,
            status:           row.campaign.status,
            type:             row.campaign.advertisingChannelType,
            spend:            Math.round(spend * 100) / 100,
            ...video,
            clicks:           parseInt(row.metrics.clicks || 0),
            impressions:      parseInt(row.metrics.impressions || 0),
            ctr:              (parseFloat(row.metrics.ctr || 0) * 100).toFixed(2) + "%",
            avg_cpc:          "$" + (parseInt(row.metrics.averageCpc || 0) / 1_000_000).toFixed(2),
            conversions:      convs,
            conv_value:       Math.round(convVal * 100) / 100,
            cpa:              cpa ? "$" + cpa : null,
            roas:             roas,
            impression_share: row.metrics.searchImpressionShare || null,
            lost_is_budget:   row.metrics.searchBudgetLostImpressionShare ?? null,
            lost_is_rank:     row.metrics.searchRankLostImpressionShare ?? null,
            top_is:           row.metrics.searchTopImpressionShare ?? null,
            abs_top_is:       row.metrics.searchAbsoluteTopImpressionShare ?? null,
            lost_top_is_budget:     row.metrics.searchBudgetLostTopImpressionShare ?? null,
            lost_top_is_rank:       row.metrics.searchRankLostTopImpressionShare ?? null,
            lost_abs_top_is_budget: row.metrics.searchBudgetLostAbsoluteTopImpressionShare ?? null,
            lost_abs_top_is_rank:   row.metrics.searchRankLostAbsoluteTopImpressionShare ?? null,
            exact_match_is:   row.metrics.searchExactMatchImpressionShare ?? null,
        };
    });
}

async function fetchMetaCampaignPerf(accountId, datePreset, timeRange) {
    const params = new URLSearchParams({
        access_token: META_ACCESS_TOKEN,
        fields: "campaign_name,spend,clicks,impressions,ctr,cpc,actions,cost_per_action_type,purchase_roas",
        level: "campaign",
        limit: 100,
    });
    if (timeRange) {
        params.set("time_range", JSON.stringify(timeRange));
    } else {
        params.set("date_preset", datePreset);
    }
    const resp = await fetchWithRetry(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?${params}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);

    return (data.data || []).map(row => {
        const { leads, purchases, conversions: convs } = metaConversions(row.actions);
        const spend     = parseFloat(row.spend || 0);
        const roas      = row.purchase_roas?.[0]?.value ? parseFloat(row.purchase_roas[0].value) : null;
        const cpa       = convs > 0 ? Math.round((spend / convs) * 100) / 100 : null;
        return {
            campaign:    row.campaign_name,
            spend,
            clicks:      parseInt(row.clicks || 0),
            impressions: parseInt(row.impressions || 0),
            ctr:         parseFloat(row.ctr || 0).toFixed(2) + "%",
            avg_cpc:     "$" + parseFloat(row.cpc || 0).toFixed(2),
            leads,
            purchases,
            conversions: convs,
            cpa:         cpa ? "$" + cpa : null,
            roas,
        };
    });
}

// ── Monthly trend ─────────────────────────────────────────────────────────────
async function fetchGoogleMonthlyTrend(token, customerId, mccId, year) {
    const { today } = getDateInfo();
    const yearStart = `${year}-01-01`;
    const yearEnd = year < parseInt(today.slice(0, 4)) ? `${year}-12-31` : today;
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT segments.month,
               metrics.cost_micros, metrics.clicks, metrics.impressions,
               metrics.conversions, metrics.conversions_value
        FROM campaign
        WHERE segments.date BETWEEN '${yearStart}' AND '${yearEnd}'
        ORDER BY segments.month`);

    const byMonth = {};
    for (const row of rows) {
        const m = row.segments.month;
        if (!byMonth[m]) byMonth[m] = { month: m, spend: 0, clicks: 0, impressions: 0, conversions: 0, conv_value: 0 };
        byMonth[m].spend       += parseInt(row.metrics.costMicros || 0) / 1_000_000;
        byMonth[m].clicks      += parseInt(row.metrics.clicks || 0);
        byMonth[m].impressions += parseInt(row.metrics.impressions || 0);
        byMonth[m].conversions += parseFloat(row.metrics.conversions || 0);
        byMonth[m].conv_value  += parseFloat(row.metrics.conversionsValue || 0);
    }
    const months = Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month));
    let ytdSpend = 0, ytdConv = 0, ytdValue = 0;
    for (const m of months) {
        m.spend      = Math.round(m.spend * 100) / 100;
        m.conv_value = Math.round(m.conv_value * 100) / 100;
        m.conversions = Math.round(m.conversions * 10) / 10;
        m.cpa  = m.conversions > 0 ? Math.round((m.spend / m.conversions) * 100) / 100 : null;
        m.roas = m.spend > 0 && m.conv_value > 0 ? Math.round((m.conv_value / m.spend) * 100) / 100 : null;
        ytdSpend += m.spend; ytdConv += m.conversions; ytdValue += m.conv_value;
    }
    return {
        months,
        ytd_totals: {
            spend: Math.round(ytdSpend * 100) / 100,
            conversions: Math.round(ytdConv * 10) / 10,
            conv_value: Math.round(ytdValue * 100) / 100,
            cpa: ytdConv > 0 ? Math.round((ytdSpend / ytdConv) * 100) / 100 : null,
            roas: ytdSpend > 0 && ytdValue > 0 ? Math.round((ytdValue / ytdSpend) * 100) / 100 : null,
        },
    };
}

async function fetchMetaMonthlyTrend(accountId, year) {
    const { today } = getDateInfo();
    const since = `${year}-01-01`;
    const until = year < parseInt(today.slice(0, 4)) ? `${year}-12-31` : today;
    const params = new URLSearchParams({
        access_token: META_ACCESS_TOKEN,
        fields: "spend,clicks,impressions,actions,purchase_roas",
        time_range: JSON.stringify({ since, until }),
        time_increment: "monthly",
        level: "account",
        limit: 100,
    });
    const resp = await fetchWithRetry(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?${params}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);

    let ytdSpend = 0, ytdConv = 0;
    const months = (data.data || []).map(row => {
        const { conversions: convs } = metaConversions(row.actions);
        const spend = parseFloat(row.spend || 0);
        const cpa = convs > 0 ? Math.round((spend / convs) * 100) / 100 : null;
        ytdSpend += spend; ytdConv += convs;
        return {
            month: row.date_start,
            spend: Math.round(spend * 100) / 100,
            clicks: parseInt(row.clicks || 0),
            impressions: parseInt(row.impressions || 0),
            conversions: convs,
            cpa,
        };
    });
    return {
        months,
        ytd_totals: {
            spend: Math.round(ytdSpend * 100) / 100,
            conversions: ytdConv,
            cpa: ytdConv > 0 ? Math.round((ytdSpend / ytdConv) * 100) / 100 : null,
        },
    };
}

// ── Recommendations ────────────────────────────────────────────────────────────
async function fetchGoogleRecommendations(token, customerId, mccId) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT recommendation.type, recommendation.impact, recommendation.resource_name,
               recommendation.campaign_budget_recommendation,
               recommendation.keyword_recommendation,
               recommendation.target_cpa_opt_in_recommendation,
               recommendation.target_roas_opt_in_recommendation,
               recommendation.maximize_conversions_opt_in_recommendation,
               recommendation.responsive_search_ad_recommendation,
               recommendation.move_unused_budget_recommendation
        FROM recommendation`);

    const grouped = {};
    for (const row of rows) {
        const type = row.recommendation.type;
        if (!grouped[type]) grouped[type] = [];

        const rec = { type };

        if (row.recommendation.campaignBudgetRecommendation) {
            const r = row.recommendation.campaignBudgetRecommendation;
            rec.current_budget     = r.currentBudgetAmountMicros ? parseInt(r.currentBudgetAmountMicros) / 1_000_000 : null;
            rec.recommended_budget = r.recommendedBudgetAmountMicros ? parseInt(r.recommendedBudgetAmountMicros) / 1_000_000 : null;
        }
        if (row.recommendation.keywordRecommendation) {
            const r = row.recommendation.keywordRecommendation;
            rec.keyword    = r.keyword?.text;
            rec.match_type = r.keyword?.matchType;
        }
        if (row.recommendation.targetCpaOptInRecommendation) {
            const r = row.recommendation.targetCpaOptInRecommendation;
            rec.recommended_cpa = r.recommendedTargetCpaMicros ? parseInt(r.recommendedTargetCpaMicros) / 1_000_000 : null;
        }
        if (row.recommendation.targetRoasOptInRecommendation) {
            const r = row.recommendation.targetRoasOptInRecommendation;
            rec.recommended_roas = r.recommendedTargetRoas || null;
        }
        if (row.recommendation.impact) {
            const base      = row.recommendation.impact.baseMetrics || {};
            const potential = row.recommendation.impact.potentialMetrics || {};
            rec.impact = {
                clicks_change:      (parseInt(potential.clicks || 0) - parseInt(base.clicks || 0)),
                conversions_change: (parseFloat(potential.conversions || 0) - parseFloat(base.conversions || 0)).toFixed(1),
            };
        }
        grouped[type].push(rec);
    }

    return Object.entries(grouped).map(([type, recs]) => ({
        type,
        count: recs.length,
        details: recs.slice(0, 5),
    }));
}

// ── Keyword performance ───────────────────────────────────────────────────────
async function fetchGoogleKeywordPerf(token, customerId, mccId, dateRange, startDate, endDate) {
    const dateClause = resolveGaqlDateClause(dateRange, startDate, endDate);
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, ad_group.name,
               ad_group_criterion.keyword.text,
               ad_group_criterion.keyword.match_type,
               ad_group_criterion.quality_info.quality_score,
               ad_group_criterion.quality_info.search_predicted_ctr,
               ad_group_criterion.status,
               metrics.cost_micros, metrics.clicks, metrics.impressions,
               metrics.conversions, metrics.ctr, metrics.average_cpc,
               metrics.search_impression_share, metrics.search_top_impression_share,
               metrics.search_absolute_top_impression_share,
               metrics.search_rank_lost_impression_share,
               metrics.search_rank_lost_top_impression_share,
               metrics.search_rank_lost_absolute_top_impression_share,
               metrics.search_exact_match_impression_share
        FROM keyword_view
        WHERE segments.date ${dateClause}
          AND metrics.impressions > 0
        ORDER BY metrics.cost_micros DESC
        LIMIT 200`);

    return rows.map(row => ({
        keyword:          row.adGroupCriterion.keyword.text,
        match_type:       row.adGroupCriterion.keyword.matchType,
        campaign:         row.campaign.name,
        ad_group:         row.adGroup.name,
        status:           row.adGroupCriterion.status,
        quality_score:    row.adGroupCriterion.qualityInfo?.qualityScore ?? null,
        predicted_ctr:    row.adGroupCriterion.qualityInfo?.searchPredictedCtr ?? null,
        spend:            Math.round(parseInt(row.metrics.costMicros || 0) / 1_000_000 * 100) / 100,
        clicks:           parseInt(row.metrics.clicks || 0),
        impressions:      parseInt(row.metrics.impressions || 0),
        ctr:              (parseFloat(row.metrics.ctr || 0) * 100).toFixed(2) + "%",
        avg_cpc:          "$" + (parseInt(row.metrics.averageCpc || 0) / 1_000_000).toFixed(2),
        conversions:      parseFloat(row.metrics.conversions || 0),
        impression_share: row.metrics.searchImpressionShare ?? null,
        top_is:           row.metrics.searchTopImpressionShare ?? null,
        abs_top_is:       row.metrics.searchAbsoluteTopImpressionShare ?? null,
        lost_is_rank:     row.metrics.searchRankLostImpressionShare ?? null,
        lost_top_is_rank:     row.metrics.searchRankLostTopImpressionShare ?? null,
        lost_abs_top_is_rank: row.metrics.searchRankLostAbsoluteTopImpressionShare ?? null,
        exact_match_is:   row.metrics.searchExactMatchImpressionShare ?? null,
    }));
}

// ── Meta date resolver ───────────────────────────────────────────────────────
function resolveMetaDateOpts(dateRange, startDate, endDate, presetMap) {
    if (dateRange === "CUSTOM" && startDate && endDate) {
        return { preset: null, timeRange: { since: startDate, until: endDate } };
    }
    return { preset: presetMap[dateRange] || "this_month", timeRange: null };
}

// ── GAQL date clause resolver ────────────────────────────────────────────────
function resolveGaqlDateClause(dateRange, startDate, endDate) {
    if (dateRange === "YEAR_TO_DATE") {
        const { today, yesterday } = getDateInfo();
        const yearStart = `${today.slice(0, 4)}-01-01`;
        const end = yesterday >= yearStart ? yesterday : today;
        return `BETWEEN '${yearStart}' AND '${end}'`;
    }
    if (dateRange === "LAST_90_DAYS") {
        const { yesterday } = getDateInfo();
        const d = new Date(yesterday);
        d.setDate(d.getDate() - 89);
        return `BETWEEN '${d.toISOString().slice(0, 10)}' AND '${yesterday}'`;
    }
    if (dateRange === "CUSTOM" && startDate && endDate) {
        return `BETWEEN '${startDate}' AND '${endDate}'`;
    }
    return `DURING ${dateRange}`;
}

// ── Period comparison helpers ─────────────────────────────────────────────────
function getCompareDateRanges(comparison, today = getDateInfo().today) {
    const month_start = today.slice(0, 8) + "01";
    const [y, m, d] = today.split("-").map(Number);
    const fmt = dt => dt.toISOString().split("T")[0];
    const shift = n => fmt(new Date(Date.UTC(y, m - 1, d + n)));

    if (comparison === "mtd_vs_prior_mtd") {
        const count = Math.min(d - 1, new Date(Date.UTC(y, m - 1, 0)).getUTCDate());
        if (!count) throw new Error("No complete days this month. Use last_7_days_vs_prior_7_days.");
        return {
            p1: { start: month_start, end: shift(count - d), label: "This month, first " + count + " days" },
            p2: { start: fmt(new Date(Date.UTC(y, m - 2, 1))), end: fmt(new Date(Date.UTC(y, m - 2, count))), label: "Prior month, first " + count + " days" },
        };
    }
    if (comparison === "this_month_vs_last_month") {
        return {
            p1: { start: month_start,                     end: shift(-1),                        label: "This Month MTD" },
            p2: { start: fmt(new Date(Date.UTC(y, m - 2, 1))), end: fmt(new Date(Date.UTC(y, m - 1, 0))), label: "Last Month (Full)" },
        };
    }
    if (comparison === "last_7_days_vs_prior_7_days") {
        return {
            p1: { start: shift(-7), end: shift(-1), label: "Last 7 Days" },
            p2: { start: shift(-14), end: shift(-8), label: "Prior 7 Days" },
        };
    }
    if (comparison === "last_30_days_vs_prior_30_days") {
        return {
            p1: { start: shift(-30), end: shift(-1), label: "Last 30 Days" },
            p2: { start: shift(-60), end: shift(-31), label: "Prior 30 Days" },
        };
    }
    if (comparison === "year_over_year") {
        return {
            p1: { start: `${y}-01-01`,     end: shift(-1),                                label: `${y} YTD` },
            p2: { start: `${y - 1}-01-01`, end: fmt(new Date(Date.UTC(y - 1, m - 1, d - 1))), label: `${y - 1} Same Period` },
        };
    }
    throw new Error(`Unknown comparison: ${comparison}`);
}

async function fetchGoogleMetricsForRange(token, customerId, mccId, startDate, endDate) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT metrics.cost_micros, metrics.clicks, metrics.impressions,
               metrics.conversions, metrics.conversions_value
        FROM campaign
        WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'
          AND metrics.impressions > 0`);

    let spend = 0, clicks = 0, impressions = 0, conversions = 0, convValue = 0;
    for (const row of rows) {
        spend       += parseInt(row.metrics.costMicros || 0) / 1_000_000;
        clicks      += parseInt(row.metrics.clicks || 0);
        impressions += parseInt(row.metrics.impressions || 0);
        conversions += parseFloat(row.metrics.conversions || 0);
        convValue   += parseFloat(row.metrics.conversionsValue || 0);
    }
    const cpa  = conversions > 0 ? Math.round((spend / conversions) * 100) / 100 : null;
    const roas = spend > 0 && convValue > 0 ? Math.round((convValue / spend) * 100) / 100 : null;

    return {
        spend:       Math.round(spend * 100) / 100,
        clicks,
        impressions,
        ctr:         impressions > 0 ? (clicks / impressions * 100).toFixed(2) + "%" : "0%",
        avg_cpc:     clicks > 0 ? "$" + (spend / clicks).toFixed(2) : null,
        conversions: Math.round(conversions * 10) / 10,
        conv_value:  Math.round(convValue * 100) / 100,
        cpa,
        roas,
    };
}

async function fetchMetaMetricsForRange(accountId, startDate, endDate) {
    const params = new URLSearchParams({
        access_token: META_ACCESS_TOKEN,
        fields: "spend,clicks,impressions,ctr,cpc,actions,purchase_roas",
        time_range: JSON.stringify({ since: startDate, until: endDate }),
        level: "account",
    });
    const resp = await fetchWithRetry(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?${params}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);

    const row     = data.data?.[0] || {};
    const { conversions: convs } = metaConversions(row.actions);
    const spend   = parseFloat(row.spend || 0);
    const roas    = row.purchase_roas?.[0]?.value ? parseFloat(row.purchase_roas[0].value) : null;
    const cpa     = convs > 0 ? Math.round((spend / convs) * 100) / 100 : null;

    return {
        spend,
        clicks:      parseInt(row.clicks || 0),
        impressions: parseInt(row.impressions || 0),
        ctr:         parseFloat(row.ctr || 0).toFixed(2) + "%",
        avg_cpc:     row.cpc ? "$" + parseFloat(row.cpc).toFixed(2) : null,
        conversions: convs,
        cpa,
        roas,
    };
}

function pctChange(current, prior) {
    if (prior == null || prior === 0) return current > 0 ? "new" : "—";
    const p = ((current - prior) / Math.abs(prior)) * 100;
    return (p >= 0 ? "+" : "") + p.toFixed(1) + "%";
}

// ── Search terms ──────────────────────────────────────────────────────────────
async function fetchSearchTerms(token, customerId, mccId, dateRange, startDate, endDate) {
    const dateClause = resolveGaqlDateClause(dateRange, startDate, endDate);
    const campRows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, ad_group.name,
               metrics.cost_micros, metrics.clicks, metrics.impressions,
               metrics.conversions, metrics.average_cpc, metrics.ctr
        FROM ad_group
        WHERE segments.date ${dateClause} AND metrics.impressions > 0
        ORDER BY metrics.cost_micros DESC`);

    const termRows = await googleSearch(token, customerId, mccId, `
        SELECT search_term_view.search_term, search_term_view.status, search_term_view.resource_name,
               campaign.name, ad_group.name, metrics.cost_micros, metrics.clicks,
               metrics.impressions, metrics.conversions, metrics.ctr, metrics.average_cpc
        FROM search_term_view
        WHERE segments.date ${dateClause} AND metrics.impressions > 0
        ORDER BY metrics.cost_micros DESC`);

    // Stabilize page boundaries for ties when the provider returns the same data.
    termRows.sort((a, b) => Number(b.metrics.costMicros) - Number(a.metrics.costMicros) ||
        String(a.searchTermView.resourceName).localeCompare(String(b.searchTermView.resourceName)));
    const terms = termRows.map(row => ({
        term:        row.searchTermView.searchTerm,
        ad_group:    row.adGroup?.name,
        status:      row.searchTermView.status || "",
        campaign:    row.campaign.name,
        cost:        parseInt(row.metrics.costMicros || 0) / 1_000_000,
        clicks:      parseInt(row.metrics.clicks || 0),
        impressions: parseInt(row.metrics.impressions || 0),
        convs:       parseFloat(row.metrics.conversions || 0),
        ctr:         (parseFloat(row.metrics.ctr || 0) * 100).toFixed(1) + "%",
        avg_cpc:     (parseInt(row.metrics.averageCpc || 0) / 1_000_000).toFixed(2),
    }));

    const campaigns = campRows.map(row => ({
        campaign: row.campaign.name,
        ad_group: row.adGroup.name,
        cost:     (parseInt(row.metrics.costMicros || 0) / 1_000_000).toFixed(2),
        clicks:   parseInt(row.metrics.clicks || 0),
        ctr:      (parseFloat(row.metrics.ctr || 0) * 100).toFixed(1) + "%",
        avg_cpc:  (parseInt(row.metrics.averageCpc || 0) / 1_000_000).toFixed(2),
        convs:    parseFloat(row.metrics.conversions || 0),
    }));

    return { terms, campaigns };
}

function searchTermPage({ terms, campaigns }, { limit = 100, offset = 0, summary_only = false }) {
    const candidates = terms.filter(t => t.cost > 3 && t.convs === 0);
    const converting = terms.filter(t => t.convs > 0);
    const page = summary_only ? [] : terms.slice(offset, offset + limit);
    const totals = rows => ({ count: rows.length, cost: Math.round(rows.reduce((sum, t) => sum + t.cost, 0) * 100) / 100 });
    const warnings = [];
    if (summary_only || page.length < terms.length) warnings.push("Detail is a sample or omitted. Totals include all provider-returned rows.");
    if (candidates.length > 25) warnings.push("wasted shows 25 of " + candidates.length + " review candidates.");
    if (converting.length > 100 || campaigns.length > 100) warnings.push("Converting and campaign lists show at most 100 rows each.");
    return {
        total_terms: terms.length, source_row_limit: null, possibly_truncated: warnings.length > 0,
        totals: { reported: totals(terms), displayed: totals(page), candidates: totals(candidates), converting: totals(converting) },
        offset, next_offset: !summary_only && offset + limit < terms.length ? offset + limit : null,
        warnings, review_note: "Rows over $3 with zero recorded conversions require intent and lag review before exclusion. Provider-hidden queries are unavailable.",
        campaigns: campaigns.slice(0, 100), campaign_rows: campaigns.length,
        wasted: candidates.slice(0, 25), converting: converting.slice(0, 100),
        ...(!summary_only && { all_terms: page }),
    };
}

// ── PMax search terms + DSA/catch-all fallback ───────────────────────────────
async function fetchPmaxSearchTermInsights(token, customerId, mccId, dateRange, startDate, endDate, topN = 50) {
    const dateClause = resolveGaqlDateClause(dateRange, startDate, endDate);
    const mapTerm = (row, source) => ({
        term:         row.campaignSearchTermView?.searchTerm || row.searchTermView?.searchTerm,
        campaign:     row.campaign.name,
        source,
        cost:         parseInt(row.metrics.costMicros || 0) / 1_000_000,
        clicks:       parseInt(row.metrics.clicks || 0),
        impressions:  parseInt(row.metrics.impressions || 0),
        convs:        parseFloat(row.metrics.conversions || 0),
        conv_value:   parseFloat(row.metrics.conversionsValue || 0),
        ctr:          (parseFloat(row.metrics.ctr || 0) * 100).toFixed(1) + "%",
        avg_cpc:      (parseInt(row.metrics.averageCpc || 0) / 1_000_000).toFixed(2),
    });

    // Primary: PMax search terms via campaign_search_term_view
    let pmaxTerms = [];
    let pmaxError = null;
    try {
        const pmaxRows = await googleSearch(token, customerId, mccId, `
            SELECT campaign_search_term_view.search_term,
                   campaign.name,
                   metrics.cost_micros, metrics.clicks, metrics.impressions,
                   metrics.conversions, metrics.conversions_value,
                   metrics.ctr, metrics.average_cpc
            FROM campaign_search_term_view
            WHERE segments.date ${dateClause}
              AND metrics.impressions > 0
            ORDER BY metrics.impressions DESC`);
        pmaxTerms = pmaxRows.map(r => mapTerm(r, "pmax"));
    } catch (e) {
        pmaxError = e.message;
    }

    // Secondary: DSA / catch-all search terms running alongside PMax
    let dsaTerms = [];
    try {
        const dsaRows = await googleSearch(token, customerId, mccId, `
            SELECT search_term_view.search_term, search_term_view.status,
                   campaign.name,
                   metrics.cost_micros, metrics.clicks, metrics.impressions,
                   metrics.conversions, metrics.conversions_value,
                   metrics.ctr, metrics.average_cpc
            FROM search_term_view
            WHERE segments.date ${dateClause}
              AND metrics.impressions > 0
              AND campaign.advertising_channel_type IN ('MULTI_CHANNEL', 'SEARCH')
            ORDER BY metrics.cost_micros DESC LIMIT 500`);
        dsaTerms = dsaRows.map(r => {
            const t = mapTerm(r, "dsa");
            t.status = r.searchTermView.status || "";
            return t;
        });
    } catch (_) {}

    const result = {};

    // Every list below is capped and a rollup is returned alongside it. Dumping
    // the full term list overflows a model context window on busy accounts.
    const summarise = (terms, label) => {
        const totals = terms.reduce((a, t) => ({
            spend: a.spend + t.cost, clicks: a.clicks + t.clicks,
            impressions: a.impressions + t.impressions,
            conversions: a.conversions + t.convs, conv_value: a.conv_value + t.conv_value,
        }), { spend: 0, clicks: 0, impressions: 0, conversions: 0, conv_value: 0 });
        const bySpend  = [...terms].sort((a, b) => b.cost - a.cost);
        const wastedAll = bySpend.filter(t => t.cost > 3 && t.convs === 0);
        const convAll   = [...terms].filter(t => t.convs > 0).sort((a, b) => b.convs - a.convs);
        const wastedSpend = wastedAll.reduce((s, t) => s + t.cost, 0);
        return {
            total: terms.length,
            totals: {
                spend:       Math.round(totals.spend * 100) / 100,
                clicks:      totals.clicks,
                impressions: totals.impressions,
                conversions: Math.round(totals.conversions * 100) / 100,
                conv_value:  Math.round(totals.conv_value * 100) / 100,
            },
            wasted_spend_total: Math.round(wastedSpend * 100) / 100,
            wasted_terms_total: wastedAll.length,
            review_note: "Zero-conversion spend is a review candidate, not proof of waste. Check brand intent, sample size, and conversion lag before adding negatives.",
            converting_total:   convAll.length,
            top_terms:  bySpend.slice(0, topN),
            wasted:     wastedAll.slice(0, topN),
            converting: convAll.slice(0, topN),
            truncated:  terms.length > topN,
            note:       terms.length > topN
                ? `Showing the top ${topN} ${label} terms by spend. Totals above cover all ${terms.length}. Raise top_n for more.`
                : undefined,
        };
    };

    if (pmaxTerms.length > 0) {
        result.pmax_terms = summarise(pmaxTerms, "PMax");
    } else {
        result.pmax_terms = { total: 0, note: pmaxError || "No PMax search term data returned. Check the Google Ads UI (PMax campaign → Insights → Search categories) for theme-level data." };
    }

    if (dsaTerms.length > 0) result.dsa_catch_all = summarise(dsaTerms, "DSA/catch-all");

    return result;
}

// ── Geo target resolution ────────────────────────────────────────────────────
const geoTargetCache = new Map();

async function resolveGeoTarget(token, mccId, locationString) {
    if (locationString.startsWith("geoTargetConstants/")) return locationString;

    const cacheKey = locationString.toLowerCase().trim();
    if (geoTargetCache.has(cacheKey)) return geoTargetCache.get(cacheKey);

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/geoTargetConstants:suggest`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                locale: "en",
                countryCode: "US",
                locationNames: { names: [locationString] },
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(`Geo lookup failed: ${googleAdsError(data)}`);

    const suggestions = data.geoTargetConstantSuggestions || [];
    if (!suggestions.length) throw new Error(`No geo target found for "${locationString}"`);

    const best = suggestions[0].geoTargetConstant;
    const resourceName = best.resourceName;
    geoTargetCache.set(cacheKey, resourceName);
    return resourceName;
}

// ── Geo targeting (campaign criteria) ─────────────────────────────────────────
// A campaign's geo targeting is LOCATION criteria (geo target constants, can be
// negative) plus PROXIMITY criteria (radius around a lat/lng or an address;
// Google doesn't allow negative proximity). Specs below are what the tools
// accept and return, so the output of one campaign can be fed to another.

const RADIUS_UNITS = { MILES: "MILES", MILE: "MILES", MI: "MILES", KILOMETERS: "KILOMETERS", KILOMETER: "KILOMETERS", KM: "KILOMETERS" };

function geoConstantFrom(v) {
    const s = String(v).trim();
    if (/^\d+$/.test(s)) return `geoTargetConstants/${s}`;
    if (/^geoTargetConstants\/\d+$/.test(s)) return s;
    return null;
}

// "123 Main St, Charlotte, NC 28209" → AddressInfo. Objects pass through with
// snake_case or camelCase keys.
function parseProximityAddress(address) {
    if (address && typeof address === "object") {
        const a = {
            streetAddress: address.street_address ?? address.streetAddress,
            cityName:      address.city_name      ?? address.cityName ?? address.city,
            provinceCode:  address.province_code  ?? address.provinceCode ?? address.state,
            postalCode:    address.postal_code    ?? address.postalCode ?? address.zip,
            countryCode:   address.country_code   ?? address.countryCode ?? "US",
        };
        for (const k of Object.keys(a)) if (a[k] == null || a[k] === "") delete a[k];
        if (!a.streetAddress && !a.cityName && !a.postalCode) throw new Error("Proximity address needs at least a street, city, or postal code.");
        return a;
    }
    const s = String(address || "").trim();
    const m = s.match(/^(.+?),\s*([^,]+?),\s*([A-Za-z]{2})(?:\s+(\d{5})(?:-\d{4})?)?(?:,\s*(US|USA))?$/i);
    if (!m) throw new Error(`Can't parse address '${s}'. Use "street, city, ST zip", an address object, or lat/lng.`);
    const a = { streetAddress: m[1], cityName: m[2], provinceCode: m[3].toUpperCase(), countryCode: "US" };
    if (m[4]) a.postalCode = m[4];
    return a;
}

// Normalize one geo target spec. Accepts:
//   1021048 | "1021048" | "geoTargetConstants/1021048"
//   "Charlotte, NC"                                    → { kind: "location", name } (needs resolveGeoTarget)
//   { geo_target_constant | geo_constant | id | location, negative }
//   { lat, lng, radius, units }   (also latitude/longitude, radius_units)
//   { address, radius, units }
// Returns { kind: "location", geo_target_constant | name, negative } or
//         { kind: "proximity", lat, lng, address, radius, units }.
function normalizeGeoTargetSpec(spec) {
    if (typeof spec === "number" || typeof spec === "string") {
        const gc = geoConstantFrom(spec);
        if (gc) return { kind: "location", geo_target_constant: gc, negative: false };
        if (typeof spec === "string" && spec.trim()) return { kind: "location", name: spec.trim(), negative: false };
        throw new Error(`Invalid geo target: ${JSON.stringify(spec)}`);
    }
    if (!spec || typeof spec !== "object") throw new Error(`Invalid geo target: ${JSON.stringify(spec)}`);

    const isProximity = spec.radius != null || spec.type === "PROXIMITY" || spec.address != null ||
        spec.lat != null || spec.latitude != null;
    if (isProximity) {
        if (spec.negative) throw new Error("Google Ads doesn't support negative (excluded) radius targets.");
        const radius = Number(spec.radius);
        if (!Number.isFinite(radius) || radius <= 0) throw new Error(`Radius target needs a positive radius (got ${JSON.stringify(spec.radius)}).`);
        const units = RADIUS_UNITS[String(spec.units ?? spec.radius_units ?? "MILES").toUpperCase()];
        if (!units) throw new Error(`Radius units must be MILES or KILOMETERS (got ${JSON.stringify(spec.units ?? spec.radius_units)}).`);
        const latRaw = spec.lat ?? spec.latitude, lngRaw = spec.lng ?? spec.lon ?? spec.longitude;
        const out = { kind: "proximity", radius, units };
        if (latRaw != null || lngRaw != null) {
            const lat = Number(latRaw), lng = Number(lngRaw);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
                throw new Error(`Radius target has invalid lat/lng (${latRaw}, ${lngRaw}).`);
            }
            out.lat = lat; out.lng = lng;
        }
        if (spec.address != null && spec.address !== "") out.address = parseProximityAddress(spec.address);
        if (out.lat == null && !out.address) throw new Error("Radius target needs lat/lng or an address.");
        return out;
    }

    const raw = spec.geo_target_constant ?? spec.geo_constant ?? spec.id ?? spec.location ?? spec.name;
    if (raw == null) throw new Error(`Invalid geo target: ${JSON.stringify(spec)}`);
    const base = normalizeGeoTargetSpec(raw);
    return { ...base, negative: spec.negative === true };
}

// Resolve name-based location specs to geo target constants.
async function resolveGeoTargetSpecs(token, mccId, specs) {
    const out = [];
    for (const s of specs) {
        const n = normalizeGeoTargetSpec(s);
        if (n.kind === "location" && !n.geo_target_constant) {
            out.push({ ...n, geo_target_constant: await resolveGeoTarget(token, mccId, n.name) });
        } else {
            out.push(n);
        }
    }
    return out;
}

// CampaignCriterion create payload for a normalized (and resolved) spec.
function buildGeoCriterion(campaign, n) {
    if (n.kind === "proximity") {
        const proximity = { radius: n.radius, radiusUnits: n.units };
        // geoPoint wins when present — sending both risks a geocode mismatch error
        if (n.lat != null) {
            proximity.geoPoint = {
                latitudeInMicroDegrees:  Math.round(n.lat * 1e6),
                longitudeInMicroDegrees: Math.round(n.lng * 1e6),
            };
        } else {
            proximity.address = n.address;
        }
        return { campaign, proximity };
    }
    if (!n.geo_target_constant) throw new Error(`Location '${n.name}' not resolved to a geo target constant.`);
    return { campaign, location: { geoTargetConstant: n.geo_target_constant }, ...(n.negative ? { negative: true } : {}) };
}

function geoCriterionOps(campaign, normalizedSpecs) {
    return normalizedSpecs.map(n => ({ campaignCriterionOperation: { create: buildGeoCriterion(campaign, n) } }));
}

function formatRadius(radius, units) {
    return `${radius} ${units === "KILOMETERS" ? "km" : "mi"}`;
}

function formatAddress(a) {
    if (!a) return null;
    const cityLine = [a.cityName, [a.provinceCode, a.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    return [a.streetAddress, cityLine].filter(Boolean).join(", ") || null;
}

// Human label for a normalized spec (dry runs)
function describeGeoSpec(n, nameMap = {}) {
    if (n.kind === "proximity") {
        const where = n.lat != null ? `${n.lat}, ${n.lng}` : formatAddress(n.address);
        return `${formatRadius(n.radius, n.units)} radius around ${where}`;
    }
    const label = nameMap[n.geo_target_constant] || n.name || n.geo_target_constant;
    return `${n.negative ? "EXCLUDE " : ""}${label}${n.geo_target_constant && label !== n.geo_target_constant ? ` (${n.geo_target_constant})` : ""}`;
}

// Stable key so copies can skip criteria the target already has
function geoSpecKey(n) {
    if (n.kind === "proximity") {
        const where = n.lat != null ? `${n.lat.toFixed(6)},${n.lng.toFixed(6)}` : JSON.stringify(n.address);
        return `P|${where}|${n.radius}|${n.units}`;
    }
    return `L|${n.geo_target_constant || n.name}|${n.negative ? 1 : 0}`;
}

// campaign_criterion rows (GAQL REST shape) → geo target list. Proximity rows
// carry lat/lng/radius/address; location rows get names from nameMap.
function shapeGeoCriteria(rows, nameMap = {}) {
    return rows.map(r => {
        const c = r.campaignCriterion;
        const id = c.resourceName?.split("~").pop();
        if (c.type === "PROXIMITY" || c.proximity) {
            const p = c.proximity || {};
            const gp = p.geoPoint || {};
            const lat = gp.latitudeInMicroDegrees != null ? Number(gp.latitudeInMicroDegrees) / 1e6 : null;
            const lng = gp.longitudeInMicroDegrees != null ? Number(gp.longitudeInMicroDegrees) / 1e6 : null;
            const addr = p.address && Object.keys(p.address).length ? p.address : null;
            const units = p.radiusUnits || "MILES";
            return {
                type: "PROXIMITY",
                criterion: c.resourceName,
                criterion_id: id,
                negative: !!c.negative,
                radius: p.radius != null ? Number(p.radius) : null,
                radius_units: units,
                lat, lng,
                address: formatAddress(addr),
                ...(addr ? { address_fields: addr } : {}),
                name: `${formatRadius(p.radius, units)} radius around ${formatAddress(addr) || `${lat}, ${lng}`}`,
            };
        }
        const gc = c.location?.geoTargetConstant;
        const meta = nameMap[gc] || {};
        return {
            type: "LOCATION",
            criterion: c.resourceName,
            criterion_id: id,
            negative: !!c.negative,
            geo_target_constant: gc,
            name: meta.canonical_name || meta.name || gc,
            target_type: meta.target_type,
        };
    });
}

// Shaped target (from shapeGeoCriteria) → spec that normalizeGeoTargetSpec accepts
function geoTargetToSpec(t) {
    if (t.type === "PROXIMITY") {
        return t.lat != null
            ? { lat: t.lat, lng: t.lng, radius: t.radius, units: t.radius_units }
            : { address: t.address_fields, radius: t.radius, units: t.radius_units };
    }
    return { geo_target_constant: t.geo_target_constant, negative: t.negative };
}

// All LOCATION + PROXIMITY criteria (negatives flagged) and the campaign's
// presence/interest setting.
async function getCampaignGeoTargets(token, customerId, mccId, campaignResourceName) {
    const [rows, campRows] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign_criterion.resource_name,
                   campaign_criterion.type,
                   campaign_criterion.negative,
                   campaign_criterion.location.geo_target_constant,
                   campaign_criterion.proximity.radius,
                   campaign_criterion.proximity.radius_units,
                   campaign_criterion.proximity.geo_point.latitude_in_micro_degrees,
                   campaign_criterion.proximity.geo_point.longitude_in_micro_degrees,
                   campaign_criterion.proximity.address.street_address,
                   campaign_criterion.proximity.address.city_name,
                   campaign_criterion.proximity.address.province_code,
                   campaign_criterion.proximity.address.postal_code,
                   campaign_criterion.proximity.address.country_code
            FROM campaign_criterion
            WHERE campaign_criterion.type IN ('LOCATION', 'PROXIMITY')
              AND campaign_criterion.status != 'REMOVED'
              AND campaign.resource_name = '${campaignResourceName}'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.geo_target_type_setting.positive_geo_target_type,
                   campaign.geo_target_type_setting.negative_geo_target_type
            FROM campaign
            WHERE campaign.resource_name = '${campaignResourceName}'`),
    ]);
    const geoIds = [...new Set(rows.map(r => r.campaignCriterion.location?.geoTargetConstant).filter(Boolean))];
    const nameMap = {};
    if (geoIds.length) {
        const nameRows = await googleSearch(token, customerId, mccId, `
            SELECT geo_target_constant.resource_name,
                   geo_target_constant.name,
                   geo_target_constant.canonical_name,
                   geo_target_constant.target_type
            FROM geo_target_constant
            WHERE geo_target_constant.resource_name IN (${geoIds.map(id => `'${id}'`).join(", ")})`);
        for (const r of nameRows) {
            nameMap[r.geoTargetConstant.resourceName] = {
                name: r.geoTargetConstant.name,
                canonical_name: r.geoTargetConstant.canonicalName,
                target_type: r.geoTargetConstant.targetType,
            };
        }
    }
    const s = campRows[0]?.campaign?.geoTargetTypeSetting || {};
    return {
        targets: shapeGeoCriteria(rows, nameMap),
        geo_target_type: {
            positive: s.positiveGeoTargetType || null,
            negative: s.negativeGeoTargetType || null,
        },
    };
}

// Look up a campaign (by name) in the same account and return its geo targets
async function getGeoTargetsForCampaignName(token, customerId, mccId, campaignName, { confirmed = false, campaigns = null } = {}) {
    const all = campaigns || await listGoogleCampaignsFull(token, customerId, mccId);
    const sel = matchByName(all, c => c.name, String(campaignName || "").toLowerCase(), { confirmed, label: "campaign" });
    if (!sel.item) {
        throw new Error(sel.error || `No campaign matching '${campaignName}' to copy geo targeting from.`);
    }
    const geo = await getCampaignGeoTargets(token, customerId, mccId, sel.item.resource_name);
    return { campaign: sel.item, ...geo };
}

// geo_targets + copy_geo_from_campaign (create_* tools) → resolved, de-duplicated specs
async function prepareGeoTargetsForCreate(token, customerId, mccId, args) {
    const specs = await resolveGeoTargetSpecs(token, mccId, args.geo_targets || []);
    let copiedFrom = null;
    if (args.copy_geo_from_campaign) {
        const src = await getGeoTargetsForCampaignName(token, customerId, mccId, args.copy_geo_from_campaign, { confirmed: args.confirm === true });
        copiedFrom = src.campaign.name;
        specs.push(...src.targets.map(t => normalizeGeoTargetSpec(geoTargetToSpec(t))));
    }
    const seen = new Set();
    const unique = specs.filter(n => { const k = geoSpecKey(n); if (seen.has(k)) return false; seen.add(k); return true; });
    if (!unique.some(n => !n.negative)) throw new Error("At least one (non-excluded) geo target is required — pass geo_targets or copy_geo_from_campaign.");
    return { specs: unique, copied_from: copiedFrom };
}

// Match a remove token against current geo targets: criterion resource name or
// ID, geo constant, exact name, then (locations only) a name substring.
function findGeoTargetToRemove(targets, token) {
    const r = String(token).trim();
    const rLower = r.toLowerCase();
    const gc = geoConstantFrom(r);
    return targets.find(t => t.criterion === r || t.criterion_id === r)
        || (gc && targets.find(t => t.geo_target_constant === gc))
        || targets.find(t => (t.name || "").toLowerCase() === rLower)
        || targets.find(t => t.type === "LOCATION" && (t.name || "").toLowerCase().includes(rLower));
}

// Build the mutate ops for update_geo_targeting. Pure — inputs are already
// fetched/resolved:
//   current:  getCampaignGeoTargets() result for the target campaign
//   add:      normalized + resolved specs
//   remove:   raw remove tokens
//   source:   getCampaignGeoTargets() result of copy_from_campaign, or null
function planGeoTargetingChange({ campaignResource, current, add = [], remove = [], source = null, replaceExisting = false, geoTargetType = null }) {
    const ops = [];
    const removing = [];
    for (const r of remove) {
        const found = findGeoTargetToRemove(current.targets, r);
        if (!found) {
            throw new Error(`Cannot find current geo target matching '${r}'. Current targets: ${current.targets.map(t => `${t.name} [${t.criterion_id}]`).join(", ") || "(none)"}`);
        }
        if (!removing.includes(found)) removing.push(found);
    }

    const keyOf = t => geoSpecKey(normalizeGeoTargetSpec(geoTargetToSpec(t)));
    const currentKeys = new Set(current.targets.filter(t => !removing.includes(t)).map(keyOf));
    const adding = [];
    const skipped = [];
    const queue = [...add];
    if (source) {
        queue.push(...source.targets.map(t => normalizeGeoTargetSpec(geoTargetToSpec(t))));
        if (replaceExisting) {
            const sourceKeys = new Set(source.targets.map(keyOf));
            for (const t of current.targets) {
                if (!sourceKeys.has(keyOf(t)) && !removing.includes(t)) removing.push(t);
            }
            for (const t of removing) currentKeys.delete(keyOf(t));
        }
    }
    const queued = new Set();
    for (const n of queue) {
        const k = geoSpecKey(n);
        if (currentKeys.has(k) || queued.has(k)) { skipped.push(n); continue; }
        queued.add(k);
        adding.push(n);
    }

    for (const t of removing) ops.push({ campaignCriterionOperation: { remove: t.criterion } });
    ops.push(...geoCriterionOps(campaignResource, adding));

    const desiredType = geoTargetType || source?.geo_target_type?.positive || null;
    const setGeoTargetType = desiredType && desiredType !== current.geo_target_type?.positive ? desiredType : null;
    if (setGeoTargetType) {
        ops.push({
            campaignOperation: {
                update: { resourceName: campaignResource, geoTargetTypeSetting: { positiveGeoTargetType: setGeoTargetType } },
                updateMask: "geo_target_type_setting.positive_geo_target_type",
            },
        });
    }
    return { ops, removing, adding, skipped, set_geo_target_type: setGeoTargetType };
}

// ── Keyword planning ──────────────────────────────────────────────────────────
function parseKwMetric(r, metricsKey = "keywordIdeaMetrics") {
    const m = r[metricsKey] || r.keywordMetrics || {};
    return {
        keyword:              r.text,
        avg_monthly_searches: parseInt(m.avgMonthlySearches || 0),
        competition:          m.competition || "UNKNOWN",
        competition_index:    parseInt(m.competitionIndex || 0),
        low_cpc:  m.lowTopOfPageBidMicros  ? parseFloat((parseInt(m.lowTopOfPageBidMicros)  / 1_000_000).toFixed(2)) : null,
        high_cpc: m.highTopOfPageBidMicros ? parseFloat((parseInt(m.highTopOfPageBidMicros) / 1_000_000).toFixed(2)) : null,
    };
}

async function callKeywordPlannerIdeas(token, customerId, mccId, seedKeywords, url, geoTargetConstant) {
    let seed = {};
    if (url && seedKeywords.length) seed = { keywordAndUrlSeed: { keywords: seedKeywords, url } };
    else if (url)                    seed = { urlSeed: { url } };
    else                             seed = { keywordSeed: { keywords: seedKeywords } };

    const body = {
        ...seed,
        language:            "languageConstants/1000",
        keywordPlanNetwork:  "GOOGLE_SEARCH",
        includeAdultKeywords: false,
    };
    if (geoTargetConstant) body.geoTargetConstants = [geoTargetConstant];

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}:generateKeywordIdeas`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify(body),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return (data.results || []).map(r => parseKwMetric(r));
}

async function fetchKeywordHistoricalMetrics(token, customerId, mccId, keywords, showTrend, geoTargetConstant) {
    const body = {
        keywords,
        language:           "languageConstants/1000",
        keywordPlanNetwork: "GOOGLE_SEARCH",
    };
    if (geoTargetConstant) body.geoTargetConstants = [geoTargetConstant];

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}:generateKeywordHistoricalMetrics`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify(body),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));

    return (data.results || []).map(r => {
        const base = parseKwMetric(r, "keywordMetrics");
        if (showTrend) {
            base.monthly_trend = (r.keywordMetrics?.monthlySearchVolumes || [])
                .map(m => ({ year: m.year, month: m.month, searches: parseInt(m.monthlySearches || 0) }))
                .sort((a, b) => a.year !== b.year ? a.year - b.year : monthOrder(a.month) - monthOrder(b.month));
        }
        return base;
    });
}

function monthOrder(m) {
    return ["JANUARY","FEBRUARY","MARCH","APRIL","MAY","JUNE",
            "JULY","AUGUST","SEPTEMBER","OCTOBER","NOVEMBER","DECEMBER"].indexOf(m);
}

function clusterKeywords(kwMetrics) {
    const STOP = new Set(["a","an","the","in","on","at","for","to","of","and","or",
                          "near","me","my","best","top","local","cheap","free","how",
                          "what","where","is","are","get","find","hire","with","i","do"]);

    // Count word frequency across all keywords
    const freq = {};
    for (const kw of kwMetrics) {
        for (const w of kw.keyword.toLowerCase().split(/\s+/)) {
            if (!STOP.has(w) && w.length > 2) freq[w] = (freq[w] || 0) + 1;
        }
    }

    // Assign each keyword to the group of its most "distinctive" word
    // (appears in 2+ keywords but not ubiquitous)
    const sorted = [...kwMetrics].sort((a, b) => b.avg_monthly_searches - a.avg_monthly_searches);
    const groups = {};
    const assigned = new Set();

    for (const kw of sorted) {
        if (assigned.has(kw.keyword)) continue;
        const words = kw.keyword.toLowerCase().split(/\s+/)
            .filter(w => !STOP.has(w) && w.length > 2)
            .sort((a, b) => {
                const fa = freq[a] || 0, fb = freq[b] || 0;
                // Prefer words appearing in 2-50% of keywords (specific but shared)
                const sa = Math.abs(fa - kwMetrics.length * 0.3);
                const sb = Math.abs(fb - kwMetrics.length * 0.3);
                return sa - sb;
            });

        const groupKey = words[0] || "general";
        if (!groups[groupKey]) groups[groupKey] = [];

        for (const other of sorted) {
            if (!assigned.has(other.keyword) && other.keyword.toLowerCase().includes(groupKey)) {
                groups[groupKey].push(other);
                assigned.add(other.keyword);
            }
        }
    }

    // Catch anything unassigned
    for (const kw of sorted) {
        if (!assigned.has(kw.keyword)) {
            groups["general"] = groups["general"] || [];
            groups["general"].push(kw);
        }
    }

    return groups;
}

function recommendMatchType(kw) {
    if (kw.avg_monthly_searches >= 1000 && kw.competition_index >= 60) return "EXACT";
    if (kw.avg_monthly_searches >= 200)  return "PHRASE";
    return "BROAD";
}

function estimateMonthlyClicks(kw) {
    // Estimated CTR for positions 1-3 by competition level
    const ctrMap = { HIGH: 0.04, MEDIUM: 0.06, LOW: 0.08, UNKNOWN: 0.05 };
    const ctr = ctrMap[kw.competition] || 0.05;
    return Math.round(kw.avg_monthly_searches * ctr);
}

function estimateMonthlyCost(kw) {
    const clicks = estimateMonthlyClicks(kw);
    const midCpc = (kw.low_cpc && kw.high_cpc) ? (kw.low_cpc + kw.high_cpc) / 2 : (kw.high_cpc || kw.low_cpc || 2);
    return Math.round(clicks * midCpc * 100) / 100;
}

function inferNegatives(kwMetrics) {
    // Common modifiers that indicate wrong intent for service-based businesses
    const INTENT_NEGATIVES = ["free","diy","how to","yourself","salary","jobs","career",
                               "training","school","course","tutorial","wiki","reddit",
                               "forum","vs","review","reviews","cheap","used","wholesale",
                               "supply","supplies","store","shop","buy","amazon","ebay"];
    const found = new Set();
    for (const kw of kwMetrics) {
        for (const neg of INTENT_NEGATIVES) {
            if (kw.keyword.toLowerCase().includes(neg)) found.add(neg);
        }
    }
    return [...found];
}

// ── Campaign status + budget writes ──────────────────────────────────────────
async function listGoogleCampaignsFull(token, customerId, mccId) {
    // Two queries merged: a date-filtered metrics query alone would hide
    // campaigns with zero spend this month (they have no data rows).
    //
    // THIS_MONTH includes today's partial spend, unlike fetchGoogleMTD, which
    // stops at yesterday so pacing math isn't skewed by an incomplete day. Both
    // windows are intentional, so the field is named for the one it uses —
    // mtd_spend here would look comparable to the pacing report and isn't.
    const [all, spendRows] = await Promise.all([
        listGoogleCampaignsAll(token, customerId, mccId),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.resource_name, metrics.cost_micros
            FROM campaign
            WHERE campaign.status != 'REMOVED'
              AND segments.date DURING THIS_MONTH`).catch(() => []),
    ]);
    const spend = {};
    for (const r of spendRows) {
        spend[r.campaign.resourceName] = (spend[r.campaign.resourceName] || 0) + parseInt(r.metrics?.costMicros || 0);
    }
    return all
        .map(c => ({ ...c, mtd_spend_incl_today: "$" + ((spend[c.resource_name] || 0) / 1_000_000).toFixed(2) }))
        .sort((a, b) => (spend[b.resource_name] || 0) - (spend[a.resource_name] || 0));
}

async function updateGoogleCampaignStatus(token, customerId, mccId, resourceName, status) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    campaignOperation: {
                        update:     { resourceName, status },
                        updateMask: "status",
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function updateGoogleAdGroupStatus(token, customerId, mccId, resourceName, status) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    adGroupOperation: {
                        update:     { resourceName, status },
                        updateMask: "status",
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function listKeywordCriteria(token, customerId, mccId, campaignSearch, adGroupSearch) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, ad_group.name,
               ad_group_criterion.resource_name,
               ad_group_criterion.keyword.text,
               ad_group_criterion.keyword.match_type,
               ad_group_criterion.status
        FROM ad_group_criterion
        WHERE ad_group_criterion.type = 'KEYWORD'
          AND ad_group_criterion.negative = FALSE
          AND ad_group_criterion.status != 'REMOVED'
          AND ad_group.status != 'REMOVED'
          AND campaign.status != 'REMOVED'`);
    return rows
        .map(row => ({
            resource_name: row.adGroupCriterion.resourceName,
            keyword:       row.adGroupCriterion.keyword.text,
            match_type:    row.adGroupCriterion.keyword.matchType,
            status:        row.adGroupCriterion.status,
            ad_group:      row.adGroup.name,
            campaign:      row.campaign.name,
        }))
        .filter(k => !campaignSearch || k.campaign.toLowerCase().includes(campaignSearch))
        .filter(k => !adGroupSearch || k.ad_group.toLowerCase().includes(adGroupSearch));
}

async function findKeywordInventory(token, customerId, mccId) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT ad_group_criterion.criterion_id,
               ad_group_criterion.keyword.text,
               ad_group_criterion.keyword.match_type,
               ad_group_criterion.status,
               ad_group_criterion.negative,
               ad_group.id,
               ad_group.name,
               ad_group.status,
               campaign.id,
               campaign.name,
               campaign.status,
               campaign.advertising_channel_type
        FROM ad_group_criterion
        WHERE ad_group_criterion.type = 'KEYWORD'
          AND ad_group_criterion.negative = FALSE`);
    return rows.map(row => ({
        keyword:          row.adGroupCriterion.keyword.text,
        match_type:       row.adGroupCriterion.keyword.matchType,
        status:           row.adGroupCriterion.status,
        criterion_id:     row.adGroupCriterion.criterionId,
        campaign:         row.campaign.name,
        campaign_id:      row.campaign.id,
        campaign_status:  row.campaign.status,
        campaign_type:    row.campaign.advertisingChannelType,
        ad_group:         row.adGroup.name,
        ad_group_id:      row.adGroup.id,
        ad_group_status:  row.adGroup.status,
    }));
}

async function updateGoogleKeywordStatus(token, customerId, mccId, resourceNames, status) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: resourceNames.map(resourceName => ({
                    adGroupCriterionOperation: {
                        update:     { resourceName, status },
                        updateMask: "status",
                    },
                })),
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function listAdGroupAdStatuses(token, customerId, mccId, campaignSearch, adGroupSearch) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, ad_group.name,
               ad_group_ad.resource_name,
               ad_group_ad.status,
               ad_group_ad.ad.id,
               ad_group_ad.ad.type,
               ad_group_ad.ad.responsive_search_ad.headlines
        FROM ad_group_ad
        WHERE ad_group_ad.status != 'REMOVED'
          AND ad_group.status != 'REMOVED'
          AND campaign.status != 'REMOVED'`);
    return rows
        .map(row => ({
            resource_name: row.adGroupAd.resourceName,
            ad_resource:   `customers/${customerId}/ads/${row.adGroupAd.ad.id}`,
            ad_id:         String(row.adGroupAd.ad.id),
            ad_type:       row.adGroupAd.ad.type,
            status:        row.adGroupAd.status,
            ad_group:      row.adGroup.name,
            campaign:      row.campaign.name,
            headlines:     (row.adGroupAd.ad.responsiveSearchAd?.headlines || []).map(h => h.text),
        }))
        .filter(a => !campaignSearch || a.campaign.toLowerCase().includes(campaignSearch))
        .filter(a => !adGroupSearch || a.ad_group.toLowerCase().includes(adGroupSearch));
}

async function updateGoogleAdStatus(token, customerId, mccId, resourceNames, status) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: resourceNames.map(resourceName => ({
                    adGroupAdOperation: {
                        update:     { resourceName, status },
                        updateMask: "status",
                    },
                })),
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function updateGoogleCampaignBudget(token, customerId, mccId, campaignResourceName, dailyBudgetDollars) {
    // Step 1: get the budget resource name for this campaign
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.campaign_budget
        FROM campaign
        WHERE campaign.resource_name = '${campaignResourceName}'`);
    const budgetResourceName = rows[0]?.campaign?.campaignBudget;
    if (!budgetResourceName) throw new Error("Could not find budget resource for campaign.");

    // Step 2: mutate the budget
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    campaignBudgetOperation: {
                        update:     { resourceName: budgetResourceName, amountMicros: String(Math.round(dailyBudgetDollars * 1_000_000)) },
                        updateMask: "amount_micros",
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return { budget_resource: budgetResourceName, new_daily_budget: "$" + dailyBudgetDollars.toFixed(2) };
}

// ── Account discovery ─────────────────────────────────────────────────────────

async function listAccessibleCustomers(token) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers:listAccessibleCustomers`,
        {
            headers: {
                "Authorization":   `Bearer ${token}`,
                "developer-token": GOOGLE_DEVELOPER_TOKEN,
            },
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    // Returns resource names like "customers/1234567890"
    return (data.resourceNames || []).map(r => r.replace("customers/", ""));
}

async function listMCCChildren(token, mccId) {
    // Query customer_client at level 1 (direct children only)
    try {
        const rows = await googleSearch(token, mccId, mccId, `
            SELECT
                customer_client.id,
                customer_client.descriptive_name,
                customer_client.status,
                customer_client.manager,
                customer_client.level
            FROM customer_client
            WHERE customer_client.level = 1
              AND customer_client.status = 'ENABLED'`);
        return rows.map(r => ({
            id:      String(r.customerClient.id),
            name:    r.customerClient.descriptiveName || "(no name)",
            manager: !!r.customerClient.manager,
            mcc:     mccId,
        }));
    } catch (_) {
        return []; // Not an MCC or no access
    }
}

async function listMetaAdAccountsAll() {
    // Paginate through all accessible ad accounts
    let url = `https://graph.facebook.com/${META_API_VERSION}/me/adaccounts?fields=id,name,account_status&limit=200&access_token=${META_ACCESS_TOKEN}`;
    const accounts = [];
    while (url) {
        const resp = await fetchFn(url);
        const data = await resp.json();
        if (data.error) throw new Error(data.error.message);
        for (const a of (data.data || [])) {
            accounts.push({
                id:     a.id,
                name:   a.name,
                status: a.account_status === 1 ? "ACTIVE" : String(a.account_status),
            });
        }
        url = data.paging?.next || null;
    }
    return accounts;
}

async function getMetaBusinessAdAccountIds(businessId) {
    // Returns all ad account IDs (act_XXX) owned or managed by a business manager
    const ids = new Set();
    for (const edge of ["owned_ad_accounts", "client_ad_accounts"]) {
        try {
            let url = `https://graph.facebook.com/${META_API_VERSION}/${businessId}/${edge}?fields=id&limit=200&access_token=${META_ACCESS_TOKEN}`;
            while (url) {
                const resp = await fetchFn(url);
                const data = await resp.json();
                if (data.error) break;
                for (const a of (data.data || [])) ids.add(a.id);
                url = data.paging?.next || null;
            }
        } catch (_) {}
    }
    return ids;
}

async function getMetaAccountSpend(accountId) {
    // Returns spend in last 30 days for a single ad account (0 if no data)
    try {
        const resp = await fetchFn(
            `https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?fields=spend&date_preset=last_30d&access_token=${META_ACCESS_TOKEN}`
        );
        const data = await resp.json();
        if (data.error) return 0;
        return parseFloat((data.data || [])[0]?.spend || 0);
    } catch (_) { return 0; }
}

async function batchMetaSpend(accountIds) {
    // Returns a Map of accountId -> spend using Meta batch API (50 per request)
    const spendMap = new Map();
    const BATCH_SIZE = 50;
    for (let i = 0; i < accountIds.length; i += BATCH_SIZE) {
        const chunk = accountIds.slice(i, i + BATCH_SIZE);
        const batch = chunk.map(id => ({
            method:       "GET",
            relative_url: `${id}/insights?fields=spend&date_preset=last_30d`,
        }));
        try {
            const resp = await fetchFn(
                `https://graph.facebook.com/${META_API_VERSION}/?include_headers=false&access_token=${META_ACCESS_TOKEN}`,
                {
                    method:  "POST",
                    headers: { "Content-Type": "application/json" },
                    body:    JSON.stringify({ batch }),
                }
            );
            const results = await resp.json();
            if (!Array.isArray(results)) continue;
            for (let j = 0; j < results.length; j++) {
                const item = results[j];
                const id   = chunk[j];
                if (!item || item.code !== 200) { spendMap.set(id, 0); continue; }
                try {
                    const body  = JSON.parse(item.body);
                    const spend = parseFloat((body.data || [])[0]?.spend || 0);
                    spendMap.set(id, spend);
                } catch (_) { spendMap.set(id, 0); }
            }
        } catch (_) {
            for (const id of chunk) spendMap.set(id, 0);
        }
    }
    return spendMap;
}

async function getGoogleAccountName(token, customerId) {
    // Direct lookup for self-managed accounts with no MCC parent
    try {
        const resp = await fetchFn(
            `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}`,
            {
                headers: {
                    "Authorization":     `Bearer ${token}`,
                    "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                    "login-customer-id": customerId,
                },
            }
        );
        const data = await resp.json();
        if (!resp.ok) return null;
        return data.descriptiveName || data.id || null;
    } catch (_) { return null; }
}

async function getGoogleAccountSpend(token, customerId, mccId) {
    // Returns MTD spend for a single Google Ads account (0 if error)
    try {
        const rows = await googleSearch(token, customerId, mccId, `
            SELECT metrics.cost_micros
            FROM customer
            WHERE segments.date DURING LAST_30_DAYS`);
        const total = rows.reduce((s, r) => s + parseInt(r.metrics?.costMicros || 0), 0);
        return total / 1_000_000;
    } catch (_) { return 0; }
}

// googleAdsError is defined near the top of the Google Ads API section

// Group the policy violations in a failed mutate response by operation index.
// Healthcare terms (LASIK, surgery, …) come back as exemptible violations: resending
// each flagged operation with its own keys in exemptPolicyViolationKeys submits an
// exception request instead of failing. `retryable` is true only when every error in
// the response is an exemptible policy violation, so a retry can't mask other failures.
function collectPolicyViolations(data) {
    const byOp = new Map();
    let otherErrors = 0;
    let nonExemptible = 0;
    const details = data?.error?.details || [];
    for (const detail of Array.isArray(details) ? details : []) {
        for (const err of (detail.errors || [])) {
            const pv    = err.details?.policyViolationDetails;
            const index = err.location?.fieldPathElements?.[0]?.index;
            if (!pv?.key || index == null) { otherErrors++; continue; }
            if (!pv.isExemptible) nonExemptible++;
            const op = byOp.get(Number(index)) || { keys: [], policies: [] };
            op.keys.push(pv.key);
            op.policies.push(pv.externalPolicyName || pv.key.policyName);
            byOp.set(Number(index), op);
        }
    }
    return { byOp, retryable: byOp.size > 0 && otherErrors === 0 && nonExemptible === 0 };
}

async function addKeywordsToAdGroup(token, customerId, mccId, adGroupResourceName, keywords) {
    // Use service-level adGroupCriteria:mutate endpoint
    // Auto-retries with policy exemption keys for healthcare/restricted keyword categories
    const makeOps = (exemptByOp = new Map()) => keywords.map((kw, i) => ({
        create: {
            adGroup: adGroupResourceName,
            status:  "ENABLED",
            keyword: { text: kw.text, matchType: (kw.match_type || "EXACT").toUpperCase() },
        },
        ...(exemptByOp.has(i) ? { exemptPolicyViolationKeys: exemptByOp.get(i).keys } : {}),
    }));

    const doRequest = async (ops) => {
        const resp = await fetchFn(
            `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/adGroupCriteria:mutate`,
            {
                method: "POST",
                headers: {
                    "Authorization":     `Bearer ${token}`,
                    "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                    "login-customer-id": mccId,
                    "Content-Type":      "application/json",
                },
                body: JSON.stringify({ operations: ops }),
            }
        );
        return { resp, data: await resp.json() };
    };

    // First attempt
    let { resp, data } = await doRequest(makeOps());
    if (!resp.ok) {
        const { byOp, retryable } = collectPolicyViolations(data);
        if (retryable) {
            // Retry with each flagged keyword's own exemption keys
            ({ resp, data } = await doRequest(makeOps(byOp)));
        }
        if (!resp.ok) throw new Error(googleAdsError(data));
    }
    return (data.results || []).map(r => r.resourceName).filter(Boolean);
}

// RSA display paths: each up to 15 chars; path2 needs path1. Returns an error string or null.
function validateRsaPaths(path1, path2) {
    const p1 = path1 == null ? "" : String(path1).trim();
    const p2 = path2 == null ? "" : String(path2).trim();
    if (p1.length > 15) return `path1 '${p1}' is ${p1.length} chars (max 15)`;
    if (p2.length > 15) return `path2 '${p2}' is ${p2.length} chars (max 15)`;
    if (p2 && !p1) return "path2 requires path1";
    if (/\s/.test(p1) || /\s/.test(p2)) return "display paths cannot contain spaces (use hyphens)";
    return null;
}

function rsaPathFields(paths = {}) {
    const out = {};
    if (paths.path1) out.path1 = String(paths.path1).trim();
    if (paths.path2) out.path2 = String(paths.path2).trim();
    return out;
}

async function addRSAToAdGroup(token, customerId, mccId, adGroupResourceName, headlines, descriptions, finalUrl, paths = {}) {
    // Use service-level adGroupAds:mutate endpoint
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/adGroupAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                operations: [{
                    create: {
                        adGroup: adGroupResourceName,
                        status:  "ENABLED",
                        ad: {
                            finalUrls: [finalUrl],
                            responsiveSearchAd: {
                                headlines:    headlines.map(h => ({ text: h.text, ...(h.pinned_field ? { pinnedField: h.pinned_field } : {}) })),
                                descriptions: descriptions.map(d => ({ text: d.text, ...(d.pinned_field ? { pinnedField: d.pinned_field } : {}) })),
                                ...rsaPathFields(paths),
                            },
                        },
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return (data.results || [])[0]?.resourceName;
}

async function createAdGroupInCampaign(token, customerId, mccId, campaignResourceName, config) {
    // config: { name, status, keywords:[{text, match_type}], headlines:[{text,pinned_field?}], descriptions:[{text,pinned_field?}], final_url }
    // Creates ad group first, then keywords and RSA in separate calls (more reliable than one big batch)
    const status = (config.status || "PAUSED").toUpperCase();

    // Step 1: Create the ad group via service endpoint
    const agResp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/adGroups:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                operations: [{ create: { name: config.name, campaign: campaignResourceName, status } }],
            }),
        }
    );
    const agData = await agResp.json();
    if (!agResp.ok) throw new Error(googleAdsError(agData));
    const agResource = agData.results?.[0]?.resourceName;
    if (!agResource) throw new Error("Ad group created but no resource name returned");

    // Step 2: Add keywords (separate call with real resource name)
    let kwResults = [];
    if (config.keywords?.length) {
        kwResults = await addKeywordsToAdGroup(token, customerId, mccId, agResource, config.keywords);
    }

    // Step 3: Add RSA if provided (requires final_url)
    let adResource = null;
    if (config.headlines?.length >= 3 && config.descriptions?.length >= 2 && config.final_url) {
        adResource = await addRSAToAdGroup(token, customerId, mccId, agResource, config.headlines, config.descriptions, config.final_url, { path1: config.path1, path2: config.path2 });
    }

    return {
        ad_group_resource: agResource,
        keywords_created:  kwResults.length,
        ad_created:        !!adResource,
        ad_resource:       adResource,
    };
}

// ── StackAdapt ────────────────────────────────────────────────────────────────
async function stackAdaptGQL(query) {
    if (!STACKADAPT_API_KEY) throw new Error("STACKADAPT_API_KEY env var not set.");
    const resp = await fetchFn(STACKADAPT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${STACKADAPT_API_KEY}` },
        body: JSON.stringify({ query }),
    });
    if (!resp.ok) throw new Error(`StackAdapt API ${resp.status}: ${await resp.text()}`);
    const json = await resp.json();
    if (json.errors?.length) throw new Error(json.errors.map(e => e.message).join("; "));
    return json.data;
}

async function fetchStackAdaptSpend(advertiserId, from, to) {
    const data = await stackAdaptGQL(`{
        campaignDelivery(
            dataType: TABLE
            granularity: TOTAL
            date: { from: "${from}", to: "${to}" }
            filterBy: { advertiserIds: [${parseInt(advertiserId)}] }
        ) {
            ... on CampaignDeliveryOutcome {
                records { nodes { campaign { id name } metrics { cost } } }
            }
        }
    }`);
    const nodes = data?.campaignDelivery?.records?.nodes || [];
    const spend = nodes.reduce((s, n) => s + parseFloat(n.metrics?.cost || 0), 0);
    return { spend, campaigns: nodes.map(n => ({ name: n.campaign?.name, cost: parseFloat(n.metrics?.cost || 0) })) };
}

async function fetchStackAdaptDailySpend(advertiserId, from, to) {
    const data = await stackAdaptGQL(`{
        campaignDelivery(
            dataType: TABLE
            granularity: DAILY
            date: { from: "${from}", to: "${to}" }
            filterBy: { advertiserIds: [${parseInt(advertiserId)}] }
        ) {
            ... on CampaignDeliveryOutcome {
                records { nodes { granularity { time } metrics { cost } } }
            }
        }
    }`);
    const byDate = {};
    for (const n of (data?.campaignDelivery?.records?.nodes || [])) {
        const dt = String(n.granularity?.time || "").slice(0, 10);
        if (dt) byDate[dt] = (byDate[dt] || 0) + parseFloat(n.metrics?.cost || 0);
    }
    return byDate;
}

async function fetchStackAdaptCampaignPerf(advertiserId, from, to) {
    const data = await stackAdaptGQL(`{
        campaignDelivery(
            dataType: TABLE
            granularity: TOTAL
            date: { from: "${from}", to: "${to}" }
            filterBy: { advertiserIds: [${parseInt(advertiserId)}] }
        ) {
            ... on CampaignDeliveryOutcome {
                records { nodes { campaign { id name } metrics { cost impressionsBigint clicksBigint conversions } } }
            }
        }
    }`);
    return (data?.campaignDelivery?.records?.nodes || []).map(n => {
        const m     = n.metrics || {};
        const spend = parseFloat(m.cost || 0);
        const imps  = parseInt(m.impressionsBigint || 0);
        const clicks = parseInt(m.clicksBigint || 0);
        const convs = parseFloat(m.conversions || 0);
        return {
            campaign:    n.campaign?.name,
            spend:       Math.round(spend * 100) / 100,
            impressions: imps,
            clicks,
            ctr:         imps > 0 ? (clicks / imps * 100).toFixed(2) + "%" : "0%",
            avg_cpm:     imps > 0 ? "$" + (spend / imps * 1000).toFixed(2) : null,
            conversions: convs,
            cpa:         convs > 0 ? "$" + (Math.round((spend / convs) * 100) / 100) : null,
        };
    });
}

// Resolve a report date_range to concrete from/to dates (StackAdapt has no presets)
function rangeToDates(dateRange, startDate, endDate) {
    const { today, yesterday, month_start } = getDateInfo();
    if (dateRange === "CUSTOM" && startDate && endDate) return { from: startDate, to: endDate };
    const [y, m] = today.split("-").map(Number);
    const fmt = dt => dt.toISOString().split("T")[0];
    switch (dateRange) {
        case "LAST_7_DAYS":  return { from: daysAgo(7, today),  to: yesterday };
        case "LAST_30_DAYS": return { from: daysAgo(30, today), to: yesterday };
        case "LAST_90_DAYS": return { from: daysAgo(90, today), to: yesterday };
        case "LAST_MONTH":   return { from: fmt(new Date(Date.UTC(y, m - 2, 1))), to: fmt(new Date(Date.UTC(y, m - 1, 0))) };
        case "YEAR_TO_DATE": {
            const yearStart = `${y}-01-01`;
            return { from: yearStart, to: yesterday >= yearStart ? yesterday : today };
        }
        case "THIS_MONTH":
        default:
            // On the 1st there are no complete days yet — clamp to a valid single-day window
            return { from: month_start, to: yesterday >= month_start ? yesterday : month_start };
    }
}

async function buildStackAdaptRows(pace_dom, dim, today, monthStart, yesterday) {
    return Promise.all(Object.entries(STACKADAPT_ADVERTISERS).map(async ([advId, info]) => {
        const { budget } = getEffectiveBudget(info, today);
        const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
        try {
            if (info.flight_start && info.flight_end) {
                const until = yesterday < info.flight_end ? yesterday : info.flight_end;
                const { spend } = emptyWindow(info.flight_start, until) ? { spend: 0 }
                    : await fetchStackAdaptSpend(advId, info.flight_start, until);
                return { account: info.name, flight_spend: Math.round(spend * 100) / 100,
                    ...getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday, tolerance) };
            }
            const { spend } = emptyWindow(monthStart, yesterday) ? { spend: 0 }
                : await fetchStackAdaptSpend(advId, monthStart, yesterday);
            return { account: info.name, mtd_spend: Math.round(spend * 100) / 100,
                budget, ...getPacingLabel(spend, budget, pace_dom, dim, tolerance) };
        } catch (e) { return { account: info.name, error: e.message }; }
    }));
}

// ── LinkedIn ─────────────────────────────────────────────────────────────────
async function liGet(apiPath) {
    if (!LINKEDIN_ACCESS_TOKEN) throw new Error("LINKEDIN_ACCESS_TOKEN env var not set.");
    const url = apiPath.startsWith("http") ? apiPath : `https://api.linkedin.com/rest${apiPath}`;
    const resp = await fetchFn(url, {
        headers: {
            "Authorization": `Bearer ${LINKEDIN_ACCESS_TOKEN}`,
            "LinkedIn-Version": LINKEDIN_API_VERSION,
            "X-Restli-Protocol-Version": "2.0.0",
        },
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`LinkedIn API ${resp.status}: ${text.slice(0, 300)}`);
    }
    return resp.json();
}

async function fetchLinkedInMTD(accountId, from, to) {
    const [fy, fm, fd] = from.split("-").map(Number);
    const [ty, tm, td] = to.split("-").map(Number);
    try {
        const data = await liGet(
            `/adAnalytics?q=analytics&pivot=ACCOUNT&timeGranularity=ALL` +
            `&dateRange=(start:(year:${fy},month:${fm},day:${fd}),end:(year:${ty},month:${tm},day:${td}))` +
            `&accounts=List(urn%3Ali%3AsponsoredAccount%3A${accountId})` +
            `&fields=costInLocalCurrency`
        );
        const elems = data.elements || [];
        const spend = elems.reduce((s, e) => {
            const raw = e.costInLocalCurrency;
            return s + (typeof raw === "string" ? parseFloat(raw) : (raw || 0));
        }, 0);
        return { spend };
    } catch (e) {
        return { spend: 0, error: e.message };
    }
}

async function fetchLinkedInDailyBudgets(accountId) {
    try {
        const data = await liGet(
            `/adAccounts/${accountId}/adCampaigns?q=search` +
            `&search=(status:(values:List(ACTIVE)))` +
            `&fields=id,name,dailyBudget,totalBudget,status`
        );
        const campaigns = (data.elements || []);
        let dailyTotal = 0;
        let hasLifetime = false;
        for (const c of campaigns) {
            if (c.dailyBudget?.amount) dailyTotal += parseFloat(c.dailyBudget.amount) / 100;
            if (c.totalBudget?.amount) hasLifetime = true;
        }
        const result = { daily_total: Math.round(dailyTotal * 100) / 100, campaigns: campaigns.length };
        if (hasLifetime && dailyTotal === 0) result.note = "Some budgets are lifetime, not daily — current_daily_budget undercounts.";
        return result;
    } catch (e) {
        return { daily_total: 0, campaigns: 0, error: e.message };
    }
}

async function buildLinkedInRows(pace_dom, dim, today, monthStart, yesterday) {
    return Promise.all(Object.entries(LINKEDIN_ACCOUNTS).map(async ([acctId, info]) => {
        const { budget } = getEffectiveBudget(info, today);
        const tolerance = getHealthConfig(info)?.pacing_tolerance_pct ?? PACING_TOLERANCE_PCT;
        try {
            if (info.flight_start && info.flight_end) {
                const until = yesterday < info.flight_end ? yesterday : info.flight_end;
                const { spend, error } = emptyWindow(info.flight_start, until) ? { spend: 0 }
                    : await fetchLinkedInMTD(acctId, info.flight_start, until);
                const row = { account: info.name, flight_spend: Math.round(spend * 100) / 100,
                    ...getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday, tolerance) };
                if (error) row.api_error = error;
                const db = await fetchLinkedInDailyBudgets(acctId);
                const fp = getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday, tolerance);
                if (fp.days_remaining > 0) {
                    row.daily_budget = buildDailyBudgetRec(db.daily_total, fp.remaining, fp.days_remaining, tolerance) || {};
                } else {
                    row.daily_budget = { current_daily_budget: db.daily_total, needed_per_day: fp.needed_per_day, days_remaining: fp.days_remaining };
                }
                if (db.note) row.daily_budget.note = db.note;
                if (db.error) row.daily_budget.error = db.error;
                return row;
            }
            const { spend, error } = emptyWindow(monthStart, yesterday) ? { spend: 0 }
                : await fetchLinkedInMTD(acctId, monthStart, yesterday);
            const row = { account: info.name, mtd_spend: Math.round(spend * 100) / 100,
                budget, ...getPacingLabel(spend, budget, pace_dom, dim, tolerance) };
            if (error) row.api_error = error;
            return row;
        } catch (e) { return { account: info.name, error: e.message }; }
    }));
}

// ── Account health helpers ────────────────────────────────────────────────────

function gaqlEsc(s) {
    return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function daysAgo(n, fromDate) {
    const [y, m, d] = fromDate.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d - n)).toISOString().split("T")[0];
}

async function fetchConversionHealth(token, customerId, mccId) {
    // All enabled conversion actions, then 30d/7d volume to spot ones that went silent
    const actions = await googleSearch(token, customerId, mccId, `
        SELECT conversion_action.name, conversion_action.type, conversion_action.category,
               conversion_action.primary_for_goal
        FROM conversion_action
        WHERE conversion_action.status = 'ENABLED'`);
    const volumeQuery = range => googleSearch(token, customerId, mccId, `
        SELECT conversion_action.name, metrics.all_conversions
        FROM conversion_action
        WHERE segments.date DURING ${range}`).catch(() => []);
    const [d30, d7] = await Promise.all([volumeQuery("LAST_30_DAYS"), volumeQuery("LAST_7_DAYS")]);
    const vol = rows => Object.fromEntries(rows.map(r => [r.conversionAction.name, parseFloat(r.metrics?.allConversions || 0)]));
    const v30 = vol(d30), v7 = vol(d7);

    return actions.map(r => {
        const name = r.conversionAction.name;
        const c30 = v30[name] || 0, c7 = v7[name] || 0;
        let health;
        if (c7 > 0)       health = "OK";
        else if (c30 > 0) health = "GONE_SILENT";   // fired in the last 30d but not the last 7d
        else              health = "INACTIVE_30D";  // nothing in 30 days
        return {
            conversion_action: name,
            type:     r.conversionAction.type,
            category: r.conversionAction.category,
            primary:  !!r.conversionAction.primaryForGoal,
            conversions_30d: c30,
            conversions_7d:  c7,
            health,
        };
    });
}

async function fetchCallTrackingDiagnostics(token, customerId, mccId) {
    // 1. Call assets linked to campaigns (call_asset via campaign_asset)
    const callAssets = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.status,
               asset.call_asset.phone_number, asset.call_asset.country_code,
               asset.call_asset.call_conversion_action,
               asset.call_asset.call_conversion_reporting_state,
               campaign_asset.status, campaign_asset.field_type
        FROM campaign_asset
        WHERE campaign_asset.field_type = 'CALL'
          AND campaign.status != 'REMOVED'`).catch(() => []);

    // 2. Customer-level call assets (account-level)
    const customerCallAssets = await googleSearch(token, customerId, mccId, `
        SELECT asset.call_asset.phone_number, asset.call_asset.country_code,
               asset.call_asset.call_conversion_action,
               asset.call_asset.call_conversion_reporting_state,
               customer_asset.status, customer_asset.field_type
        FROM customer_asset
        WHERE customer_asset.field_type = 'CALL'`).catch(() => []);

    // 3. Conversion actions — full detail including phone_call_duration_seconds
    const convActions = await googleSearch(token, customerId, mccId, `
        SELECT conversion_action.name, conversion_action.id, conversion_action.type,
               conversion_action.category, conversion_action.status,
               conversion_action.primary_for_goal,
               conversion_action.phone_call_duration_seconds,
               conversion_action.counting_type
        FROM conversion_action
        WHERE conversion_action.status = 'ENABLED'`);

    // 4. Volume for call-type conversion actions (30d / 7d)
    const callTypes = new Set(["AD_CALL", "WEBSITE_CALL", "CLICK_TO_CALL"]);
    const volumeQuery = range => googleSearch(token, customerId, mccId, `
        SELECT conversion_action.name, metrics.all_conversions
        FROM conversion_action
        WHERE segments.date DURING ${range}`).catch(() => []);
    const [d30, d7] = await Promise.all([volumeQuery("LAST_30_DAYS"), volumeQuery("LAST_7_DAYS")]);
    const vol = rows => Object.fromEntries(rows.map(r => [r.conversionAction.name, parseFloat(r.metrics?.allConversions || 0)]));
    const v30 = vol(d30), v7 = vol(d7);

    // 5. Enabled campaigns (to flag ones without call assets)
    const campaigns = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.id, campaign.advertising_channel_type
        FROM campaign
        WHERE campaign.status = 'ENABLED'`);

    // Build call asset map: campaign name → asset details
    const campaignCallAssets = {};
    for (const r of callAssets) {
        const cn = r.campaign.name;
        if (!campaignCallAssets[cn]) campaignCallAssets[cn] = [];
        campaignCallAssets[cn].push({
            phone_number: `+${r.asset?.callAsset?.countryCode || ""} ${r.asset?.callAsset?.phoneNumber || ""}`.trim(),
            status: r.campaignAsset?.status,
            conversion_reporting: r.asset?.callAsset?.callConversionReportingState,
        });
    }

    // Account-level call assets
    const accountCallAssets = customerCallAssets.map(r => ({
        phone_number: `+${r.asset?.callAsset?.countryCode || ""} ${r.asset?.callAsset?.phoneNumber || ""}`.trim(),
        status: r.customerAsset?.status,
        conversion_reporting: r.asset?.callAsset?.callConversionReportingState,
    }));

    // Campaign coverage
    const campaignCoverage = campaigns.map(r => ({
        campaign: r.campaign.name,
        type: r.campaign.advertisingChannelType,
        has_call_asset: !!(campaignCallAssets[r.campaign.name]?.length || accountCallAssets.length),
        call_assets: campaignCallAssets[r.campaign.name] || [],
        inherits_account_level: !campaignCallAssets[r.campaign.name]?.length && accountCallAssets.length > 0,
    }));

    // Call-related conversion actions with detail
    const callConvActions = convActions
        .filter(r => callTypes.has(r.conversionAction.type))
        .map(r => {
            const name = r.conversionAction.name;
            return {
                conversion_action: name,
                id: r.conversionAction.id,
                type: r.conversionAction.type,
                category: r.conversionAction.category,
                primary: !!r.conversionAction.primaryForGoal,
                min_call_duration_seconds: parseInt(r.conversionAction.phoneCallDurationSeconds || 0),
                counting_type: r.conversionAction.countingType,
                conversions_30d: v30[name] || 0,
                conversions_7d: v7[name] || 0,
            };
        });

    // Detect duplicates: same type + both primary
    const duplicates = [];
    const byType = {};
    for (const a of callConvActions) {
        const key = a.type;
        if (!byType[key]) byType[key] = [];
        byType[key].push(a);
    }
    for (const [type, actions] of Object.entries(byType)) {
        const primaries = actions.filter(a => a.primary);
        if (primaries.length > 1) {
            duplicates.push({
                type,
                count: primaries.length,
                actions: primaries.map(a => a.conversion_action),
                warning: `${primaries.length} primary ${type} actions — risk of double-counting if both fire`,
            });
        }
    }

    // Campaigns with no call coverage at all
    const noCoverage = campaignCoverage.filter(c => !c.has_call_asset);

    // Website call actions — flag if present but inactive
    const websiteCallActions = callConvActions.filter(a => a.type === "WEBSITE_CALL");

    // Build alerts
    const alerts = [];
    if (noCoverage.length) alerts.push(`${noCoverage.length} enabled campaign(s) have no call asset — AD_CALL conversions won't fire for them`);
    if (duplicates.length) alerts.push(...duplicates.map(d => d.warning));
    for (const wc of websiteCallActions) {
        if (wc.conversions_30d === 0) alerts.push(`"${wc.conversion_action}" (WEBSITE_CALL) has 0 conversions in 30d — verify the phone snippet is deployed and the number matches`);
        if (wc.min_call_duration_seconds >= 60) alerts.push(`"${wc.conversion_action}" minimum call duration is ${wc.min_call_duration_seconds}s — short calls won't count`);
    }
    for (const ac of callConvActions.filter(a => a.type === "AD_CALL")) {
        if (ac.conversions_30d === 0 && noCoverage.length === campaignCoverage.length) {
            alerts.push(`"${ac.conversion_action}" (AD_CALL) has 0 conversions — no campaigns have call assets attached`);
        } else if (ac.conversions_30d === 0) {
            alerts.push(`"${ac.conversion_action}" (AD_CALL) has 0 conversions in 30d but call assets exist — check if the asset is enabled`);
        }
    }

    return {
        account_level_call_assets: accountCallAssets,
        campaign_coverage: campaignCoverage,
        call_conversion_actions: callConvActions,
        duplicates,
        campaigns_without_call_asset: noCoverage.map(c => c.campaign),
        alerts,
    };
}

async function fetchAdDisapprovals(token, customerId, mccId) {
    // Ads in enabled campaigns whose policy status is anything other than clean APPROVED
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, ad_group.name, ad_group_ad.ad.id, ad_group_ad.ad.type,
               ad_group_ad.status,
               ad_group_ad.policy_summary.approval_status,
               ad_group_ad.policy_summary.review_status,
               ad_group_ad.policy_summary.policy_topic_entries
        FROM ad_group_ad
        WHERE ad_group_ad.status != 'REMOVED'
          AND campaign.status = 'ENABLED'
          AND ad_group.status = 'ENABLED'`);
    return rows
        .filter(r => (r.adGroupAd.policySummary?.approvalStatus || "APPROVED") !== "APPROVED")
        .map(r => ({
            campaign:        r.campaign.name,
            ad_group:        r.adGroup.name,
            ad_id:           r.adGroupAd.ad.id,
            ad_type:         r.adGroupAd.ad.type,
            ad_status:       r.adGroupAd.status,
            approval_status: r.adGroupAd.policySummary?.approvalStatus,
            review_status:   r.adGroupAd.policySummary?.reviewStatus,
            policy_topics:   (r.adGroupAd.policySummary?.policyTopicEntries || []).map(t => ({ topic: t.topic, type: t.type })),
        }));
}

async function fetchGoogleDailySpend(token, customerId, mccId, startDate, endDate) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT segments.date, metrics.cost_micros, metrics.clicks
        FROM customer
        WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'`);
    const byDate = {};
    for (const r of rows) {
        byDate[r.segments.date] = (byDate[r.segments.date] || 0) + parseInt(r.metrics?.costMicros || 0) / 1_000_000;
    }
    return byDate;
}

async function fetchMetaDailySpend(accountId, startDate, endDate) {
    const params = new URLSearchParams({
        access_token: META_ACCESS_TOKEN,
        fields: "spend",
        time_range: JSON.stringify({ since: startDate, until: endDate }),
        time_increment: "1",
        level: "account",
    });
    const resp = await fetchFn(`https://graph.facebook.com/${META_API_VERSION}/${accountId}/insights?${params}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error.message);
    const byDate = {};
    for (const row of (data.data || [])) byDate[row.date_start] = parseFloat(row.spend || 0);
    return byDate;
}

function detectSpendAnomaly(byDate, yesterday) {
    // Compare yesterday against the trailing 7-day average before it
    const ydaySpend = byDate[yesterday] || 0;
    const prior = [];
    for (let i = 1; i <= 7; i++) prior.push(byDate[daysAgo(i, yesterday)] ?? 0);
    const avg = prior.reduce((s, v) => s + v, 0) / prior.length;
    if (avg < 5 && ydaySpend < 5) return null; // too small to be meaningful
    if (avg === 0) {
        // No trailing spend at all — a percentage is meaningless
        return ydaySpend > 0
            ? { type: "SPEND_SPIKE", yesterday: ydaySpend, trailing_7d_avg: 0, change: "new spend" }
            : null;
    }
    const pct = Math.round(((ydaySpend - avg) / avg) * 100);
    if (pct >= 75)  return { type: "SPEND_SPIKE", yesterday: ydaySpend, trailing_7d_avg: Math.round(avg * 100) / 100, change: `+${pct}%` };
    if (pct <= -60) return { type: "SPEND_DROP",  yesterday: ydaySpend, trailing_7d_avg: Math.round(avg * 100) / 100, change: `${pct}%` };
    return null;
}

async function fetchZeroImpressionCampaigns(token, customerId, mccId, yesterday) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.status, metrics.impressions
        FROM campaign
        WHERE segments.date = '${yesterday}'
          AND campaign.status = 'ENABLED'`);
    return rows.filter(r => parseInt(r.metrics?.impressions || 0) === 0).map(r => r.campaign.name);
}

// ── Write helpers: bidding, campaign create, RSA update, extensions ──────────

function buildBiddingUpdateBody(strategy, options = {}) {
    const s = strategy.toUpperCase();
    // campaign.bidding_strategy_type is output-only: a mutate that sets just it
    // returns 200 and changes nothing. Switching strategy means setting the
    // scheme oneof, and update masks may only list leaf fields (parent scheme
    // fields are rejected with FIELD_HAS_SUBFIELDS), so each branch masks one
    // leaf of its scheme — left unset when no target is given, which selects
    // the scheme with no target. Maximize Clicks is the TARGET_SPEND scheme.
    const micros = d => String(Math.round(d * 1_000_000));
    if (s === "MANUAL_CPC") {
        return { campaignFields: { manualCpc: { enhancedCpcEnabled: false } }, updateMask: "manual_cpc.enhanced_cpc_enabled" };
    } else if (s === "ENHANCED_CPC") {
        throw new Error("Enhanced CPC was sunset by Google and can no longer be set via the API — use MANUAL_CPC or MAXIMIZE_CLICKS instead.");
    } else if (s === "MAXIMIZE_CLICKS") {
        const targetSpend = options.cpc_bid_ceiling ? { cpcBidCeilingMicros: micros(options.cpc_bid_ceiling) } : {};
        return { campaignFields: { targetSpend }, updateMask: "target_spend.cpc_bid_ceiling_micros" };
    } else if (s === "MAXIMIZE_CONVERSIONS") {
        const maximizeConversions = options.target_cpa ? { targetCpaMicros: micros(options.target_cpa) } : {};
        return { campaignFields: { maximizeConversions }, updateMask: "maximize_conversions.target_cpa_micros" };
    } else if (s === "TARGET_CPA") {
        if (!options.target_cpa) throw new Error("target_cpa (dollars) is required for TARGET_CPA strategy");
        return { campaignFields: { targetCpa: { targetCpaMicros: micros(options.target_cpa) } }, updateMask: "target_cpa.target_cpa_micros" };
    } else if (s === "TARGET_ROAS") {
        if (!options.target_roas) throw new Error("target_roas is required for TARGET_ROAS strategy (e.g. 3.0 = 300% ROAS)");
        return { campaignFields: { targetRoas: { targetRoas: options.target_roas } }, updateMask: "target_roas.target_roas" };
    } else if (s === "MAXIMIZE_CONVERSION_VALUE") {
        const maximizeConversionValue = options.target_roas ? { targetRoas: options.target_roas } : {};
        return { campaignFields: { maximizeConversionValue }, updateMask: "maximize_conversion_value.target_roas" };
    } else {
        throw new Error(`Unknown strategy: ${strategy}. Valid: MANUAL_CPC, MAXIMIZE_CLICKS, MAXIMIZE_CONVERSIONS, MAXIMIZE_CONVERSION_VALUE, TARGET_CPA, TARGET_ROAS`);
    }
}

async function setBiddingStrategy(token, customerId, mccId, campaignResourceName, strategy, options = {}) {
    const { campaignFields, updateMask } = buildBiddingUpdateBody(strategy, options);
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    campaignOperation: {
                        update:     { resourceName: campaignResourceName, ...campaignFields },
                        updateMask,
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function createGoogleCampaignFull(token, customerId, mccId, config) {
    // config: { campaign_name, daily_budget, campaign_type, bidding_strategy, ad_groups: [{name, keywords:[{text,match_type}]}] }
    const type = (config.campaign_type || "SEARCH").toUpperCase();
    // Standard Shopping: needs a linked Merchant Center ID, product ad groups,
    // one Shopping product ad each, and a root listing group (all products).
    const isShopping = type === "SHOPPING";
    if (isShopping && !config.merchant_id) throw new Error("SHOPPING campaigns need merchant_id (a Merchant Center account linked to this Google Ads account).");
    const shoppingBidMicros = String(Math.round((config.default_cpc_bid || 1) * 1_000_000));
    const mutateOperations = [];

    // Op 0: Budget
    const budgetTempName   = `customers/${customerId}/campaignBudgets/-1`;
    const campaignTempName = `customers/${customerId}/campaigns/-2`;
    mutateOperations.push({
        campaignBudgetOperation: {
            create: {
                resourceName:    budgetTempName,
                name:            `${config.campaign_name} Budget`,
                amountMicros:    String(Math.round(config.daily_budget * 1_000_000)),
                deliveryMethod:  "STANDARD",
                explicitlyShared: false,
            },
        },
    });

    // Op 1: Campaign. campaign.bidding_strategy_type is read-only, so a create
    // must set the bidding scheme oneof field — buildBiddingUpdateBody's output
    // only works for updates.
    const strategy = (config.bidding_strategy || "MANUAL_CPC").toUpperCase();
    let biddingFields;
    if (strategy === "MANUAL_CPC") {
        biddingFields = { manualCpc: {} };
    } else if (strategy === "MAXIMIZE_CLICKS") {
        biddingFields = { targetSpend: {} };
    } else if (strategy === "MAXIMIZE_CONVERSIONS") {
        biddingFields = { maximizeConversions: {} };
    } else if (strategy === "ENHANCED_CPC") {
        throw new Error("Enhanced CPC was sunset by Google and can no longer be set via the API — use MANUAL_CPC or MAXIMIZE_CLICKS instead.");
    } else if (strategy === "TARGET_CPA" || strategy === "TARGET_ROAS") {
        throw new Error(`${strategy} needs a target value, which create_campaign doesn't collect — create with MANUAL_CPC or MAXIMIZE_CONVERSIONS, then switch via set_bidding_strategy.`);
    } else {
        throw new Error(`Unknown strategy: ${strategy}. Valid for creation: MANUAL_CPC, MAXIMIZE_CLICKS, MAXIMIZE_CONVERSIONS`);
    }
    mutateOperations.push({
        campaignOperation: {
            create: {
                resourceName:            campaignTempName,
                name:                    config.campaign_name,
                status:                  "PAUSED",
                advertisingChannelType:  type,
                campaignBudget:          budgetTempName,
                networkSettings: {
                    targetGoogleSearch:  true,
                    targetSearchNetwork: false,
                    targetContentNetwork: false,
                },
                geoTargetTypeSetting: {
                    positiveGeoTargetType: "PRESENCE",
                },
                containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
                ...(isShopping ? { shoppingSetting: { merchantId: String(config.merchant_id), campaignPriority: 0, enableLocal: false } } : {}),
                ...biddingFields,
            },
        },
    });

    // Ops 2+: Ad Groups + Keywords. keywordOps maps op index → keyword so policy
    // violations (reported by op index) can be exempted and reported by name.
    const keywordOps = new Map();
    let adGroupCounter = -3;
    for (const ag of (config.ad_groups || [])) {
        const agTempName = `customers/${customerId}/adGroups/${adGroupCounter}`;
        adGroupCounter--;
        mutateOperations.push({
            adGroupOperation: {
                create: {
                    resourceName: agTempName,
                    name:         ag.name,
                    campaign:     campaignTempName,
                    status:       "ENABLED",
                    ...(isShopping ? { type: "SHOPPING_PRODUCT_ADS", cpcBidMicros: shoppingBidMicros } : {}),
                },
            },
        });
        if (isShopping) {
            mutateOperations.push({
                adGroupAdOperation: {
                    create: { adGroup: agTempName, status: "ENABLED", ad: { shoppingProductAd: {} } },
                },
            });
            mutateOperations.push({
                adGroupCriterionOperation: {
                    create: { adGroup: agTempName, status: "ENABLED", listingGroup: { type: "UNIT" }, cpcBidMicros: shoppingBidMicros },
                },
            });
            continue;
        }
        for (const kw of (ag.keywords || [])) {
            keywordOps.set(mutateOperations.length, { ad_group: ag.name, text: kw.text, match_type: (kw.match_type || "BROAD").toUpperCase() });
            mutateOperations.push({
                adGroupCriterionOperation: {
                    create: {
                        adGroup: agTempName,
                        keyword: { text: kw.text, matchType: (kw.match_type || "BROAD").toUpperCase() },
                        status:  "ENABLED",
                    },
                },
            });
        }
    }

    // Language targeting: English (Shopping takes its language from the feed
    // and rejects language criteria)
    if (!isShopping) mutateOperations.push({
        campaignCriterionOperation: {
            create: {
                campaign: campaignTempName,
                language: { languageConstant: "languageConstants/1000" },
            },
        },
    });

    // Geo targeting — geo constant IDs and/or radius (proximity) specs
    mutateOperations.push(...geoCriterionOps(campaignTempName, (config.geo_targets || []).map(normalizeGeoTargetSpec)));

    const doMutate = async (ops) => {
        const resp = await fetchFn(
            `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
            {
                method: "POST",
                headers: {
                    "Authorization":     `Bearer ${token}`,
                    "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                    "login-customer-id": mccId,
                    "Content-Type":      "application/json",
                },
                body: JSON.stringify({ mutateOperations: ops, ...(config.validate_only ? { validateOnly: true } : {}) }),
            }
        );
        return { resp, data: await resp.json() };
    };

    // The mutate is atomic, so a policy-flagged keyword fails the whole campaign.
    // When every error is an exemptible policy violation on a keyword, retry once
    // with exemption requests on just those keywords.
    let { resp, data } = await doMutate(mutateOperations);
    let exemptions = [];
    if (!resp.ok) {
        const { byOp, retryable } = collectPolicyViolations(data);
        if (retryable && [...byOp.keys()].every(i => keywordOps.has(i))) {
            exemptions = [...byOp].map(([i, v]) => ({ ...keywordOps.get(i), policies: [...new Set(v.policies)] }));
            const exemptOps = mutateOperations.map((op, i) => byOp.has(i)
                ? { adGroupCriterionOperation: { ...op.adGroupCriterionOperation, exemptPolicyViolationKeys: byOp.get(i).keys } }
                : op);
            ({ resp, data } = await doMutate(exemptOps));
        }
        if (!resp.ok) throw new Error(googleAdsError(data));
    }

    const results = data.mutateOperationResponses || [];
    return {
        campaign_resource: results[1]?.campaignResult?.resourceName,
        budget_resource:   results[0]?.campaignBudgetResult?.resourceName,
        total_ops:         mutateOperations.length,
        results_count:     results.length,
        policy_exemptions_requested: exemptions,
    };
}

async function getAdGroupAds(token, customerId, mccId, campaignSearch, adGroupSearch, adResourceName) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT
            ad_group_ad.ad.resource_name,
            ad_group_ad.ad.final_urls,
            ad_group_ad.ad.responsive_search_ad.headlines,
            ad_group_ad.ad.responsive_search_ad.descriptions,
            ad_group_ad.ad.responsive_search_ad.path1,
            ad_group_ad.ad.responsive_search_ad.path2,
            ad_group_ad.status,
            ad_group_ad.policy_summary.approval_status,
            ad_group.name,
            ad_group.status,
            campaign.name,
            campaign.status
        FROM ad_group_ad
        WHERE ad_group_ad.status != 'REMOVED'
          AND ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD'`);
    let filtered = rows;
    if (adResourceName) {
        filtered = filtered.filter(r => r.adGroupAd.ad.resourceName === adResourceName);
    } else {
        if (campaignSearch) {
            const exact = filtered.filter(r => r.campaign.name.toLowerCase() === campaignSearch.toLowerCase());
            filtered = exact.length ? exact : filtered.filter(r => r.campaign.name.toLowerCase().includes(campaignSearch.toLowerCase()));
        }
        if (adGroupSearch) {
            const exact = filtered.filter(r => r.adGroup.name.toLowerCase() === adGroupSearch.toLowerCase());
            filtered = exact.length ? exact : filtered.filter(r => r.adGroup.name.toLowerCase().includes(adGroupSearch.toLowerCase()));
        }
    }
    return filtered.map(r => ({
        resource_name: r.adGroupAd.ad.resourceName,
        campaign:      r.campaign.name,
        ad_group:      r.adGroup.name,
        // Running only if the ad, its ad group, and its campaign are all ENABLED and the ad isn't disapproved.
        status:          r.adGroupAd.status,
        ad_group_status: r.adGroup.status,
        campaign_status: r.campaign.status,
        approval_status: r.adGroupAd.policySummary?.approvalStatus || null,
        running:         r.adGroupAd.status === "ENABLED" && r.adGroup.status === "ENABLED" &&
                         r.campaign.status === "ENABLED" && r.adGroupAd.policySummary?.approvalStatus !== "DISAPPROVED",
        final_urls:    r.adGroupAd.ad.finalUrls || [],
        headlines:     (r.adGroupAd.ad.responsiveSearchAd?.headlines || []).map(h => ({ text: h.text, pinned: h.pinnedField || null })),
        descriptions:  (r.adGroupAd.ad.responsiveSearchAd?.descriptions || []).map(d => ({ text: d.text, pinned: d.pinnedField || null })),
        path1:         r.adGroupAd.ad.responsiveSearchAd?.path1 || null,
        path2:         r.adGroupAd.ad.responsiveSearchAd?.path2 || null,
    }));
}

async function updateRSA(token, customerId, mccId, adResourceName, headlines, descriptions, paths = {}) {
    // headlines / descriptions: [{text, pinned_field?}] or null to leave unchanged.
    // paths: { path1, path2 } — undefined leaves a path unchanged, "" clears it.
    const rsa = {}, mask = [];
    if (headlines) {
        rsa.headlines = headlines.map(h => ({ text: h.text, ...(h.pinned_field ? { pinnedField: h.pinned_field } : {}) }));
        mask.push("responsive_search_ad.headlines");
    }
    if (descriptions) {
        rsa.descriptions = descriptions.map(d => ({ text: d.text, ...(d.pinned_field ? { pinnedField: d.pinned_field } : {}) }));
        mask.push("responsive_search_ad.descriptions");
    }
    for (const k of ["path1", "path2"]) {
        if (paths[k] !== undefined && paths[k] !== null) {
            const v = String(paths[k]).trim();
            if (v) rsa[k] = v;
            mask.push(`responsive_search_ad.${k}`);
        }
    }
    if (!mask.length) throw new Error("updateRSA: nothing to update");
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    adOperation: {
                        update: {
                            resourceName: adResourceName,
                            responsiveSearchAd: rsa,
                        },
                        updateMask: mask.join(","),
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function updateAdFinalUrl(token, customerId, mccId, adResourceName, finalUrl) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({
                mutateOperations: [{
                    adOperation: {
                        update: {
                            resourceName: adResourceName,
                            finalUrls: [finalUrl],
                        },
                        updateMask: "final_urls",
                    },
                }],
            }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data;
}

async function listAccountAssets(token, customerId, mccId, assetTypes) {
    // assetTypes: optional array of IMAGE, TEXT, YOUTUBE_VIDEO
    let where = "asset.type != 'UNKNOWN'";
    if (assetTypes?.length) where = `asset.type IN (${assetTypes.map(t => `'${t}'`).join(",")})`;
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT asset.resource_name, asset.name, asset.type,
               asset.text_asset.text,
               asset.image_asset.full_size.url,
               asset.image_asset.full_size.width_pixels,
               asset.image_asset.full_size.height_pixels,
               asset.youtube_video_asset.youtube_video_id,
               asset.youtube_video_asset.youtube_video_title
        FROM asset
        WHERE ${where}
        ORDER BY asset.type`);
    return rows.map(r => {
        const a = r.asset;
        const base = { resource_name: a.resourceName, name: a.name || null, type: a.type };
        if (a.type === "TEXT")  return { ...base, text: a.textAsset?.text };
        if (a.type === "IMAGE") {
            const img = a.imageAsset?.fullSize || {};
            const w = parseInt(img.widthPixels || 0), h = parseInt(img.heightPixels || 0);
            let ratio = null;
            if (w && h) {
                const r = w / h;
                if (Math.abs(r - 1.91) < 0.1) ratio = "landscape_1.91:1";
                else if (Math.abs(r - 1) < 0.1)   ratio = "square_1:1";
                else if (Math.abs(r - 4) < 0.2)   ratio = "landscape_4:1";
                else if (Math.abs(r - 0.8) < 0.1) ratio = "portrait_4:5";
                else ratio = `${w}x${h}`;
            }
            return { ...base, url: img.url || null, width: w, height: h, ratio };
        }
        if (a.type === "YOUTUBE_VIDEO") return { ...base, video_id: a.youtubeVideoAsset?.youtubeVideoId, title: a.youtubeVideoAsset?.youtubeVideoTitle };
        return base;
    });
}

async function createPmaxCampaignFull(token, customerId, mccId, config) {
    // config: {
    //   campaign_name, daily_budget, bidding_strategy (MAXIMIZE_CONVERSIONS|MAXIMIZE_CONVERSION_VALUE),
    //   final_url, business_name_asset (resource_name), logo_asset (resource_name),
    //   asset_group_name,
    //   headlines: [{text}], long_headlines: [{text}], descriptions: [{text}],
    //   marketing_images: [resource_name], square_marketing_images: [resource_name],
    //   youtube_videos: [resource_name] (optional),
    //   geo_targets: [geo spec] (required — IDs or radius specs, see normalizeGeoTargetSpec),
    // }
    const mutateOperations = [];
    const budgetTemp   = `customers/${customerId}/campaignBudgets/-1`;
    const campaignTemp = `customers/${customerId}/campaigns/-2`;
    const agTemp       = `customers/${customerId}/assetGroups/-3`;

    // 1. Budget
    mutateOperations.push({
        campaignBudgetOperation: {
            create: {
                resourceName:    budgetTemp,
                name:            `${config.campaign_name} Budget`,
                amountMicros:    String(Math.round(config.daily_budget * 1_000_000)),
                deliveryMethod:  "STANDARD",
                explicitlyShared: false,
            },
        },
    });

    // 2. Text assets (must be created before asset group links)
    let tempId = -10;
    const headlineRefs = [], longHeadlineRefs = [], descriptionRefs = [];
    for (const h of (config.headlines || [])) {
        const ref = `customers/${customerId}/assets/${tempId--}`;
        mutateOperations.push({ assetOperation: { create: { resourceName: ref, textAsset: { text: h.text } } } });
        headlineRefs.push(ref);
    }
    for (const lh of (config.long_headlines || [])) {
        const ref = `customers/${customerId}/assets/${tempId--}`;
        mutateOperations.push({ assetOperation: { create: { resourceName: ref, textAsset: { text: lh.text } } } });
        longHeadlineRefs.push(ref);
    }
    for (const d of (config.descriptions || [])) {
        const ref = `customers/${customerId}/assets/${tempId--}`;
        mutateOperations.push({ assetOperation: { create: { resourceName: ref, textAsset: { text: d.text } } } });
        descriptionRefs.push(ref);
    }

    // 3. Campaign
    const strategy = (config.bidding_strategy || "MAXIMIZE_CONVERSIONS").toUpperCase();
    let biddingFields;
    if (strategy === "MAXIMIZE_CONVERSIONS") biddingFields = { maximizeConversions: {} };
    else if (strategy === "MAXIMIZE_CONVERSION_VALUE") biddingFields = { maximizeConversionValue: {} };
    else throw new Error(`PMax only supports MAXIMIZE_CONVERSIONS or MAXIMIZE_CONVERSION_VALUE, not ${strategy}`);

    mutateOperations.push({
        campaignOperation: {
            create: {
                resourceName:           campaignTemp,
                name:                   config.campaign_name,
                status:                 "PAUSED",
                advertisingChannelType: "PERFORMANCE_MAX",
                campaignBudget:         budgetTemp,
                containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
                ...biddingFields,
            },
        },
    });

    // 4. Campaign-level brand assets (business name + logo)
    mutateOperations.push({
        campaignAssetOperation: {
            create: { campaign: campaignTemp, asset: config.business_name_asset, fieldType: "BUSINESS_NAME" },
        },
    });
    mutateOperations.push({
        campaignAssetOperation: {
            create: { campaign: campaignTemp, asset: config.logo_asset, fieldType: "LOGO" },
        },
    });

    // 5. Asset group
    mutateOperations.push({
        assetGroupOperation: {
            create: {
                resourceName: agTemp,
                campaign:     campaignTemp,
                name:         config.asset_group_name || config.campaign_name,
                status:       "PAUSED",
                finalUrls:    [config.final_url],
            },
        },
    });

    // 6. Asset group asset links — all in one block after the asset group
    const assetLinks = [];
    for (const ref of headlineRefs)     assetLinks.push({ asset: ref, fieldType: "HEADLINE" });
    for (const ref of longHeadlineRefs) assetLinks.push({ asset: ref, fieldType: "LONG_HEADLINE" });
    for (const ref of descriptionRefs)  assetLinks.push({ asset: ref, fieldType: "DESCRIPTION" });
    for (const ref of (config.marketing_images || []))        assetLinks.push({ asset: ref, fieldType: "MARKETING_IMAGE" });
    for (const ref of (config.square_marketing_images || [])) assetLinks.push({ asset: ref, fieldType: "SQUARE_MARKETING_IMAGE" });
    for (const ref of (config.youtube_videos || []))          assetLinks.push({ asset: ref, fieldType: "YOUTUBE_VIDEO" });
    for (const ref of (config.logo_assets || []))             assetLinks.push({ asset: ref, fieldType: "LOGO" });

    for (const link of assetLinks) {
        mutateOperations.push({
            assetGroupAssetOperation: {
                create: { assetGroup: agTemp, ...link },
            },
        });
    }

    // 7. Geo targeting + language (English)
    mutateOperations.push({
        campaignCriterionOperation: {
            create: { campaign: campaignTemp, language: { languageConstant: "languageConstants/1000" } },
        },
    });
    mutateOperations.push(...geoCriterionOps(campaignTemp, (config.geo_targets || []).map(normalizeGeoTargetSpec)));

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({ mutateOperations }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));

    const results = data.mutateOperationResponses || [];
    return {
        campaign_resource: results.find(r => r.campaignResult)?.campaignResult?.resourceName,
        budget_resource:   results.find(r => r.campaignBudgetResult)?.campaignBudgetResult?.resourceName,
        asset_group_resource: results.find(r => r.assetGroupResult)?.assetGroupResult?.resourceName,
        total_ops:         mutateOperations.length,
        results_count:     results.length,
    };
}

const VIDEO_LANGUAGES = { en: ["English", "1000"], es: ["Spanish", "1003"], fr: ["French", "1002"], de: ["German", "1001"], pt: ["Portuguese", "1014"], it: ["Italian", "1004"], zh: ["Chinese (simplified)", "1017"], ja: ["Japanese", "1005"], ko: ["Korean", "1012"] };
function resolveVideoLanguage(input) {
    const raw = String(input || "en").trim().toLowerCase();
    if (/^\d+$/.test(raw)) return { code: raw, id: raw, name: `languageConstants/${raw}` };
    const byCode = VIDEO_LANGUAGES[raw];
    if (byCode) return { code: raw, id: byCode[1], name: byCode[0] };
    const hit = Object.entries(VIDEO_LANGUAGES).find(([, v]) => v[0].toLowerCase() === raw);
    if (hit) return { code: hit[0], id: hit[1][1], name: hit[1][0] };
    throw new Error(`Unsupported language '${input}'. Use a code (${Object.keys(VIDEO_LANGUAGES).join(", ")}), a name, or a numeric languageConstants ID.`);
}

async function createVideoCampaignFull(token, customerId, mccId, config) {
    // config: {
    //   campaign_name, daily_budget, bidding_strategy (MANUAL_CPV|MAXIMIZE_CONVERSIONS|TARGET_CPM),
    //   final_url, geo_targets: [geo spec],
    //   ad_groups: [{ name, youtube_video (asset resource name OR YouTube video ID/URL), headline, call_to_action }]
    // }
    const mutateOperations = [];
    const budgetTemp   = `customers/${customerId}/campaignBudgets/-1`;
    const campaignTemp = `customers/${customerId}/campaigns/-2`;

    // 0. Normalize youtube_videos array and resolve video references
    // Each entry can be a string (URL/ID/resource) or object { url, final_url, ad_name }
    let assetTempId = -100;
    for (const ag of (config.ad_groups || [])) {
        if (!ag.youtube_videos) ag.youtube_videos = ag.youtube_video ? [ag.youtube_video] : [];
        const resolved = [];
        for (const entry of ag.youtube_videos) {
            const isObj = typeof entry === "object" && entry !== null;
            const vid = isObj ? (entry.url || entry.video || "") : entry;
            const meta = isObj ? entry : {};
            let ref;
            if (vid.startsWith("customers/")) {
                ref = vid;
            } else {
                const idMatch = vid.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([A-Za-z0-9_-]{11})/);
                const videoId = idMatch ? idMatch[1] : vid.replace(/^https?:\/\//, "").trim();
                ref = `customers/${customerId}/assets/${assetTempId--}`;
                mutateOperations.push({
                    assetOperation: {
                        create: { resourceName: ref, youtubeVideoAsset: { youtubeVideoId: videoId } },
                    },
                });
            }
            resolved.push({ ref, final_url: meta.final_url || null, ad_name: meta.ad_name || null });
        }
        ag._resolved_videos = resolved;
    }

    // 1. Budget
    mutateOperations.push({
        campaignBudgetOperation: {
            create: {
                resourceName:    budgetTemp,
                name:            `${config.campaign_name} Budget`,
                ...(config.lifetime_budget
                    ? { period: "CUSTOM_PERIOD", totalAmountMicros: String(Math.round(config.lifetime_budget * 1_000_000)) }
                    : { amountMicros: String(Math.round(config.daily_budget * 1_000_000)) }),
                deliveryMethod:  "STANDARD",
                explicitlyShared: false,
            },
        },
    });

    // 2. Campaign
    const strategy = (config.bidding_strategy || "TARGET_CPM").toUpperCase();
    let biddingFields;
    // NOTE: API v24 rejects manualCpv on campaign create, so CPV strategies fall back to Target CPM.
    // Switch to CPV in the Google Ads UI after creation if a true CPV buy is needed.
    if (strategy === "TARGET_CPM" || strategy === "MANUAL_CPV" || strategy === "TARGET_CPV")
        biddingFields = { targetCpm: {} };
    else if (strategy === "MAXIMIZE_CONVERSIONS") biddingFields = { maximizeConversions: {} };
    else throw new Error(`Unsupported bidding strategy for Video: ${strategy}. Valid: TARGET_CPM, MAXIMIZE_CONVERSIONS`);

    mutateOperations.push({
        campaignOperation: {
            create: {
                resourceName:           campaignTemp,
                name:                   config.campaign_name,
                status:                 "PAUSED",
                advertisingChannelType: "VIDEO",
                campaignBudget:         budgetTemp,
                containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
                ...(config.start_date ? { startDateTime: `${config.start_date} 00:00:00` } : {}),
                ...(config.end_date   ? { endDateTime:   `${config.end_date} 23:59:59` } : {}),
                ...biddingFields,
            },
        },
    });

    // 3. Ad groups + in-stream video ads
    let tempCounter = -3;
    for (const ag of (config.ad_groups || [])) {
        const agTemp = `customers/${customerId}/adGroups/${tempCounter--}`;
        mutateOperations.push({
            adGroupOperation: {
                create: {
                    resourceName: agTemp,
                    name:         ag.name,
                    campaign:     campaignTemp,
                    status:       "ENABLED",
                    type:         "VIDEO_TRUE_VIEW_IN_STREAM",
                },
            },
        });

        for (let vi = 0; vi < ag._resolved_videos.length; vi++) {
            const rv = ag._resolved_videos[vi];
            mutateOperations.push({
                adGroupAdOperation: {
                    create: {
                        adGroup: agTemp,
                        status:  "ENABLED",
                        ad: {
                            name:      rv.ad_name || (ag._resolved_videos.length > 1
                                ? `${ag.name} - Video ${vi + 1}`
                                : (ag.ad_name || `${ag.name} - Video Ad`)),
                            finalUrls: [rv.final_url || config.final_url],
                            videoAd: {
                                video: { asset: rv.ref },
                                inStream: {
                                    actionButtonLabel: ag.call_to_action || "Learn More",
                                    actionHeadline:    ag.headline || config.campaign_name,
                                },
                            },
                        },
                    },
                },
            });
        }
    }

    // 4. Language targeting (default English)
    const vidLang = resolveVideoLanguage(config.language);
    mutateOperations.push({
        campaignCriterionOperation: {
            create: { campaign: campaignTemp, language: { languageConstant: `languageConstants/${vidLang.id}` } },
        },
    });

    // 5. Geo targeting
    mutateOperations.push(...geoCriterionOps(campaignTemp, (config.geo_targets || []).map(normalizeGeoTargetSpec)));

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({ mutateOperations, ...(config.validate_only ? { validateOnly: true } : {}) }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    if (config.validate_only) return { validated: true };

    const results = data.mutateOperationResponses || [];
    return {
        campaign_resource: results.find(r => r.campaignResult)?.campaignResult?.resourceName,
        budget_resource:   results.find(r => r.campaignBudgetResult)?.campaignBudgetResult?.resourceName,
        ad_groups:         results.filter(r => r.adGroupResult).map(r => r.adGroupResult.resourceName),
        ads:               results.filter(r => r.adGroupAdResult).map(r => r.adGroupAdResult.resourceName),
        total_ops:         mutateOperations.length,
        results_count:     results.length,
    };
}

// CALL assets: {phone_number, country_code} — country_code is a 2-letter region
// (US, CA, ...), default US. Returns { asset } or { error }.
function normalizeCallAsset(a = {}) {
    const raw = String(a.phone_number ?? "").trim();
    const digits = raw.replace(/\D/g, "");
    if (!raw || digits.length < 7 || digits.length > 15 || /[^\d\s()+.\-]/.test(raw)) {
        return { error: `Invalid phone_number '${raw}' — use digits with optional spaces, dashes, dots, parentheses or a leading +` };
    }
    const country = String(a.country_code ?? "US").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return { error: `Invalid country_code '${a.country_code}' — use a 2-letter region code like US or CA` };
    return { asset: { phone_number: raw, country_code: country } };
}

async function addCampaignExtensions(token, customerId, mccId, campaignResourceName, extensionType, assets) {
    // extensionType: SITELINK | CALLOUT | STRUCTURED_SNIPPET | CALL
    // CALL assets: [{phone_number, country_code}]
    // SITELINK assets: [{link_text, description1, description2, url}]
    // CALLOUT assets: [{text}]
    // STRUCTURED_SNIPPET assets: [{header, values:[]}]
    const mutateOperations = [];
    const assetTempNames   = [];

    for (let i = 0; i < assets.length; i++) {
        const tempName = `customers/${customerId}/assets/${-(i + 1)}`;
        assetTempNames.push(tempName);
        let assetCreate = { resourceName: tempName };

        if (extensionType === "SITELINK") {
            assetCreate.sitelinkAsset = {
                linkText:     assets[i].link_text,
                description1: assets[i].description1 || "",
                description2: assets[i].description2 || "",
            };
            if (assets[i].url) assetCreate.finalUrls = [assets[i].url];
        } else if (extensionType === "CALLOUT") {
            assetCreate.calloutAsset = { calloutText: assets[i].text };
        } else if (extensionType === "STRUCTURED_SNIPPET") {
            assetCreate.structuredSnippetAsset = { header: assets[i].header, values: assets[i].values || [] };
        } else if (extensionType === "CALL") {
            const { asset, error } = normalizeCallAsset(assets[i]);
            if (error) throw new Error(error);
            // Calls are counted by the account-level call conversion action(s)
            assetCreate.callAsset = {
                phoneNumber: asset.phone_number,
                countryCode: asset.country_code,
                callConversionReportingState: "USE_ACCOUNT_LEVEL_CALL_CONVERSION_ACTION",
            };
        }
        mutateOperations.push({ assetOperation: { create: assetCreate } });
    }

    // Link assets to campaign
    const fieldTypeMap = { SITELINK: "SITELINK", CALLOUT: "CALLOUT", STRUCTURED_SNIPPET: "STRUCTURED_SNIPPET", CALL: "CALL" };
    for (const tempName of assetTempNames) {
        mutateOperations.push({
            campaignAssetOperation: {
                create: {
                    campaign:  campaignResourceName,
                    asset:     tempName,
                    fieldType: fieldTypeMap[extensionType] || extensionType,
                },
            },
        });
    }

    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify({ mutateOperations }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));

    const results       = data.mutateOperationResponses || [];
    const assetResults  = results.slice(0, assets.length).map(r => r.assetResult?.resourceName).filter(Boolean);
    const linkResults   = results.slice(assets.length).map(r => r.campaignAssetResult?.resourceName).filter(Boolean);
    return { assets_created: assetResults.length, links_created: linkResults.length, asset_resources: assetResults };
}

// get_ad_extensions — sitelinks, callouts and structured snippets linked at the
// campaign and account level, returned in the same shape add_ad_extension takes
async function fetchAdExtensions(token, customerId, mccId) {
    const fields = `asset.id, asset.final_urls,
               asset.sitelink_asset.link_text, asset.sitelink_asset.description1, asset.sitelink_asset.description2,
               asset.callout_asset.callout_text,
               asset.structured_snippet_asset.header, asset.structured_snippet_asset.values`;
    const types = "('SITELINK', 'CALLOUT', 'STRUCTURED_SNIPPET')";
    const [campRows, custRows] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.status, campaign_asset.field_type, campaign_asset.status, ${fields}
            FROM campaign_asset
            WHERE campaign_asset.field_type IN ${types}
              AND campaign_asset.status != 'REMOVED'
              AND campaign.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT customer_asset.field_type, customer_asset.status, ${fields}
            FROM customer_asset
            WHERE customer_asset.field_type IN ${types}
              AND customer_asset.status != 'REMOVED'`),
    ]);

    const toAsset = (fieldType, a) => {
        if (fieldType === "SITELINK") {
            const s = a.sitelinkAsset || {};
            return { link_text: s.linkText, description1: s.description1 || "", description2: s.description2 || "", url: (a.finalUrls || [])[0] || "" };
        }
        if (fieldType === "CALLOUT") return { text: a.calloutAsset?.calloutText };
        const ss = a.structuredSnippetAsset || {};
        return { header: ss.header, values: ss.values || [] };
    };
    const group = (rows, linkKey) => {
        const out = { SITELINK: [], CALLOUT: [], STRUCTURED_SNIPPET: [] };
        for (const r of rows) {
            const ft = r[linkKey].fieldType;
            out[ft]?.push({ asset_id: r.asset.id, link_status: r[linkKey].status, ...toAsset(ft, r.asset) });
        }
        return out;
    };

    const byCampaign = {};
    for (const r of campRows) (byCampaign[r.campaign.name] ||= { status: r.campaign.status, rows: [] }).rows.push(r);
    return {
        campaigns: Object.entries(byCampaign).map(([name, c]) => ({ campaign: name, status: c.status, ...group(c.rows, "campaignAsset") })),
        account_level: group(custRows, "customerAsset"),
    };
}

// ── Helpers for new tools ─────────────────────────────────────────────────────

// list_ad_groups — all non-removed ad groups, optionally filtered by campaign name
async function listAdGroupsFull(token, customerId, mccId, campaignSearch) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT ad_group.resource_name, ad_group.id, ad_group.name, ad_group.status,
               ad_group.type, campaign.name, campaign.resource_name, campaign.status
        FROM ad_group
        WHERE ad_group.status != 'REMOVED'
        ORDER BY campaign.name, ad_group.name`);
    let filtered = rows;
    if (campaignSearch) {
        filtered = rows.filter(r => r.campaign.name.toLowerCase().includes(campaignSearch.toLowerCase()));
    }
    return filtered.map(r => ({
        ad_group_resource: r.adGroup.resourceName,
        ad_group_id:       r.adGroup.id,
        name:              r.adGroup.name,
        status:            r.adGroup.status,
        type:              r.adGroup.type,
        campaign:          r.campaign.name,
        campaign_status:   r.campaign.status,
    }));
}

// get_bidding_strategy — reads current strategy + CPC caps from the campaign resource
async function fetchBiddingStrategies(token, customerId, mccId, campaignSearch) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.status, campaign.bidding_strategy_type,
               campaign.target_spend.cpc_bid_ceiling_micros,
               campaign.maximize_conversions.target_cpa_micros,
               campaign.target_cpa.target_cpa_micros,
               campaign.target_roas.target_roas,
               campaign.maximize_conversion_value.target_roas,
               campaign.manual_cpc.enhanced_cpc_enabled
        FROM campaign
        WHERE campaign.status != 'REMOVED'
        ORDER BY campaign.name`);
    let filtered = rows;
    if (campaignSearch) {
        filtered = rows.filter(r => r.campaign.name.toLowerCase().includes(campaignSearch.toLowerCase()));
    }
    return filtered.map(r => {
        const c = r.campaign;
        const out = {
            campaign:         c.name,
            status:           c.status,
            bidding_strategy: c.biddingStrategyType,
        };
        if (c.targetSpend?.cpcBidCeilingMicros) {
            out.cpc_bid_ceiling = "$" + (parseInt(c.targetSpend.cpcBidCeilingMicros) / 1_000_000).toFixed(2);
        } else if (c.biddingStrategyType === "TARGET_SPEND" || c.biddingStrategyType === "MAXIMIZE_CLICKS") {
            out.cpc_bid_ceiling = null; // Maximize Clicks active but no cap set
        }
        if (c.targetCpa?.targetCpaMicros) {
            out.target_cpa = "$" + (parseInt(c.targetCpa.targetCpaMicros) / 1_000_000).toFixed(2);
        }
        if (c.targetRoas?.targetRoas) {
            out.target_roas = c.targetRoas.targetRoas;
        } else if (c.maximizeConversionValue?.targetRoas) {
            out.target_roas = c.maximizeConversionValue.targetRoas;
        }
        if (c.manualCpc != null) {
            out.enhanced_cpc = !!c.manualCpc.enhancedCpcEnabled;
        }
        if (!out.target_cpa && c.maximizeConversions?.targetCpaMicros) {
            out.target_cpa = "$" + (parseInt(c.maximizeConversions.targetCpaMicros) / 1_000_000).toFixed(2);
        }
        return out;
    });
}

// get_change_history — queries the change_event resource for audit trail
// change_event requires explicit BETWEEN dates (DURING not supported), max 30 days back.
async function fetchChangeHistory(token, customerId, mccId, days, resourceType) {
    const { today, yesterday } = getDateInfo();
    const lookbackDays = Math.min(days || 14, 30);
    // Google's 30-day limit is measured from now, so a midnight start date exactly
    // 30 days back is rejected (START_DATE_TOO_OLD). Stay one day inside the limit.
    const startDate = daysAgo(Math.min(lookbackDays, 29), today);
    let where = `change_event.change_date_time BETWEEN '${startDate}' AND '${today}'`;
    if (resourceType) where += ` AND change_event.change_resource_type = '${resourceType}'`;
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT change_event.change_date_time,
               change_event.change_resource_type,
               change_event.resource_change_operation,
               change_event.changed_fields,
               change_event.user_email,
               change_event.client_type,
               change_event.campaign,
               change_event.ad_group
        FROM change_event
        WHERE ${where}
        ORDER BY change_event.change_date_time DESC
        LIMIT 200`);
    return rows.map(r => {
        const e = r.changeEvent;
        return {
            timestamp:      e.changeDateTime,
            resource_type:  e.changeResourceType,
            operation:      e.resourceChangeOperation,
            changed_fields: e.changedFields || null,
            user_email:     e.userEmail || null,
            client_type:    e.clientType || null,
            campaign:       e.campaign  || null,
            ad_group:       e.adGroup   || null,
        };
    });
}

// Campaign lookup without the THIS_MONTH date filter so it
// finds campaigns regardless of whether they've spent anything this month.
async function listGoogleCampaignsAll(token, customerId, mccId) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
               campaign.serving_status, campaign.end_date_time,
               campaign_budget.amount_micros, campaign_budget.resource_name, campaign.resource_name
        FROM campaign
        WHERE campaign.status != 'REMOVED'
        ORDER BY campaign.name`);
    const today = getDateInfo().today;
    return rows.map(r => ({
        id:            r.campaign.id,
        name:          r.campaign.name,
        status:        r.campaign.status,
        // status stays the raw API value (name lookups and enable/pause rely on it);
        // ended flags an ENABLED campaign that can't serve because its end date passed.
        ...(r.campaign.status === "ENABLED" && isGoogleCampaignEnded(r.campaign, today)
            ? { ended: true, serving_status: "ENDED", end_date: String(r.campaign.endDateTime || "").slice(0, 10) || null }
            : {}),
        type:          r.campaign.advertisingChannelType,
        daily_budget:  r.campaignBudget?.amountMicros
                           ? "$" + (parseInt(r.campaignBudget.amountMicros) / 1_000_000).toFixed(2)
                           : null,
        resource_name: r.campaign.resourceName,
        budget_resource: r.campaignBudget?.resourceName,
    }));
}

// Generic googleAds:mutate wrapper for typed mutate operations
async function googleMutateOps(token, customerId, mccId, mutateOperations, { validateOnly = false } = {}) {
    const resp = await fetchFn(
        `https://googleads.googleapis.com/${GOOGLE_API_VERSION}/customers/${customerId}/googleAds:mutate`,
        {
            method: "POST",
            headers: {
                "Authorization":     `Bearer ${token}`,
                "developer-token":   GOOGLE_DEVELOPER_TOKEN,
                "login-customer-id": mccId,
                "Content-Type":      "application/json",
            },
            body: JSON.stringify(validateOnly ? { mutateOperations, validateOnly: true } : { mutateOperations }),
        }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(googleAdsError(data));
    return data.mutateOperationResponses || [];
}

// ── Campaign cleanup tools (remove_negative_keywords, remove_ad_extension,
// update_ad_schedule, audit_campaign_settings). Planning in
// src/google-campaign-settings.js; writes are validateOnly unless confirm=true.
async function handleCampaignSettingsTool(name, args) {
    const CS = require("./src/google-campaign-settings");
    const confirm = args.confirm === true;
    const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: confirm });
    if (!match) return { error: acctErr };
    const [cid, info] = match;
    const { token, error: authErr } = await getGoogleAccessToken(cid);
    if (authErr) return { error: `Auth: ${authErr}` };
    try {
        if (name === "audit_campaign_settings") {
            const audit = await CS.auditCampaignSettings(
                { googleSearch, fetchConversionGoals, getCampaignGeoTargets },
                token, cid, info.mcc,
                { campaignFilter: args.campaign_name, includeAccount: args.include_account !== false });
            return { account: info.name, ...audit };
        }

        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
        const campSel = matchByName(campaigns, c => c.name, (args.campaign_name || "").toLowerCase(), { confirmed: confirm, label: "campaign" });
        const camp = campSel.item;
        if (!camp) {
            return campSel.error
                ? { error: campSel.error, candidates: campSel.candidates }
                : { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
        }
        const campId = camp.resource_name.split("/").pop();
        let plan, extra = {};

        if (name === "remove_negative_keywords") {
            const rows = (await googleSearch(token, cid, info.mcc, `
                SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
                FROM campaign_criterion
                WHERE campaign.id = ${campId} AND campaign_criterion.type = 'KEYWORD'
                  AND campaign_criterion.negative = TRUE AND campaign_criterion.status != 'REMOVED'`))
                .map(r => ({ resource_name: r.campaignCriterion.resourceName, text: r.campaignCriterion.keyword.text, match_type: r.campaignCriterion.keyword.matchType }));
            const p = CS.planRemoveNegatives(rows, args.keywords || [], args.match_type);
            plan = p; extra = { removing: p.removing, not_found: p.not_found };
        } else if (name === "remove_ad_extension") {
            if (!(args.asset_ids || []).length && !(args.texts || []).length) return { error: "Provide asset_ids and/or texts." };
            const rows = (await googleSearch(token, cid, info.mcc, `
                SELECT campaign.id, campaign_asset.resource_name, campaign_asset.field_type, asset.id,
                       asset.callout_asset.callout_text, asset.sitelink_asset.link_text
                FROM campaign_asset
                WHERE campaign.id = ${campId} AND campaign_asset.status != 'REMOVED'`))
                .map(r => ({ resource_name: r.campaignAsset.resourceName, field_type: r.campaignAsset.fieldType, asset_id: r.asset.id,
                    text: r.asset.calloutAsset?.calloutText || r.asset.sitelinkAsset?.linkText || null }));
            const p = CS.planUnlinkAssets(rows, { assetIds: args.asset_ids || [], texts: args.texts || [] });
            plan = p; extra = { unlinking: p.unlinking, not_found: p.not_found, note: "Link removed only; assets are not deleted." };
        } else { // update_ad_schedule
            const [tzRows, schedRows] = await Promise.all([
                googleSearch(token, cid, info.mcc, `SELECT customer.time_zone FROM customer`),
                googleSearch(token, cid, info.mcc, `
                    SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier,
                           campaign_criterion.ad_schedule.day_of_week, campaign_criterion.ad_schedule.start_hour,
                           campaign_criterion.ad_schedule.start_minute, campaign_criterion.ad_schedule.end_hour,
                           campaign_criterion.ad_schedule.end_minute
                    FROM campaign_criterion
                    WHERE campaign.id = ${campId} AND campaign_criterion.type = 'AD_SCHEDULE' AND campaign_criterion.status != 'REMOVED'`),
            ]);
            const tz = tzRows[0]?.customer?.timeZone;
            const existing = CS.mapScheduleRows(schedRows);
            if (!(args.days || []).length && !(args.remove_days || []).length && !args.replace_existing) {
                return { account: info.name, campaign: camp.name, time_zone: tz, ad_schedule: existing.map(CS.fmtSlot), message: "Current schedule — pass days+start_time+end_time / remove_days / replace_existing to change" };
            }
            if ((args.days || []).length && (!args.start_time || !args.end_time)) return { error: "start_time and end_time are required with days." };
            const p = CS.planAdSchedule({ campaignResource: camp.resource_name, existing, days: args.days, start: args.start_time, end: args.end_time,
                replaceExisting: args.replace_existing === true, removeDays: args.remove_days });
            plan = p; extra = { time_zone: tz, adding: p.adding, removing: p.removing, skipped_already_present: p.skipped,
                schedule_before: existing.map(CS.fmtSlot) };
        }

        const summary = { account: info.name, campaign: camp.name, campaign_status: camp.status, ...extra, operations: plan.ops.length };
        if (!plan.ops.length) return { ...summary, message: "Nothing to change." };
        if (!confirm) {
            let validation;
            try { await googleMutateOps(token, cid, info.mcc, plan.ops, { validateOnly: true }); validation = { status: "PASSES" }; }
            catch (e) { validation = { status: "FAILS", error: e.message }; }
            return { validation, dry_run: true, message: "DRY RUN — set confirm=true to apply", ...summary };
        }
        await googleMutateOps(token, cid, info.mcc, plan.ops);
        return { success: true, ...summary };
    } catch (e) { return { error: e.message }; }
}

// Shared by manage_placements / manage_content_targeting: resolve the campaign
// and ad group a criterion write or list applies to. Returns { camp, adGroup }
// or { error: <result object> }.
async function resolveCriterionScope(token, cid, info, args, scope, action, confirm) {
    let camp = null, adGroup = null;
    if (scope !== "account") {
        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
        if (!args.campaign_name) {
            if (action !== "list") return { error: { error: "campaign_name is required.", available: campaigns.map(c => c.name) } };
        } else {
            const sel = matchByName(campaigns, c => c.name, args.campaign_name.toLowerCase(), { confirmed: confirm, label: "campaign" });
            camp = sel.item;
            if (!camp) return { error: sel.error ? { error: sel.error, candidates: sel.candidates } : { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) } };
        }
        if (scope === "ad_group" && (action !== "list" || args.ad_group_name)) {
            if (!args.ad_group_name) return { error: { error: "ad_group_name is required for level=ad_group." } };
            const groups = await listAdGroupsFull(token, cid, info.mcc, camp?.name);
            const sel = matchByName(groups, g => g.name, args.ad_group_name.toLowerCase(), { confirmed: confirm, label: "ad group" });
            adGroup = sel.item;
            if (!adGroup) return { error: sel.error ? { error: sel.error, candidates: sel.candidates } : { error: `No ad group matching '${args.ad_group_name}'`, available: groups.map(g => g.name) } };
        }
    }
    return { camp, adGroup };
}

// ── Placement exclusions / inclusions (manage_placements) ────────────────────
// Planning in src/google-placements.js. Dry runs validate against the API
// (validateOnly); confirm=true applies in one atomic mutate.
async function handlePlacementsTool(args) {
    const PL = require("./src/google-placements");
    const action  = args.action || "list";
    const confirm = args.confirm === true;
    const kind    = args.kind || (action === "include" ? "inclusion" : "exclusion");
    const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: confirm });
    if (!match) return { error: acctErr };
    if (!["list", "exclude", "include", "remove"].includes(action)) return { error: `Unknown action '${action}'. Valid: list, exclude, include, remove.` };
    if (!["exclusion", "inclusion"].includes(kind)) return { error: "kind must be 'exclusion' or 'inclusion'." };
    // exclude/include fix the polarity; kind only matters for list/remove
    const negative = action === "exclude" ? true : action === "include" ? false : kind === "exclusion";
    const scope = args.level || (action === "include" || (action === "remove" && !negative) ? "ad_group" : "campaign");
    if (!["account", "campaign", "ad_group"].includes(scope)) return { error: "level must be account, campaign or ad_group." };
    if (!negative && scope !== "ad_group") return { error: "Inclusions (positive placement targeting) are set at ad_group level only." };
    if (scope === "account" && !negative) return { error: "Account level supports exclusions only." };

    let placements = [];
    if (action !== "list") {
        if (!(args.placements || []).length) return { error: "Provide placements (YouTube channel IDs/URLs, video IDs/URLs, domains, or app IDs)." };
        try { placements = args.placements.map(x => PL.parsePlacement(x, args.placement_type)); }
        catch (e) { return { error: e.message }; }
    }

    const { token, error: authErr } = await getGoogleAccessToken(match[0]);
    if (authErr) return { error: `Auth: ${authErr}` };
    const [cid, info] = match;
    try {
        const sc = await resolveCriterionScope(token, cid, info, args, scope, action, confirm);
        if (sc.error) return sc.error;
        const { camp, adGroup } = sc;
        const campId = camp ? camp.resource_name.split("/").pop() : null;
        const rows = (await googleSearch(token, cid, info.mcc, PL.placementQuery(scope, { campaignId: campId, adGroupId: adGroup?.ad_group_id })))
            .map(r => PL.mapRow(scope, r)).filter(Boolean);
        const existing = rows.filter(r => r.negative === negative);
        const scopeInfo = { level: scope, ...(camp ? { campaign: camp.name } : {}), ...(adGroup ? { ad_group: adGroup.name } : {}) };

        if (action === "list") {
            const top = clampTopN(args.top_n, 200);
            const shown = rows.filter(r => args.kind ? r.negative === negative : true).slice(0, top);
            return {
                account: info.name, ...scopeInfo,
                exclusions: shown.filter(r => r.negative).map(({ negative: _n, key: _k, ...r }) => r),
                inclusions: shown.filter(r => !r.negative).map(({ negative: _n, key: _k, ...r }) => r),
                totals: { exclusions: rows.filter(r => r.negative).length, inclusions: rows.filter(r => !r.negative).length },
            };
        }

        const plan = action === "remove"
            ? PL.planRemove({ scope, placements, existing })
            : PL.planAdd({
                scope, parentResource: scope === "ad_group" ? adGroup.ad_group_resource : camp?.resource_name,
                placements, existing, negative,
                cpcBidMicros: args.cpc_bid ? Math.round(Number(args.cpc_bid) * 1_000_000) : null,
            });
        const summary = {
            account: info.name, ...scopeInfo, action, kind: negative ? "exclusion" : "inclusion",
            ...(action === "remove" ? { removing: plan.removing, not_found: plan.not_found }
                                    : { adding: plan.adding, skipped_already_present: plan.skipped_already_present }),
            operations: plan.ops.length,
        };
        if (!plan.ops.length) return { ...summary, message: "Nothing to change." };
        if (!confirm) {
            let validation;
            try { await googleMutateOps(token, cid, info.mcc, plan.ops, { validateOnly: true }); validation = { status: "PASSES" }; }
            catch (e) { validation = { status: "FAILS", error: e.message }; }
            return { validation, dry_run: true, message: "DRY RUN — set confirm=true to apply", ...summary };
        }
        await googleMutateOps(token, cid, info.mcc, plan.ops);
        return { success: true, ...summary };
    } catch (e) { return { error: e.message }; }
}

// ── Content exclusions / targeting (manage_content_targeting) ────────────────
// Topics (campaign / ad group) and content labels (account / campaign / ad group).
// Planning in src/google-content-targeting.js; dry runs use validateOnly.
async function handleContentTargetingTool(args) {
    const CT = require("./src/google-content-targeting");
    const action  = args.action || "list";
    const confirm = args.confirm === true;
    const kind    = args.kind || (action === "include" ? "inclusion" : "exclusion");
    if (!["list", "exclude", "include", "remove", "search_topics"].includes(action)) return { error: `Unknown action '${action}'. Valid: list, exclude, include, remove, search_topics.` };
    if (!["exclusion", "inclusion"].includes(kind)) return { error: "kind must be 'exclusion' or 'inclusion'." };
    const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: confirm });
    if (!match) return { error: acctErr };
    const negative = action === "exclude" ? true : action === "include" ? false : kind === "exclusion";
    const scope = args.level || (action === "include" || (action === "remove" && !negative) ? "ad_group" : "campaign");
    if (!["account", "campaign", "ad_group"].includes(scope)) return { error: "level must be account, campaign or ad_group." };
    if (!negative && scope !== "ad_group") return { error: "Inclusions (positive topic targeting) are set at ad_group level only." };
    const topicsIn = args.topics || [], labelsIn = args.content_labels || [];
    if (!negative && labelsIn.length) return { error: "Content labels can only be excluded, not targeted." };
    if (scope === "ad_group" && labelsIn.length) return { error: "Content labels can't be set at ad_group level — use level=campaign or account." };
    if (scope === "account" && topicsIn.length) return { error: "Topics can't be set at account level — use level=campaign or ad_group. Content labels support account level." };
    if (["exclude", "include", "remove"].includes(action) && !topicsIn.length && !labelsIn.length) return { error: "Provide topics and/or content_labels." };

    const [cid, info] = match;
    const { token, error: authErr } = await getGoogleAccessToken(cid);
    if (authErr) return { error: `Auth: ${authErr}` };
    try {
        const needTopics = action === "search_topics" || topicsIn.length > 0;
        const constants = needTopics
            ? (await googleSearch(token, cid, info.mcc, "SELECT topic_constant.id, topic_constant.path FROM topic_constant"))
                .map(r => ({ id: r.topicConstant.id, path: r.topicConstant.path || [] }))
            : [];
        if (action === "search_topics") {
            const topics = CT.searchTopics(constants, args.query, clampTopN(args.top_n, 50));
            return { account: info.name, query: args.query || null, topics, note: "Pass id or path in topics[] for exclude/include/remove." };
        }

        let targets = [];
        try {
            targets = [...topicsIn.map(t => CT.resolveTopic(t, constants)), ...labelsIn.map(CT.parseContentLabel)];
        } catch (e) { return { error: e.message }; }

        const sc = await resolveCriterionScope(token, cid, info, args, scope, action, confirm);
        if (sc.error) return sc.error;
        const { camp, adGroup } = sc;
        const campId = camp ? camp.resource_name.split("/").pop() : null;
        const rows = (await googleSearch(token, cid, info.mcc, CT.contentQuery(scope, { campaignId: campId, adGroupId: adGroup?.ad_group_id })))
            .map(r => CT.mapRow(scope, r)).filter(Boolean);
        const existing = rows.filter(r => r.negative === negative);
        const scopeInfo = { level: scope, ...(camp ? { campaign: camp.name } : {}), ...(adGroup ? { ad_group: adGroup.name } : {}) };

        if (action === "list") {
            const shape = ({ negative: _n, key: _k, ...r }) => r;
            const shown = rows.filter(r => args.kind ? r.negative === negative : true);
            return {
                account: info.name, ...scopeInfo,
                exclusions: shown.filter(r => r.negative).map(shape),
                inclusions: shown.filter(r => !r.negative).map(shape),
                totals: { exclusions: rows.filter(r => r.negative).length, inclusions: rows.filter(r => !r.negative).length },
            };
        }

        const plan = action === "remove"
            ? CT.planRemove({ scope, targets, existing })
            : CT.planAdd({ scope, parentResource: scope === "ad_group" ? adGroup.ad_group_resource : camp?.resource_name, targets, existing, negative });
        const unknownLabels = targets.filter(t => t.kind === "CONTENT_LABEL" && t.known === false).map(t => t.value);
        const summary = {
            account: info.name, ...scopeInfo, action, kind: negative ? "exclusion" : "inclusion",
            ...(action === "remove" ? { removing: plan.removing, not_found: plan.not_found }
                                    : { adding: plan.adding, skipped_already_present: plan.skipped_already_present }),
            operations: plan.ops.length,
            ...(unknownLabels.length ? { warnings: [`Label(s) not in the common list: ${unknownLabels.join(", ")} — Google validates them on the dry run.`] } : {}),
        };
        if (!plan.ops.length) return { ...summary, message: "Nothing to change." };
        if (!confirm) {
            let validation;
            try { await googleMutateOps(token, cid, info.mcc, plan.ops, { validateOnly: true }); validation = { status: "PASSES" }; }
            catch (e) { validation = { status: "FAILS", error: e.message }; }
            return { validation, dry_run: true, message: "DRY RUN — set confirm=true to apply", ...summary };
        }
        await googleMutateOps(token, cid, info.mcc, plan.ops);
        return { success: true, ...summary };
    } catch (e) { return { error: e.message }; }
}

// ── Standard Shopping listing groups (manage_shopping_listing_groups) ────────
// Planning lives in src/google-listing-groups.js; this does the lookups and
// runs the single atomic mutate (validateOnly for dry runs).
async function handleShoppingListingGroups(args) {
    const LG = require("./src/google-listing-groups");
    const action  = args.action || "view";
    const confirm = args.confirm === true;
    const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, args.account_name, { confirmed: confirm });
    if (!match) return { error: acctErr };
    const [cid, info] = match;
    const { token, error: authErr } = await getGoogleAccessToken(cid);
    if (authErr) return { error: `Auth: ${authErr}` };

    const campRows = await googleSearch(token, cid, info.mcc, `
        SELECT campaign.id, campaign.name, campaign.status, campaign.bidding_strategy_type
        FROM campaign
        WHERE campaign.advertising_channel_type = 'SHOPPING' AND campaign.status != 'REMOVED'`);
    const campaigns = campRows.map(r => ({ id: r.campaign.id, name: r.campaign.name, status: r.campaign.status, bidding: r.campaign.biddingStrategyType }));
    const campSel = matchByName(campaigns, c => c.name, args.campaign_name, { confirmed: confirm, label: "campaign" });
    if (!campSel.item) {
        return campSel.error
            ? { error: campSel.error, candidates: campSel.candidates }
            : { error: `No Standard Shopping campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
    }
    const camp = campSel.item;

    const agRows = await googleSearch(token, cid, info.mcc, `
        SELECT ad_group.resource_name, ad_group.id, ad_group.name, ad_group.cpc_bid_micros
        FROM ad_group
        WHERE campaign.id = ${camp.id} AND ad_group.status != 'REMOVED'`);
    const adGroups = agRows.map(r => ({ rn: r.adGroup.resourceName, id: r.adGroup.id, name: r.adGroup.name,
        cpc_bid: r.adGroup.cpcBidMicros ? Number(r.adGroup.cpcBidMicros) / 1_000_000 : null }));
    let adGroup;
    if (args.ad_group_name) {
        const agSel = matchByName(adGroups, g => g.name, args.ad_group_name, { confirmed: confirm, label: "ad group" });
        if (!agSel.item) return { error: agSel.error || `No ad group matching '${args.ad_group_name}'`, available: adGroups.map(g => g.name) };
        adGroup = agSel.item;
    } else if (adGroups.length === 1) {
        adGroup = adGroups[0];
    } else {
        return { error: `${camp.name} has ${adGroups.length} ad groups — pass ad_group_name.`, available: adGroups.map(g => g.name) };
    }

    const readTree = async () => LG.parseTree(await googleSearch(token, cid, info.mcc, `
        SELECT ${LG.LISTING_GROUP_QUERY_FIELDS}
        FROM ad_group_criterion
        WHERE ad_group.id = ${adGroup.id}
          AND ad_group_criterion.type = 'LISTING_GROUP'
          AND ad_group_criterion.status != 'REMOVED'`));
    const tree = await readTree();
    const base = { account: info.name, campaign: camp.name, ad_group: adGroup.name, bidding_strategy: camp.bidding };

    if (action === "view") return { ...base, ...LG.describeTree(tree) };

    let plan;
    const unmatched = [];
    const resolved = [];
    if (action === "split") {
        if (!args.dimension) return { error: "dimension is required for split." };
        const nodes = [];
        const titleNodes = (args.nodes || []).filter(n => n.title_contains);
        if (titleNodes.length && args.dimension !== "item_id") return { error: "title_contains only works with dimension=item_id." };
        if (titleNodes.length) {
            const rows = await googleSearch(token, cid, info.mcc, `
                SELECT campaign.id, segments.product_item_id, segments.product_title, metrics.impressions
                FROM shopping_performance_view
                WHERE campaign.id = ${camp.id} AND segments.date ${resolveGaqlDateClause("LAST_90_DAYS")}`);
            const lookups = LG.resolveTitles(rows, titleNodes.map(n => n.title_contains));
            lookups.forEach((l, i) => {
                const n = titleNodes[i];
                if (!l.matches.length) unmatched.push(l.pattern);
                for (const m of l.matches) {
                    nodes.push({ value: m.item_id, exclude: n.exclude, cpc_bid: n.cpc_bid });
                    resolved.push({ pattern: l.pattern, item_id: m.item_id, title: m.title });
                }
            });
        }
        for (const n of args.nodes || []) if (!n.title_contains) nodes.push(n);
        if (!nodes.length) return { ...base, error: "No nodes to apply — no titles matched.", unmatched_patterns: unmatched };
        plan = LG.planSplit({ tree, adGroupRn: adGroup.rn, adGroupCpcBid: adGroup.cpc_bid, dimension: args.dimension, nodes, othersCpcBid: args.others_cpc_bid });
    } else if (action === "reset") {
        plan = LG.planReset({ tree, adGroupRn: adGroup.rn, adGroupCpcBid: adGroup.cpc_bid, othersCpcBid: args.others_cpc_bid });
    } else {
        return { error: `Unknown action '${action}'. Use view, split or reset.` };
    }
    if (plan.error) return { ...base, error: plan.error, current: LG.describeTree(tree) };

    const warnings = [...plan.warnings];
    if (unmatched.length) warnings.push(`No product title matched: ${unmatched.join(", ")}`);
    const bidsSet = plan.planned.some(n => !n.excluded && n.cpc_bid !== null);
    if (camp.bidding !== "MANUAL_CPC" && bidsSet) {
        warnings.push(`Campaign bids with ${camp.bidding}: unit CPC bids are ignored; only exclusions take effect.`);
    }
    const shared = { ...base, action, current: LG.describeTree(tree), planned: plan.planned,
        ...(resolved.length ? { matched_products: resolved } : {}), ...(warnings.length ? { warnings } : {}) };

    if (!confirm) {
        await googleMutateOps(token, cid, info.mcc, plan.ops, { validateOnly: true });
        return { dry_run: true, message: "DRY RUN — Google validated these changes without saving. Set confirm=true to apply.", ...shared };
    }
    await googleMutateOps(token, cid, info.mcc, plan.ops);
    return { success: true, ...shared, after: LG.describeTree(await readTree()) };
}

// ── Shopping / product-level reporting ───────────────────────────────────────
// shopping_performance_view is the product-level report in the Google Ads API.
// It covers Shopping *and* Performance Max retail campaigns, segmented by the
// Merchant Center product dimensions.
//
// Two field-naming traps, both verified against the v24 resource definitions:
//   * There is no `product_custom_label*` segment. Feed custom labels come back
//     as segments.product_custom_attribute0-4, so group_by names are mapped.
//   * Product type is levelled (product_type_l1..l5); `product_type` alone is
//     not a field. We group on l1, the level people actually merchandise on.
//
// MERCHANT CENTER (future integration point): everything below is Ads-side, so
// a product only appears once it has served. Feed attributes that only Merchant
// Center knows — full titles, GTIN/MPN, availability, price, and above all
// disapprovals/product status — require the Merchant Center Content API and the
// separate https://www.googleapis.com/auth/content OAuth scope. That would slot
// in here as a fetchMerchantProducts() joined to these rows on item_id. See
// README "Merchant Center (future)". Deliberately out of scope for this pass.
const SHOPPING_GROUP_DIMENSIONS = {
    item_id:        { field: "segments.product_item_id",           key: "productItemId" },
    title:          { field: "segments.product_title",             key: "productTitle" },
    product_type:   { field: "segments.product_type_l1",           key: "productTypeL1" },
    brand:          { field: "segments.product_brand",             key: "productBrand" },
    custom_label_0: { field: "segments.product_custom_attribute0", key: "productCustomAttribute0" },
    custom_label_1: { field: "segments.product_custom_attribute1", key: "productCustomAttribute1" },
    custom_label_2: { field: "segments.product_custom_attribute2", key: "productCustomAttribute2" },
    custom_label_3: { field: "segments.product_custom_attribute3", key: "productCustomAttribute3" },
    custom_label_4: { field: "segments.product_custom_attribute4", key: "productCustomAttribute4" },
};

// Row caps keep these reports inside a model context window. Anything that can
// return thousands of rows (products, search terms, listing nodes) must cap.
const TOP_N_MAX = 500;
function clampTopN(value, fallback) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(n, TOP_N_MAX);
}

const emptyAgg = () => ({ spend: 0, impressions: 0, clicks: 0, conversions: 0, conv_value: 0 });

function addAgg(agg, r) {
    agg.spend       += parseInt(r.metrics?.costMicros || 0) / 1_000_000;
    agg.impressions += parseInt(r.metrics?.impressions || 0);
    agg.clicks      += parseInt(r.metrics?.clicks || 0);
    agg.conversions += parseFloat(r.metrics?.conversions || 0);
    agg.conv_value  += parseFloat(r.metrics?.conversionsValue || 0);
}

function mergeAgg(target, src) {
    for (const k of Object.keys(target)) target[k] += src[k];
}

// Derived metrics are computed from the summed totals, never averaged from the
// API's per-row ctr/average_cpc — averaging those across rolled-up rows is wrong.
function shapeAgg(agg) {
    const { spend, impressions, clicks, conversions, conv_value } = agg;
    const cpa  = conversions > 0 ? Math.round((spend / conversions) * 100) / 100 : null;
    const roas = spend > 0 && conv_value > 0 ? Math.round((conv_value / spend) * 100) / 100 : null;
    return {
        spend:       Math.round(spend * 100) / 100,
        impressions,
        clicks,
        ctr:         impressions > 0 ? ((clicks / impressions) * 100).toFixed(2) + "%" : "0.00%",
        avg_cpc:     "$" + (clicks > 0 ? (spend / clicks).toFixed(2) : "0.00"),
        conversions: Math.round(conversions * 100) / 100,
        conv_value:  Math.round(conv_value * 100) / 100,
        cpa:         cpa != null ? "$" + cpa : null,
        roas,
    };
}

async function fetchShoppingPerformance(token, customerId, mccId, dateClause, groupBy, topN) {
    const dim = SHOPPING_GROUP_DIMENSIONS[groupBy];
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT ${dim.field},
               metrics.cost_micros, metrics.impressions, metrics.clicks,
               metrics.conversions, metrics.conversions_value
        FROM shopping_performance_view
        WHERE segments.date ${dateClause}`);

    // The API returns one row per combination of every selected segment, so the
    // same dimension value can appear more than once — roll up client-side.
    const byValue = new Map();
    const totals  = emptyAgg();
    for (const r of rows) {
        const value = r.segments?.[dim.key] ?? "(not set)";
        if (!byValue.has(value)) byValue.set(value, emptyAgg());
        addAgg(byValue.get(value), r);
        addAgg(totals, r);
    }

    const all = [...byValue.entries()]
        .map(([value, agg]) => ({ value, agg }))
        .sort((a, b) => b.agg.spend - a.agg.spend);

    const shown = all.slice(0, topN);
    const shownSpend = shown.reduce((s, x) => s + x.agg.spend, 0);

    return {
        rows: shown.map(({ value, agg }) => ({ [groupBy]: value, ...shapeAgg(agg) })),
        totals: {
            ...shapeAgg(totals),
            [`distinct_${groupBy}_values`]: all.length,
        },
        returned: {
            rows_returned:      shown.length,
            rows_total:         all.length,
            spend_returned:     Math.round(shownSpend * 100) / 100,
            share_of_spend:     totals.spend > 0 ? ((shownSpend / totals.spend) * 100).toFixed(1) + "%" : "0.0%",
            truncated:          all.length > shown.length,
        },
    };
}

// Campaign-level spend for the campaign types that can serve product ads, used
// to reconcile the product report against get_campaign_performance.
async function fetchProductServingCampaignSpend(token, customerId, mccId, dateClause) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.advertising_channel_type, metrics.cost_micros
        FROM campaign
        WHERE segments.date ${dateClause}
          AND campaign.advertising_channel_type IN ('SHOPPING', 'PERFORMANCE_MAX')`);
    const campaigns = new Map();
    let spend = 0;
    for (const r of rows) {
        const cost = parseInt(r.metrics?.costMicros || 0) / 1_000_000;
        const name = r.campaign.name;
        if (!campaigns.has(name)) campaigns.set(name, { campaign: name, type: r.campaign.advertisingChannelType, spend: 0 });
        campaigns.get(name).spend += cost;
        spend += cost;
    }
    return {
        spend,
        campaigns: [...campaigns.values()]
            .map(c => ({ ...c, spend: Math.round(c.spend * 100) / 100 }))
            .sort((a, b) => b.spend - a.spend),
    };
}

// ── PMax channel performance ─────────────────────────────────────────────────
// From v23, segments.ad_network_type on a PERFORMANCE_MAX campaign returns the
// channel the ad served on instead of a blanket MIXED. Verified live on v24:
//   SEARCH, SEARCH_PARTNERS, CONTENT (= Display), YOUTUBE, GMAIL, DISCOVER, MAPS.
// Shopping is not a network value — Shopping ads are SEARCH rows with
// segments.ad_using_product_data = true. Product ads on other networks (e.g.
// dynamic product ads on Display) stay on their network and show up in
// format_split instead. MIXED / UNKNOWN rows are treated as unattributed.
// metrics.view_through_conversions cannot be selected with ad_using_product_data
// or ad_using_video, so it comes from a second network-only query.
const PMAX_CHANNEL_MIN_API_VERSION = 23;
const PMAX_NETWORK_CHANNELS = {
    SEARCH:                "Search",
    SEARCH_PARTNERS:       "Search Partners",
    CONTENT:               "Display",
    YOUTUBE:               "YouTube",
    GMAIL:                 "Gmail",
    DISCOVER:              "Discover",
    MAPS:                  "Maps",
    GOOGLE_TV:             "Google TV",
    GOOGLE_OWNED_CHANNELS: "Google Owned Channels",
};
const PMAX_UNATTRIBUTED = "Unattributed";

function pmaxChannelName(network, usingProductData) {
    if (network === "SEARCH" && usingProductData) return "Shopping";
    return PMAX_NETWORK_CHANNELS[network] || PMAX_UNATTRIBUTED;
}

const roundMoney = n => Math.round(n * 100) / 100;
const sharePct = (part, whole) => whole > 0 ? ((part / whole) * 100).toFixed(1) + "%" : "0.0%";

// Pure aggregation over the three raw GAQL result sets, exported for tests.
//   channelRows:  campaign × network × product × video, no VTC
//   vtcRows:      campaign × network, with view_through_conversions (null if that query failed)
//   campaignRows: campaign totals, unsegmented
function buildPmaxChannelReport(channelRows, vtcRows, campaignRows, campaignFilter) {
    const keep = name => !campaignFilter || name.toLowerCase().includes(campaignFilter.toLowerCase());
    const campaigns = new Map();
    const getCamp = name => {
        if (!campaigns.has(name)) campaigns.set(name, { total: emptyAgg(), channels: new Map(), networks: new Set() });
        return campaigns.get(name);
    };
    const getChan = (camp, channel) => {
        if (!camp.channels.has(channel)) {
            camp.channels.set(channel, { agg: emptyAgg(), vtc: vtcRows ? 0 : null, format: { product_ads: 0, video_ads: 0, other: 0 } });
        }
        return camp.channels.get(channel);
    };

    for (const r of campaignRows) {
        const name = r.campaign?.name;
        if (!name || !keep(name)) continue;
        addAgg(getCamp(name).total, r);
    }

    for (const r of channelRows) {
        const name = r.campaign?.name;
        if (!name || !keep(name)) continue;
        const network = r.segments?.adNetworkType || "UNSPECIFIED";
        const product = !!r.segments?.adUsingProductData;
        const video   = !!r.segments?.adUsingVideo;
        const camp = getCamp(name);
        camp.networks.add(network);
        const chan = getChan(camp, pmaxChannelName(network, product));
        addAgg(chan.agg, r);
        const cost = parseInt(r.metrics?.costMicros || 0) / 1_000_000;
        if (product) chan.format.product_ads += cost;
        else if (video) chan.format.video_ads += cost;
        else chan.format.other += cost;
    }

    // SEARCH VTC can't be split between Search and Shopping, so it lands on Search.
    for (const r of vtcRows || []) {
        const name = r.campaign?.name;
        if (!name || !keep(name)) continue;
        const vtc = parseFloat(r.metrics?.viewThroughConversions || 0);
        if (!vtc) continue;
        getChan(getCamp(name), pmaxChannelName(r.segments?.adNetworkType, false)).vtc += vtc;
    }

    const shapeChannel = (channel, c, campSpend, campConv) => ({
        channel,
        ...shapeAgg(c.agg),
        view_through_conversions: c.vtc == null ? null : roundMoney(c.vtc),
        share_of_spend:       sharePct(c.agg.spend, campSpend),
        share_of_conversions: sharePct(c.agg.conversions, campConv),
        format_split: {
            product_ads: roundMoney(c.format.product_ads),
            video_ads:   roundMoney(c.format.video_ads),
            other:       roundMoney(c.format.other),
        },
    });

    // Gap = campaign spend the segmented query never returned. It is unattributed
    // too, alongside any MIXED/UNKNOWN rows the query did return.
    const reconcile = (campAgg, chanMap) => {
        const chanSpend = [...chanMap.values()].reduce((s, c) => s + c.agg.spend, 0);
        const chanConv  = [...chanMap.values()].reduce((s, c) => s + c.agg.conversions, 0);
        const unknownRows = chanMap.get(PMAX_UNATTRIBUTED)?.agg.spend || 0;
        const gap = campAgg.spend - chanSpend;
        const unattributed = roundMoney(unknownRows + gap) || 0;   // || 0 drops float -0
        const flagged = Math.abs(unattributed) > Math.max(1, campAgg.spend * 0.005);
        return {
            campaign_spend:            roundMoney(campAgg.spend),
            sum_of_channels_spend:     roundMoney(chanSpend),
            difference:                roundMoney(gap),
            unknown_channel_spend:     roundMoney(unknownRows),
            total_unattributed_spend:  roundMoney(unattributed),
            unattributed_share:        sharePct(unattributed, campAgg.spend),
            campaign_conversions:      roundMoney(campAgg.conversions),
            sum_of_channels_conversions: roundMoney(chanConv),
            flagged,
        };
    };

    const accountTotal = emptyAgg();
    const accountChannels = new Map();
    const campaignOut = [];
    for (const [name, camp] of campaigns) {
        if (camp.total.spend === 0 && camp.channels.size === 0) continue;
        mergeAgg(accountTotal, camp.total);
        for (const [channel, c] of camp.channels) {
            if (!accountChannels.has(channel)) {
                accountChannels.set(channel, { agg: emptyAgg(), vtc: vtcRows ? 0 : null, format: { product_ads: 0, video_ads: 0, other: 0 } });
            }
            const a = accountChannels.get(channel);
            mergeAgg(a.agg, c.agg);
            if (a.vtc != null) a.vtc += c.vtc || 0;
            for (const k of Object.keys(a.format)) a.format[k] += c.format[k];
        }
        campaignOut.push({
            campaign: name,
            totals: shapeAgg(camp.total),
            channels: [...camp.channels.entries()]
                .sort((a, b) => b[1].agg.spend - a[1].agg.spend)
                .map(([ch, c]) => shapeChannel(ch, c, camp.total.spend, camp.total.conversions)),
            reconciliation: reconcile(camp.total, camp.channels),
            _networks: camp.networks,
        });
    }
    campaignOut.sort((a, b) => b.totals.spend - a.totals.spend);

    const allNetworks = new Set(campaignOut.flatMap(c => [...c._networks]));
    for (const c of campaignOut) delete c._networks;

    const accountRollup = [...accountChannels.entries()]
        .sort((a, b) => b[1].agg.spend - a[1].agg.spend)
        .map(([ch, c]) => shapeChannel(ch, c, accountTotal.spend, accountTotal.conversions));

    const display = accountRollup.find(c => c.channel === "Display");
    const display_summary = display ? {
        spend:                    display.spend,
        conversions:              display.conversions,
        conv_value:               display.conv_value,
        view_through_conversions: display.view_through_conversions,
        cpa:                      display.cpa,
        roas:                     display.roas,
        share_of_spend:           display.share_of_spend,
        share_of_conversions:     display.share_of_conversions,
        product_ad_spend:         display.format_split.product_ads,
    } : { spend: 0, conversions: 0, conv_value: 0, roas: null, share_of_spend: "0.0%", share_of_conversions: "0.0%", note: "No Display (CONTENT) spend in this period." };

    const unattributedOnly = allNetworks.size > 0 && [...allNetworks].every(n => !PMAX_NETWORK_CHANNELS[n]);

    return {
        campaigns: campaignOut,
        account_rollup: { totals: shapeAgg(accountTotal), channels: accountRollup },
        display_summary,
        reconciliation: reconcile(accountTotal, accountChannels),
        unattributed_only: unattributedOnly,
        networks_seen: [...allNetworks].sort(),
    };
}

async function fetchPmaxChannelPerformance(token, customerId, mccId, dateClause, campaignFilter) {
    const where = `WHERE campaign.advertising_channel_type = 'PERFORMANCE_MAX' AND segments.date ${dateClause}`;
    const [channelRows, campaignRows] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, segments.ad_network_type,
                   segments.ad_using_product_data, segments.ad_using_video,
                   metrics.cost_micros, metrics.impressions, metrics.clicks,
                   metrics.conversions, metrics.conversions_value
            FROM campaign ${where}`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks,
                   metrics.conversions, metrics.conversions_value
            FROM campaign ${where}`),
    ]);
    let vtcRows = null, vtcError = null;
    try {
        vtcRows = await googleSearch(token, customerId, mccId, `
            SELECT campaign.name, segments.ad_network_type, metrics.view_through_conversions
            FROM campaign ${where}`);
    } catch (e) { vtcError = e.message; }
    return { ...buildPmaxChannelReport(channelRows, vtcRows, campaignRows, campaignFilter), vtcError };
}

// ── PMax listing groups (product partitioning inside an asset group) ─────────
// Structure lives on asset_group_listing_group_filter; metrics are only exposed
// through asset_group_product_group_view, which joins back on the filter's
// resource name. Verified against the v24 resource definitions.
function listingCaseValueLabel(cv) {
    if (!cv) return null;   // root node — the whole inventory
    const val = v => (v === undefined || v === null || v === "" ? "(everything else)" : v);
    if (cv.productItemId)   return `item_id = ${val(cv.productItemId.value)}`;
    if (cv.productBrand)    return `brand = ${val(cv.productBrand.value)}`;
    if (cv.productType)     return `product_type_${(cv.productType.level || "LEVEL1").toLowerCase()} = ${val(cv.productType.value)}`;
    if (cv.productCategory) return `category_${(cv.productCategory.level || "LEVEL1").toLowerCase()} = ${val(cv.productCategory.categoryId)}`;
    if (cv.productCondition) return `condition = ${val(cv.productCondition.condition)}`;
    if (cv.productChannel)  return `channel = ${val(cv.productChannel.channel)}`;
    if (cv.productCustomAttribute) {
        // INDEX0..INDEX4 map to the feed's custom_label_0..4
        const idx = (cv.productCustomAttribute.index || "INDEX0").replace("INDEX", "");
        return `custom_label_${idx} = ${val(cv.productCustomAttribute.value)}`;
    }
    if (cv.webpage) return "webpage condition";
    return null;
}

async function fetchPmaxListingGroups(token, customerId, mccId, dateClause, topN) {
    const structRows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, campaign.advertising_channel_type,
               asset_group.name, asset_group.id,
               asset_group_listing_group_filter.id,
               asset_group_listing_group_filter.type,
               asset_group_listing_group_filter.listing_source,
               asset_group_listing_group_filter.parent_listing_group_filter,
               asset_group_listing_group_filter.case_value.product_item_id.value,
               asset_group_listing_group_filter.case_value.product_brand.value,
               asset_group_listing_group_filter.case_value.product_type.value,
               asset_group_listing_group_filter.case_value.product_type.level,
               asset_group_listing_group_filter.case_value.product_category.category_id,
               asset_group_listing_group_filter.case_value.product_category.level,
               asset_group_listing_group_filter.case_value.product_condition.condition,
               asset_group_listing_group_filter.case_value.product_channel.channel,
               asset_group_listing_group_filter.case_value.product_custom_attribute.value,
               asset_group_listing_group_filter.case_value.product_custom_attribute.index
        FROM asset_group_listing_group_filter`);

    // Metrics are reported separately; if the view is unavailable we still
    // return the tree rather than failing the whole call.
    const metricsBy = new Map();
    let metricsError = null;
    try {
        const metricRows = await googleSearch(token, customerId, mccId, `
            SELECT asset_group_product_group_view.asset_group_listing_group_filter,
                   metrics.cost_micros, metrics.impressions, metrics.clicks,
                   metrics.conversions, metrics.conversions_value
            FROM asset_group_product_group_view
            WHERE segments.date ${dateClause}`);
        for (const r of metricRows) {
            const key = r.assetGroupProductGroupView?.assetGroupListingGroupFilter;
            if (!key) continue;
            if (!metricsBy.has(key)) metricsBy.set(key, emptyAgg());
            addAgg(metricsBy.get(key), r);
        }
    } catch (e) {
        metricsError = e.message;
    }

    // Group nodes by asset group, keeping only PMax (the resource is also used
    // by other channel types whose listing_source is WEBPAGE).
    const groups = new Map();
    for (const r of structRows) {
        if (r.campaign?.advertisingChannelType !== "PERFORMANCE_MAX") continue;
        const f   = r.assetGroupListingGroupFilter;
        const key = `${r.campaign.name}||${r.assetGroup.name}`;
        if (!groups.has(key)) {
            groups.set(key, { campaign: r.campaign.name, asset_group: r.assetGroup.name, nodes: [] });
        }
        groups.get(key).nodes.push({
            resource_name:  f.resourceName,
            id:             f.id,
            type:           f.type,
            listing_source: f.listingSource || null,
            parent:         f.parentListingGroupFilter || null,
            dimension:      listingCaseValueLabel(f.caseValue),
            agg:            metricsBy.get(f.resourceName) || null,
        });
    }

    const assetGroups = [];
    const rollup = emptyAgg();
    for (const g of groups.values()) {
        const byResource = new Map(g.nodes.map(n => [n.resource_name, n]));
        const depthOf = n => {
            let d = 0, cur = n;
            while (cur?.parent && byResource.has(cur.parent) && d < 20) { d++; cur = byResource.get(cur.parent); }
            return d;
        };
        const units = g.nodes.filter(n => n.type === "UNIT_INCLUDED" || n.type === "UNIT_EXCLUDED");
        // A single included unit hanging off the root with no dimension test means
        // the whole feed is one undifferentiated bucket — the thing worth spotting.
        const isCatchAll = units.length === 1 && units[0].type === "UNIT_INCLUDED" && !units[0].dimension;

        // Roll up leaf (unit) nodes only. Subdivisions report the aggregate of
        // their children, so summing every node would double-count.
        const groupAgg = emptyAgg();
        for (const n of units) if (n.agg) mergeAgg(groupAgg, n.agg);
        mergeAgg(rollup, groupAgg);

        const shaped = g.nodes
            .map(n => ({
                dimension:      n.dimension || (n.parent ? "(everything else)" : "(root — all products)"),
                type:           n.type,
                depth:          depthOf(n),
                // Keep the tree relationship in the response. Parent and
                // child metrics overlap in hierarchical listing groups.
                parent:         n.parent || null,
                listing_source: n.listing_source,
                ...(n.agg ? shapeAgg(n.agg) : {}),
                _spend:         n.agg ? n.agg.spend : 0,
            }))
            .sort((a, b) => b._spend - a._spend);
        const shown = shaped.slice(0, topN).map(({ _spend, ...rest }) => rest);

        assetGroups.push({
            campaign:        g.campaign,
            asset_group:     g.asset_group,
            _spend:          groupAgg.spend,
            ...(metricsError ? {} : { asset_group_totals: shapeAgg(groupAgg) }),
            total_nodes:     g.nodes.length,
            subdivisions:    g.nodes.filter(n => n.type === "SUBDIVISION").length,
            units_included:  g.nodes.filter(n => n.type === "UNIT_INCLUDED").length,
            units_excluded:  g.nodes.filter(n => n.type === "UNIT_EXCLUDED").length,
            max_depth:       g.nodes.reduce((m, n) => Math.max(m, depthOf(n)), 0),
            is_single_catch_all: isCatchAll,
            partitioning:    isCatchAll
                ? "Single catch-all node — all products are in one bucket, so bidding and reporting cannot separate them."
                : `Partitioned into ${units.length} unit node(s).`,
            nodes_returned:  shown.length,
            nodes_truncated: shaped.length > shown.length,
            nodes:           shown,
        });
    }

    assetGroups.sort((a, b) => b._spend - a._spend);
    for (const g of assetGroups) delete g._spend;

    const out = {
        total_asset_groups: assetGroups.length,
        catch_all_asset_groups: assetGroups.filter(g => g.is_single_catch_all).length,
        metrics_available: !metricsError,
        hierarchy_note: "Listing-group metrics are hierarchical and not additive across parent/child nodes; totals roll up leaf unit nodes only.",
        totals: shapeAgg(rollup),
        asset_groups: assetGroups,
    };
    if (metricsError) {
        out.metrics_note = `Listing group metrics unavailable in Google Ads API ${GOOGLE_API_VERSION} for this account — returning structure only. Reason: ${metricsError}`;
        delete out.totals;
    }
    if (!assetGroups.length) {
        out.note = "No Performance Max listing groups found. The account may not run PMax, or its asset groups have no product feed attached (listing groups only exist on retail asset groups).";
    }
    return out;
}

// ── PMax asset groups ─────────────────────────────────────────────────────────
async function fetchPmaxAssetGroups(token, customerId, mccId, dateClause) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, asset_group.name, asset_group.status,
               asset_group.primary_status,
               metrics.cost_micros, metrics.impressions, metrics.clicks,
               metrics.conversions, metrics.conversions_value
        FROM asset_group
        WHERE segments.date ${dateClause}
        ORDER BY metrics.cost_micros DESC`);
    return rows.map(r => {
        const spend   = parseInt(r.metrics?.costMicros || 0) / 1_000_000;
        const convs   = parseFloat(r.metrics?.conversions || 0);
        const convVal = parseFloat(r.metrics?.conversionsValue || 0);
        return {
            campaign:       r.campaign.name,
            asset_group:    r.assetGroup.name,
            status:         r.assetGroup.status,
            primary_status: r.assetGroup.primaryStatus || null,
            spend:          Math.round(spend * 100) / 100,
            impressions:    parseInt(r.metrics?.impressions || 0),
            clicks:         parseInt(r.metrics?.clicks || 0),
            conversions:    convs,
            conv_value:     Math.round(convVal * 100) / 100,
            cpa:            convs > 0 ? "$" + (Math.round((spend / convs) * 100) / 100) : null,
            roas:           spend > 0 && convVal > 0 ? Math.round((convVal / spend) * 100) / 100 : null,
        };
    });
}

// asset_group_asset has no performance_label field — Google removed aggregate
// asset performance labels for asset groups, and in v24 performance_label only
// survives on ad_group_ad_asset_view (Search/Display RSAs), which PMax asset
// groups do not report into. Verified against the v24 resource definitions.
//
// What the API does still expose per linked asset is its *serving* health:
// primary_status (+ reasons) and the policy approval status. That covers the
// question this flag was really for — which assets are held back — so we
// return those instead of a label that no longer exists.
async function fetchPmaxAssetPerformance(token, customerId, mccId, limit = 500) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT campaign.name, asset_group.name,
               asset_group_asset.field_type, asset_group_asset.status,
               asset_group_asset.primary_status,
               asset_group_asset.primary_status_reasons,
               asset_group_asset.policy_summary.approval_status,
               asset.type, asset.text_asset.text, asset.name
        FROM asset_group_asset
        WHERE asset_group_asset.status = 'ENABLED'
          AND campaign.status = 'ENABLED'
        LIMIT ${limit}`);
    return rows.map(r => ({
        campaign:        r.campaign.name,
        asset_group:     r.assetGroup.name,
        field_type:      r.assetGroupAsset.fieldType,
        primary_status:  r.assetGroupAsset.primaryStatus || null,
        status_reasons:  r.assetGroupAsset.primaryStatusReasons || [],
        approval_status: r.assetGroupAsset.policySummary?.approvalStatus || null,
        asset:           r.asset?.textAsset?.text || r.asset?.name || r.asset?.type || null,
    }));
}

// ── Performance breakdowns (geo / device / hour / day_of_week / date) ────────
const BREAKDOWN_SEGMENTS = {
    device:      "segments.device",
    hour:        "segments.hour",
    day_of_week: "segments.day_of_week",
    date:        "segments.date",
};

async function fetchPerformanceBreakdown(token, customerId, mccId, segment, dateClause, campaignSearch) {
    const isGeo    = segment === "geo" || segment === "geo_city";
    const segField = segment === "geo"      ? "segments.geo_target_state"
                   : segment === "geo_city" ? "segments.geo_target_city"
                   : BREAKDOWN_SEGMENTS[segment];
    // LOCATION_OF_PRESENCE = where the user physically was; mixing in
    // AREA_OF_INTEREST rows would double-count spend.
    const [rows, videoRows] = await Promise.all([googleSearch(token, customerId, mccId, `
        SELECT ${segField}, campaign.name,
               metrics.cost_micros, metrics.impressions, metrics.clicks,
               metrics.conversions, metrics.conversions_value
        FROM ${isGeo ? "geographic_view" : "campaign"}
        WHERE segments.date ${dateClause}
          AND metrics.impressions > 0
          ${isGeo ? "AND geographic_view.location_type = 'LOCATION_OF_PRESENCE'" : ""}`),
        // VIDEO-campaign metrics per date (date segment only); failure → no video fields
        segment === "date"
            ? fetchGoogleVideoRows(token, customerId, mccId, dateClause, "segments.date").catch(() => [])
            : []]);

    const videoByDate = {};
    for (const v of videoRows) {
        if (campaignSearch && !v.campaign.name.toLowerCase().includes(campaignSearch.toLowerCase())) continue;
        const d = v.segments?.date;
        addVideoAgg(videoByDate[d] = videoByDate[d] || emptyVideoAgg(), v.metrics || {});
    }

    const byKey = {};
    for (const r of rows) {
        if (campaignSearch && !r.campaign.name.toLowerCase().includes(campaignSearch.toLowerCase())) continue;
        let key;
        if (isGeo)                          key = r.segments?.geoTargetState || r.segments?.geoTargetCity || "unknown";
        else if (segment === "device")      key = r.segments?.device;
        else if (segment === "hour")        key = String(r.segments?.hour);
        else if (segment === "day_of_week") key = r.segments?.dayOfWeek;
        else                                key = r.segments?.date;
        if (!byKey[key]) byKey[key] = { spend: 0, impressions: 0, clicks: 0, conversions: 0, conv_value: 0 };
        const b = byKey[key];
        b.spend       += parseInt(r.metrics?.costMicros || 0) / 1_000_000;
        b.impressions += parseInt(r.metrics?.impressions || 0);
        b.clicks      += parseInt(r.metrics?.clicks || 0);
        b.conversions += parseFloat(r.metrics?.conversions || 0);
        b.conv_value  += parseFloat(r.metrics?.conversionsValue || 0);
    }

    // Resolve geoTargetConstants/NNN resource names to readable state names
    const names = {};
    if (isGeo) {
        const ids = Object.keys(byKey).filter(k => k.startsWith("geoTargetConstants/"));
        if (ids.length) {
            try {
                const geoRows = await googleSearch(token, customerId, mccId, `
                    SELECT geo_target_constant.resource_name, geo_target_constant.name
                    FROM geo_target_constant
                    WHERE geo_target_constant.resource_name IN (${ids.map(i => `'${i}'`).join(", ")})`);
                for (const g of geoRows) names[g.geoTargetConstant.resourceName] = g.geoTargetConstant.name;
            } catch (_) { /* fall back to raw resource names */ }
        }
    }

    const out = Object.entries(byKey).map(([key, b]) => ({
        [segment]:   isGeo ? (names[key] || key) : key,
        spend:       Math.round(b.spend * 100) / 100,
        impressions: b.impressions,
        clicks:      b.clicks,
        ctr:         b.impressions > 0 ? (b.clicks / b.impressions * 100).toFixed(2) + "%" : "0%",
        avg_cpc:     b.clicks > 0 ? "$" + (b.spend / b.clicks).toFixed(2) : null,
        conversions: Math.round(b.conversions * 10) / 10,
        conv_value:  Math.round(b.conv_value * 100) / 100,
        cpa:         b.conversions > 0 ? "$" + (Math.round((b.spend / b.conversions) * 100) / 100) : null,
        // Video fields only on dates with VIDEO-campaign delivery; cpv uses video spend only
        ...(videoByDate[key] ? { video_spend: Math.round(videoByDate[key].spend * 100) / 100, ...shapeVideoAgg(videoByDate[key]) } : {}),
    }));

    // Sensible ordering: hours/dates/weekdays in natural order, otherwise by spend
    if (segment === "hour")             out.sort((a, b) => parseInt(a.hour) - parseInt(b.hour));
    else if (segment === "date")        out.sort((a, b) => a.date.localeCompare(b.date));
    else if (segment === "day_of_week") {
        const order = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
        out.sort((a, b) => order.indexOf(a.day_of_week) - order.indexOf(b.day_of_week));
    }
    else out.sort((a, b) => b.spend - a.spend);
    return out;
}

// ── Ad-group negatives + shared negative keyword lists ───────────────────────
async function mutateAdGroupNegatives(token, customerId, mccId, adGroupResourceName, keywords, matchType) {
    return googleMutateOps(token, customerId, mccId, keywords.map(kw => ({
        adGroupCriterionOperation: {
            create: {
                adGroup:  adGroupResourceName,
                negative: true,
                keyword:  { text: kw.replace(/^["']|["']$/g, ""), matchType },
            },
        },
    })));
}

async function listSharedNegativeLists(token, customerId, mccId) {
    const [sets, links] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT shared_set.resource_name, shared_set.id, shared_set.name,
                   shared_set.member_count, shared_set.status
            FROM shared_set
            WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign_shared_set.shared_set
            FROM campaign_shared_set
            WHERE campaign_shared_set.status != 'REMOVED'`).catch(() => []),
    ]);
    const attached = {};
    for (const l of links) {
        const key = l.campaignSharedSet.sharedSet;
        (attached[key] = attached[key] || []).push(l.campaign.name);
    }
    return sets.map(r => ({
        resource_name:      r.sharedSet.resourceName,
        id:                 r.sharedSet.id,
        name:               r.sharedSet.name,
        keyword_count:      parseInt(r.sharedSet.memberCount || 0),
        status:             r.sharedSet.status,
        attached_campaigns: attached[r.sharedSet.resourceName] || [],
    }));
}

async function viewSharedNegativeList(token, customerId, mccId, sharedSetResource) {
    const rows = await googleSearch(token, customerId, mccId, `
        SELECT shared_criterion.keyword.text, shared_criterion.keyword.match_type
        FROM shared_criterion
        WHERE shared_criterion.shared_set = '${sharedSetResource}'
          AND shared_criterion.type = 'KEYWORD'`);
    return rows.map(r => ({ text: r.sharedCriterion.keyword.text, match_type: r.sharedCriterion.keyword.matchType }));
}

// Campaign- and ad-group-level negatives (not in shared lists), grouped by campaign.
async function listCampaignNegatives(token, customerId, mccId, campaignFilters = []) {
    const [campRows, agRows] = await Promise.all([
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.status,
                   campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
            FROM campaign_criterion
            WHERE campaign_criterion.negative = TRUE
              AND campaign_criterion.type = 'KEYWORD'
              AND campaign.status != 'REMOVED'`),
        googleSearch(token, customerId, mccId, `
            SELECT campaign.name, campaign.status, ad_group.name,
                   ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type
            FROM ad_group_criterion
            WHERE ad_group_criterion.negative = TRUE
              AND ad_group_criterion.type = 'KEYWORD'
              AND ad_group_criterion.status != 'REMOVED'
              AND campaign.status != 'REMOVED'`),
    ]);
    const wanted = campaignFilters.map(c => c.toLowerCase());
    const keep = name => !wanted.length || wanted.some(w => name.toLowerCase().includes(w));
    const byCampaign = {};
    const entry = r => (byCampaign[r.campaign.name] = byCampaign[r.campaign.name] ||
        { campaign: r.campaign.name, status: r.campaign.status, campaign_negatives: [], ad_group_negatives: [] });
    for (const r of campRows) {
        if (!keep(r.campaign.name)) continue;
        entry(r).campaign_negatives.push({ text: r.campaignCriterion.keyword.text, match_type: r.campaignCriterion.keyword.matchType });
    }
    for (const r of agRows) {
        if (!keep(r.campaign.name)) continue;
        entry(r).ad_group_negatives.push({ ad_group: r.adGroup.name, text: r.adGroupCriterion.keyword.text, match_type: r.adGroupCriterion.keyword.matchType });
    }
    return Object.values(byCampaign).sort((a, b) =>
        (a.status === "ENABLED" ? 0 : 1) - (b.status === "ENABLED" ? 0 : 1) || a.campaign.localeCompare(b.campaign));
}

// ── MCP Server ────────────────────────────────────────────────────────────────
// Geo target item accepted by create_* geo_targets and update_geo_targeting add
const GEO_TARGET_SPEC_SCHEMA = {
    anyOf: [
        { type: "integer", description: "Geo target constant ID, e.g. 1021048 (Charlotte)" },
        { type: "string", description: "Geo target constant ID / resource name, or a location name like 'Mesa, AZ'" },
        {
            type: "object",
            description: "Location {geo_target_constant, negative} or radius {lat, lng, radius, units} / {address, radius, units}",
            properties: {
                geo_target_constant: { type: ["string", "integer"], description: "Geo constant ID, resource name, or location name" },
                negative:  { type: "boolean", description: "Exclude this location (LOCATION only)" },
                lat:       { type: "number" },
                lng:       { type: "number" },
                address:   { type: ["string", "object"], description: "\"street, city, ST zip\" or {street_address, city_name, province_code, postal_code, country_code}" },
                radius:    { type: "number", description: "Radius size (makes this a PROXIMITY target)" },
                units:     { type: "string", enum: ["MILES", "KILOMETERS"], description: "Default MILES" },
            },
        },
    ],
};
const GEO_TARGETS_DESC = "Geo targets. Location IDs (2840=US, 2826=UK, 2124=Canada, 1021048=Charlotte NC), location names ('Mesa, AZ'), " +
    "{geo_target_constant, negative:true} to exclude, or radius targets {lat, lng, radius, units} / {address, radius, units}. " +
    "Required unless copy_geo_from_campaign is set.";
const COPY_GEO_FROM_CAMPAIGN_PROP = {
    type: "string",
    description: "Copy all location + radius criteria (incl. exclusions) from this existing campaign in the same account. Combined with geo_targets if both given.",
};

// makeServer() builds a fresh Server instance with both handlers registered.
// stdio mode and SSE mode share one module-level instance; the stateless
// Streamable HTTP transport (see main()) gets a fresh instance per request.
let toolCatalog;
function makeServer() {
    const srv = new Server(
        { name: "kaycomm-pacing", version: "2.0.0" },
        { capabilities: { tools: {} } }
    );

    const listedTools = {
    tools: [
        require("./src/change-review").tool,
        {
            name: "get_google_pacing",
            description: "Pull Google Ads MTD spend and pacing for all client accounts, including Boulevard Carroll NC/non-NC breakdown. " +
                "See forecast for historical, configured, 3d and 7d scenarios including estimated remaining delivery today. Daily targets include an 8% cushion. needed_per_day is unbuffered. " +
                "Accounts with cpv_goal set (manage_accounts) also get a video block: VIDEO-campaign views, view_rate, cpv (spend / views) vs cpv_goal over the flight/MTD window, with cpv_vs_goal % and AT_OR_BELOW_GOAL/ABOVE_GOAL status.",
            inputSchema: { type: "object", properties: {}, required: [] },
        },
        {
            name: "get_meta_pacing",
            description: "Pull Meta Ads MTD spend and pacing for all client accounts. " +
                "Daily targets include an 8% cushion. REVIEW_LIFETIME means no daily change.",
            inputSchema: { type: "object", properties: {}, required: [] },
        },
        {
            name: "get_full_pacing",
            description: "Pull Google Ads AND Meta (and StackAdapt and LinkedIn) MTD spend and pacing for all accounts in one report. " +
                "Check forecast.risk and each allocation separately. Forward estimates include remaining delivery today. Google and Meta rows include a daily_budget block: use recommended_daily_budget for the buffered editable target. Never apply needed_per_day. REVIEW_LIFETIME means no daily change.",
            inputSchema: { type: "object", properties: {}, required: [] },
        },
        {
            name: "get_account_detail",
            description: "Get monthly or flight spend for a specific client. Google and Meta include forward projections and intraday risk where capped.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name to look up (partial match ok)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_search_terms",
            description: "Analyze Google Ads search term performance for an account — wasted spend, converting terms, campaign breakdown. Use to find negative keyword opportunities. " +
                "Use totals for all reported rows. wasted and converting are samples. Page all_terms with next_offset or use summary_only for aggregates.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date:   { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:     { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    limit:        { type: "integer", minimum: 1, maximum: 500, description: "Page size for all_terms by spend (default 100). Totals include all reported rows." },
                    offset:       { type: "integer", minimum: 0, description: "Use next_offset from the previous page with the same filters." },
                    summary_only: { type: "boolean", description: "Omit all_terms entirely — return only wasted, converting, and campaign totals (default: false)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_pmax_search_terms",
            description: "Pull Performance Max search terms via campaign_search_term_view, plus DSA/catch-all terms running alongside PMax. PMax section shows queries triggering PMax campaigns with impressions, clicks, spend, conversions. DSA section shows dynamic and branded catch-all queries. Useful for understanding PMax query coverage and finding keyword migration opportunities. Term lists are capped by top_n and sorted by spend; totals and wasted-spend rollups always cover every term.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    top_n:      { type: "integer", description: "Max terms per list (top/wasted/converting), sorted by spend descending (default 50, max 500). Totals always cover every term." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_analytics_report",
            description: "Pull Google Analytics 4 website traffic and conversion data for a client. " +
                "Break down by channel (Organic, Paid Search, Direct, Social etc.), source/medium, landing page, device, date trend, or GA campaign. " +
                "Returns sessions, users, bounce rate, engagement rate, avg session duration, conversions, revenue.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok). Only clients with GA4 configured will work." },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    breakdown: {
                        type: "string",
                        description: "channel (default) | source_medium | landing_page | device | date | campaign",
                        enum: ["channel", "source_medium", "landing_page", "device", "date", "campaign"],
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_campaign_performance",
            description: "Pull full campaign-level performance metrics — spend, clicks, impressions, CTR, CPC, conversions, CPA, ROAS — for Google Ads, Meta, and/or StackAdapt accounts. Supports YTD and custom date ranges. " +
                "Google VIDEO (YouTube) campaigns also return views, view_rate (%), avg_cpv ($, Google's TrueView avg CPV), cpv ($ = spend / views) and quartile_p25/p50/p75/p100 completion rates (%); other campaign types omit these fields.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    platform: {
                        type: "string",
                        description: "google (default), meta, stackadapt, or both (both = google + meta + stackadapt where tracked)",
                        enum: ["google", "meta", "stackadapt", "both"],
                    },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    segment_by: {
                        type: "string",
                        description: "Optional segmentation (Google only). 'ad_group' returns one row per ad group (campaign, ad_group, spend, impressions, clicks, CTR, CPC, conversions, CPA); VIDEO ad groups also get views, view_rate, avg_cpv, cpv, quartile rates and est_completed_views (impressions that played to 100%). 'conversion_action' breaks out conversions and conv_value by individual conversion action per campaign — primary (bidding) actions only. 'all_conversion_action' uses all_conversions instead, so secondary actions (retailer click-outs, GA4 events, etc.) are included, each flagged primary true/false.",
                        enum: ["ad_group", "conversion_action", "all_conversion_action"],
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_recommendations",
            description: "Pull Google Ads automated optimization recommendations for an account — budget suggestions, keyword ideas, bidding strategy changes, ad improvements.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_keyword_performance",
            description: "Pull keyword-level metrics including Quality Score, impression share, CPC, CTR, and conversions for a Google Ads account. Supports YTD and custom date ranges.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    filter: {
                        type: "string",
                        description: "Optional filter: low_quality_score (QS ≤ 4), low_impression_share (IS < 50%), converting (has conversions), non_converting (0 conversions, >$5 spend)",
                        enum: ["low_quality_score", "low_impression_share", "converting", "non_converting"],
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "compare_periods",
            description: "Compare performance metrics across two time periods for an account — use mtd_vs_prior_mtd for equal complete days. this_month_vs_last_month includes the full prior month. Also supports last 7 vs prior 7, last 30 vs prior 30, or year-over-year (YTD this year vs same days last year). Shows % change for spend, clicks, CPC, conversions, CPA, ROAS.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    comparison: {
                        type: "string",
                        description: "mtd_vs_prior_mtd | this_month_vs_last_month | last_7_days_vs_prior_7_days | last_30_days_vs_prior_30_days | year_over_year",
                        enum: ["mtd_vs_prior_mtd", "this_month_vs_last_month", "last_7_days_vs_prior_7_days", "last_30_days_vs_prior_30_days", "year_over_year"],
                    },
                    platform: {
                        type: "string",
                        description: "google (default), meta, or both",
                        enum: ["google", "meta", "both"],
                    },
                },
                required: ["account_name", "comparison"],
            },
        },
        {
            name: "get_monthly_trend",
            description: "Month-by-month performance breakdown for the current year (or custom range). Returns spend, clicks, impressions, conversions, CPA, and ROAS per month. Great for spotting trends and seasonality.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    platform: {
                        type: "string",
                        description: "google (default), meta, or both",
                        enum: ["google", "meta", "both"],
                    },
                    year: { type: "number", description: "Year to analyze (default: current year)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "manage_meta",
            description: "View and manage Meta Ads campaigns, ad sets, and ads — list, pause, resume, archive, update budgets, or duplicate. " +
                "Dry run by default. Set confirm=true to apply changes. " +
                "Actions: list_campaigns, list_adsets, get_adset, list_ads, list_creatives, get_creative_details, pause, resume, archive, set_daily_budget, duplicate. " +
                "duplicate copies a campaign (with its ad sets and ads) or an ad set by target name; with level=ad it copies one ad (same creative) by ad_id into destination_adset_id (default: its own ad set). " +
                "list_adsets filters in Graph by campaign, target (ad set name), status_filter and limit, and returns targeting_raw (full spec) plus custom/excluded audiences as {id, name}. " +
                "get_adset returns one ad set's full targeting, optimization/billing/bid settings, promoted_object, budgets, schedule and campaign. " +
                "Both return daily_min_spend / daily_spend_cap (CBO ad set spend limits, dollars) and spend {period, amount, impressions} for spend_period (default this_month).",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    action: {
                        type: "string",
                        description: "list_campaigns | list_adsets | get_adset | list_ads | list_creatives | get_creative_details | pause | resume | archive | set_daily_budget | duplicate",
                        enum: ["list_campaigns", "list_adsets", "get_adset", "list_ads", "list_creatives", "get_creative_details", "pause", "resume", "archive", "set_daily_budget", "duplicate"],
                    },
                    target: { type: "string", description: "Campaign, ad set, or ad name to target (partial match ok). Required for pause/resume/archive/set_daily_budget/duplicate. For list_adsets: ad set name contains." },
                    campaign: { type: "string", description: "list_adsets only: campaign ID, or campaign name (partial match; every matching campaign is included)." },
                    status_filter: {
                        type: "array", items: { type: "string", enum: ["ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED", "ALL"] },
                        description: "list_adsets only: which ad sets to return (default ['ACTIVE','PAUSED']; COMPLETED = past end date; ALL = everything but deleted).",
                    },
                    limit: { type: "number", description: "list_adsets only: max ad sets to return (default 50, max 500)." },
                    adset_id: { type: "string", description: "get_adset: the ad set ID." },
                    ad_id: { type: "string", pattern: "^[0-9]+$", description: "duplicate (level=ad) only: exact ID of the ad to copy. Run list_ads to find it." },
                    destination_adset_id: { type: "string", pattern: "^[0-9]+$", description: "duplicate (level=ad) only: ad set ID to copy the ad into (any ad set in the same account). Omit to copy within the source ad's own ad set." },
                    spend_period: {
                        type: "string", enum: ["today", "yesterday", "this_month", "last_month", "last_7d", "last_30d", "lifetime", "none"],
                        description: "list_adsets / get_adset: period for each ad set's spend (default this_month, account timezone). none skips the insights read.",
                    },
                    level: {
                        type: "string",
                        description: "Whether target is a campaign, adset, or ad (default: campaign for duplicate, adset for others). duplicate with level=ad uses ad_id instead of target.",
                        enum: ["campaign", "adset", "ad"],
                    },
                    new_name: { type: "string", description: "Name for the duplicated campaign, ad set, or ad. Optional for duplicate — defaults to 'Copy of [original name]'." },
                    status:   { type: "string", enum: ["PAUSED", "ACTIVE", "INHERITED_FROM_SOURCE"], description: "Status for the duplicate (default: PAUSED)." },
                    start_time:      { type: "string", description: "duplicate (campaign level) only: ISO 8601 start time for the copy (e.g. '2026-09-01T00:00:00-0600'). Omit to inherit from source." },
                    stop_time:       { type: "string", description: "duplicate (campaign level) only: ISO 8601 end time for the copy. Omit to inherit from source." },
                    daily_budget:    { type: "number", description: "duplicate (campaign level) only: daily budget in dollars for the copy. Omit to inherit from source." },
                    lifetime_budget: { type: "number", description: "duplicate (campaign level) only: lifetime budget in dollars for the copy. Omit to inherit from source." },
                    budget: { type: "number", description: "New daily budget in dollars. Required for set_daily_budget." },
                    creative_ids: { type: "array", items: { type: "string" }, description: "Array of creative IDs to fetch details for. Required for get_creative_details." },
                    confirm: { type: "boolean", description: "Set true to apply changes. Omit for dry-run preview." },
                },
                required: ["account_name", "action"],
            },
        },
        {
            name: "list_campaigns",
            description: "List all campaigns and their status, daily budget, and month-to-date spend for a client. Works on Google and/or Meta. Use before pause/enable/update_budget to find exact campaign names. Google spend (mtd_spend_incl_today) runs the 1st through today and includes today's partial day — get_full_pacing stops at yesterday, so the two will not match. Use get_full_pacing for pacing decisions.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    platform: { type: "string", enum: ["google", "meta", "both"], description: "google (default), meta, or both" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "keyword_research",
            description: "Research keywords for a new campaign using Google Keyword Planner. " +
                "Accepts seed keywords and/or a competitor/client URL. " +
                "Returns ideas grouped by theme with volume, competition, and CPC range. " +
                "Filter by minimum volume or competition level. Use this first when planning a new campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:    { type: "string", description: "Client account to run the research under (partial match ok)" },
                    seed_keywords:   { type: "array", items: { type: "string" }, description: "Seed keywords (1-10). Can be omitted if url is provided." },
                    url:             { type: "string", description: "Optional competitor or client website URL to pull keyword ideas from (e.g. 'https://competitor.com')" },
                    min_volume:      { type: "number", description: "Filter out keywords with fewer avg monthly searches than this (e.g. 100)" },
                    competition:     { type: "string", enum: ["LOW", "MEDIUM", "HIGH"], description: "Filter to only show this competition level. Omit for all." },
                    max_cpc:         { type: "number", description: "Filter out keywords with high-end CPC estimate above this dollar amount." },
                    geo_target:      { type: "string", description: "Optional geo target for local/regional data. Pass a US city+state (e.g. 'Mesa, AZ') or a raw resource name (e.g. 'geoTargetConstants/1014044'). Omit for national-level data." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "keyword_metrics",
            description: "Get exact historical search volume, competition score, and CPC estimates for a specific list of keywords. " +
                "Optionally includes month-by-month trend for the past 12 months. " +
                "Use after keyword_research to validate specific keywords before building a campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client account to run the query under (partial match ok)" },
                    keywords:      { type: "array", items: { type: "string" }, description: "Exact keywords to get metrics for (up to 20)" },
                    show_trend:    { type: "boolean", description: "Include month-by-month search volume for the past 12 months (default false)" },
                    geo_target:    { type: "string", description: "Optional geo target for local/regional data. Pass a US city+state (e.g. 'Mesa, AZ') or a raw resource name (e.g. 'geoTargetConstants/1014044'). Omit for national-level data." },
                },
                required: ["account_name", "keywords"],
            },
        },
        {
            name: "build_campaign_plan",
            description: "Full campaign planning tool. Takes a list of keywords, fetches their metrics, clusters them into ad groups, " +
                "assigns match types, estimates monthly clicks and spend, and flags negative keyword opportunities. " +
                "Returns a ready-to-implement campaign structure. Use after keyword_research to go from idea to plan.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client account (partial match ok)" },
                    campaign_name: { type: "string", description: "Name for the planned campaign" },
                    keywords:      { type: "array", items: { type: "string" }, description: "Keywords to plan around (up to 50)" },
                    daily_budget:  { type: "number", description: "Planned daily budget in dollars — used to show spend coverage estimates" },
                },
                required: ["account_name", "campaign_name", "keywords"],
            },
        },
        {
            name: "pause_campaign",
            description: "Pause a Google Ads or Meta campaign. Dry run by default — set confirm=true to apply. Use list_campaigns first to confirm the exact campaign name.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    platform:      { type: "string", enum: ["google", "meta"], description: "google (default) or meta" },
                    confirm:       { type: "boolean", description: "Set true to actually pause. Omit for dry run." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "enable_campaign",
            description: "Re-enable a paused Google Ads or Meta campaign. Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    platform:      { type: "string", enum: ["google", "meta"], description: "google (default) or meta" },
                    confirm:       { type: "boolean", description: "Set true to actually enable. Omit for dry run." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "pause_ad_group",
            description: "Pause a Google Ads ad group. Dry run by default — set confirm=true to apply. Ad group names can repeat across campaigns, so pass campaign_name to disambiguate. Use list_ad_groups first to confirm the exact name.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    ad_group_name: { type: "string", description: "Ad group name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign to scope the match to (partial match ok). Recommended when ad group names repeat across campaigns." },
                    confirm:       { type: "boolean", description: "Set true to actually pause. Omit for dry run." },
                },
                required: ["account_name", "ad_group_name"],
            },
        },
        {
            name: "enable_ad_group",
            description: "Re-enable a paused Google Ads ad group. Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    ad_group_name: { type: "string", description: "Ad group name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign to scope the match to (partial match ok)." },
                    confirm:       { type: "boolean", description: "Set true to actually enable. Omit for dry run." },
                },
                required: ["account_name", "ad_group_name"],
            },
        },
        {
            name: "pause_keyword",
            description: "Pause a Google Ads keyword. Dry run by default — set confirm=true to apply. Matches on keyword text (exact text preferred, substring fallback); the same text often exists in multiple ad groups or match types, so pass campaign_name / ad_group_name / match_type to narrow, or all_matches=true to pause every match at once.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    keyword_text:  { type: "string", description: "Keyword text to pause (e.g. 'childhood speech')" },
                    campaign_name: { type: "string", description: "Campaign to scope the match to (partial match ok)" },
                    ad_group_name: { type: "string", description: "Ad group to scope the match to (partial match ok)" },
                    match_type:    { type: "string", enum: ["EXACT", "PHRASE", "BROAD"], description: "Only match this match type" },
                    all_matches:   { type: "boolean", description: "Set true to pause every matching keyword when more than one matches (e.g. same text across match types)" },
                    confirm:       { type: "boolean", description: "Set true to actually pause. Omit for dry run." },
                },
                required: ["account_name", "keyword_text"],
            },
        },
        {
            name: "enable_keyword",
            description: "Re-enable a paused Google Ads keyword. Dry run by default — set confirm=true to apply. Same matching rules as pause_keyword.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    keyword_text:  { type: "string", description: "Keyword text to enable" },
                    campaign_name: { type: "string", description: "Campaign to scope the match to (partial match ok)" },
                    ad_group_name: { type: "string", description: "Ad group to scope the match to (partial match ok)" },
                    match_type:    { type: "string", enum: ["EXACT", "PHRASE", "BROAD"], description: "Only match this match type" },
                    all_matches:   { type: "boolean", description: "Set true to enable every matching keyword when more than one matches" },
                    confirm:       { type: "boolean", description: "Set true to actually enable. Omit for dry run." },
                },
                required: ["account_name", "keyword_text"],
            },
        },
        {
            name: "pause_ad",
            description: "Pause individual Google Ads ads (e.g. seasonal RSAs) without touching the ad group. Dry run by default — set confirm=true to apply. Select ads by ad_resource_names (customers/X/ads/Y from get_ad_copy, or customers/X/adGroupAds/AG~AD) or by headline_contains (case-insensitive substring of any RSA headline), optionally narrowed by campaign_name / ad_group_name. When more than one ad matches, set all_matches=true.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:      { type: "string", description: "Client name (partial match ok)" },
                    ad_resource_names: { type: "array", items: { type: "string" }, description: "Exact ads to target: customers/X/ads/Y or customers/X/adGroupAds/AG~AD" },
                    headline_contains: { type: "string", description: "Match ads with an RSA headline containing this text (case-insensitive)" },
                    campaign_name:     { type: "string", description: "Campaign to scope the match to (partial match ok)" },
                    ad_group_name:     { type: "string", description: "Ad group to scope the match to (partial match ok)" },
                    all_matches:       { type: "boolean", description: "Set true to act on every matching ad when more than one matches" },
                    confirm:           { type: "boolean", description: "Set true to actually pause. Omit for dry run." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "enable_ad",
            description: "Re-enable paused Google Ads ads. Dry run by default — set confirm=true to apply. Same selection rules as pause_ad.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:      { type: "string", description: "Client name (partial match ok)" },
                    ad_resource_names: { type: "array", items: { type: "string" }, description: "Exact ads to target: customers/X/ads/Y or customers/X/adGroupAds/AG~AD" },
                    headline_contains: { type: "string", description: "Match ads with an RSA headline containing this text (case-insensitive)" },
                    campaign_name:     { type: "string", description: "Campaign to scope the match to (partial match ok)" },
                    ad_group_name:     { type: "string", description: "Ad group to scope the match to (partial match ok)" },
                    all_matches:       { type: "boolean", description: "Set true to act on every matching ad when more than one matches" },
                    confirm:           { type: "boolean", description: "Set true to actually enable. Omit for dry run." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "find_keywords",
            description: "Search the full keyword inventory for a Google Ads account — including keywords in paused/removed campaigns and keywords that never served. Unlike get_keyword_performance (which only returns keywords with metrics), this queries ad_group_criterion directly and returns every keyword that exists or existed.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:    { type: "string", description: "Client name (partial match ok)" },
                    keyword_text:    { type: "string", description: "Substring to search for (case insensitive). Omit to return all keywords." },
                    campaign_name:   { type: "string", description: "Filter to campaigns matching this substring (partial match ok)" },
                    ad_group_name:   { type: "string", description: "Filter to ad groups matching this substring (partial match ok)" },
                    include_removed: { type: "boolean", description: "Include removed keywords, ad groups, and campaigns (default true)" },
                    match_type:      { type: "string", enum: ["EXACT", "PHRASE", "BROAD"], description: "Only return this match type" },
                    status:          { type: "string", enum: ["ENABLED", "PAUSED", "REMOVED"], description: "Only return keywords with this criterion status" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "update_budget",
            description: "Update the daily budget for a Google Ads campaign or Meta campaign/ad set. Dry run by default — set confirm=true to apply. Google budgets are daily amounts; Meta budgets are also daily in dollars.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    daily_budget:  { type: "number", description: "New daily budget in dollars" },
                    platform:      { type: "string", enum: ["google", "meta"], description: "google (default) or meta" },
                    confirm:       { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "daily_budget"],
            },
        },
        {
            name: "get_conversion_goals",
            description: "Show which conversion actions each Google Ads campaign actually optimizes toward and counts in 'Conversions'. " +
                "Resolves account-default goals vs campaign-specific goals vs custom conversion goals into a per-campaign list of actions. Read-only.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Filter to campaigns whose name contains this (case-insensitive). Omit for all non-removed campaigns." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "set_conversion_goals",
            description: "Copy the conversion goal setup (account-default / campaign-specific category goals / custom conversion goal) from one Google Ads campaign to another, " +
                "so a new campaign optimizes toward and counts the same actions as an existing one. Campaign names match exactly. " +
                "Dry run by default (validated with Google) — set confirm=true to apply. Use get_conversion_goals to check before and after.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:       { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:      { type: "string", description: "Exact name of the campaign to change" },
                    copy_from_campaign: { type: "string", description: "Exact name of the campaign whose goal setup to copy" },
                    confirm:            { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "copy_from_campaign"],
            },
        },
        {
            name: "update_custom_conversion_goal",
            description: "Add or remove conversion actions in a Google Ads custom conversion goal (affects every campaign using that goal). " +
                "Goal and action names match exactly. Dry run by default (validated with Google) — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:   { type: "string", description: "Client name (partial match ok)" },
                    goal_name:      { type: "string", description: "Exact custom conversion goal name (see get_conversion_goals)" },
                    add_actions:    { type: "array", items: { type: "string" }, description: "Exact conversion action names to add" },
                    remove_actions: { type: "array", items: { type: "string" }, description: "Exact conversion action names to remove" },
                    confirm:        { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "goal_name"],
            },
        },
        {
            name: "get_conversion_health",
            description: "Check Google Ads conversion tracking health — lists every enabled conversion action with 30-day and 7-day volume and flags actions that have GONE_SILENT (fired in 30d but not 7d — possible broken tag) or are INACTIVE_30D. Run across all accounts or one.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok). Omit to check all accounts." },
                },
                required: [],
            },
        },
        {
            name: "get_ad_disapprovals",
            description: "Find disapproved or limited ads across Google Ads accounts — pulls policy approval status and policy topics for every ad in enabled campaigns. Run across all accounts or one.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok). Omit to check all accounts." },
                },
                required: [],
            },
        },
        {
            name: "get_call_tracking",
            description: "Diagnose call tracking setup for a Google Ads account — checks whether call assets are attached to campaigns (campaign-level and account-level), " +
                "lists all call-related conversion actions (AD_CALL, WEBSITE_CALL) with minimum call duration and 30d/7d volume, " +
                "flags duplicates (multiple primary actions of the same type), and identifies campaigns with no call asset coverage. " +
                "Use when call conversions are zero or suspiciously low.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok). Omit to check all accounts." },
                },
                required: [],
            },
        },
        {
            name: "check_anomalies",
            description: "Scan all accounts for spend anomalies — yesterday's spend vs trailing 7-day average (spikes ≥ +75%, drops ≤ -60%) on Google, Meta, and StackAdapt, plus enabled Google campaigns that served zero impressions yesterday.",
            inputSchema: {
                type: "object",
                properties: {
                    platform: { type: "string", enum: ["google", "meta", "stackadapt", "both"], description: "Platform to scan (default: both)" },
                },
                required: [],
            },
        },
        {
            name: "health_check",
            description: "Verify API credentials are working — Google Ads token refresh, Meta token validity and expiration date (Meta tokens expire ~every 60 days). Run this if tools start failing, or weekly as a precaution.",
            inputSchema: { type: "object", properties: {}, required: [] },
        },
        {
            name: "manage_accounts",
            description: "List, add, update, or remove tracked client accounts (Google Ads, Meta, StackAdapt, LinkedIn) without code changes. " +
                "Also manages per-account health-check thresholds via the health field (run_health_check monitors every account by default; set health=false to exclude one). " +
                "Writes to accounts.json. Dry run by default — set confirm=true to save. " +
                "On the cloud server, note, routine-rule and page_id changes are committed to git automatically — no follow-up needed; " +
                "other changes (budgets, flights, inactive, add/remove) are refused there and must be made from the local server. " +
                "The result's note says whether anything is left to do.",
            inputSchema: {
                type: "object",
                properties: {
                    action:   { type: "string", enum: ["list", "context", "add", "update", "remove", "add_rule", "remove_rule"], description: "What to do (default: list). context = compact snapshot (budgets, inactive flags, notes, routine_rules) that scheduled routines read first. add_rule/remove_rule manage standing instructions for all routines." },
                    platform: { type: "string", enum: ["google", "meta", "stackadapt", "linkedin"], description: "Which platform the account belongs to. Required for add/update/remove." },
                    id:       { type: "string", description: "Account ID — Google customer ID (10 digits), Meta act_XXX, or StackAdapt advertiser ID. Required for add/update/remove." },
                    name:     { type: "string", description: "Client display name (required for add)" },
                    budget:   { type: "number", description: "Monthly budget in dollars (required for add; flights use total flight budget)" },
                    mcc:      { type: "string", description: "Google only: managing MCC login-customer-id (defaults to the account ID itself)" },
                    ga4:      { type: "string", description: "Google only: GA4 property ID" },
                    page_id:  { type: "string", pattern: "^[0-9]+$", description: "Meta only: Facebook Page ID ads run as (used by create_meta_campaign and manage_meta_leads). Can be set from the cloud server." },
                    nc_budget: { type: "number", description: "Google only: NC sub-budget (Boulevard Carroll pattern)" },
                    cpv_goal:  { type: "number", description: "Google only: CPV goal in $ per view (e.g. 0.025) for YouTube/VIDEO accounts — get_google_pacing shows actual CPV vs this goal" },
                    campaign_prefix: { type: "string", description: "Google or Meta: pace only campaigns whose name starts with this text (e.g. 'V9 - '), for shared client accounts where in-house campaigns also spend. Applies to spend, current daily budgets and health-check pacing drift. Pass \"\" to clear." },
                    flight_start: { type: "string", description: "YYYY-MM-DD — set with flight_end for flight-based pacing instead of monthly" },
                    flight_end:   { type: "string", description: "YYYY-MM-DD — last day of the flight" },
                    budget_schedule: {
                        type: "array",
                        description: "Future budget changes: [{from: 'YYYY-MM-DD', budget: 2000}]",
                        items: { type: "object", properties: { from: { type: "string" }, budget: { type: "number" }, nc_budget: { type: "number" } }, required: ["from"] },
                    },
                    pacing_steps: {
                        type: "array", description: "Google/Meta only. Contiguous phase totals for a complete month or flight, in date order. [] clears.",
                        items: { type: "object", required: ["from", "through", "budget"], properties: {
                            from: { type: "string" }, through: { type: "string" }, budget: { type: "number", exclusiveMinimum: 0 },
                        } },
                    },
                    campaign_budgets: {
                        type: "array",
                        description: "Google only: client-requested budgets for specific campaigns inside the account, paced separately in get_full_pacing/get_google_pacing. " +
                            "Replaces the whole list. Campaign names match exactly. start (YYYY-MM-DD) prorates the first month. Pass [] to clear.",
                        items: {
                            type: "object",
                            properties: {
                                label:     { type: "string", description: "e.g. 'Downtown Events & Catering'" },
                                campaigns: { type: "array", items: { type: "string" }, description: "Exact campaign names in this line" },
                                budget:    { type: "number", description: "Monthly budget in dollars" },
                                protected_until: { type: "string", description: "Suppress daily change recommendations through this inclusive YYYY-MM-DD date." },
                                start:     { type: "string", description: "YYYY-MM-DD the line began (prorates that month)" },
                            },
                            required: ["label", "campaigns", "budget"],
                        },
                    },
                    health: {
                        description: "Health-check threshold overrides for run_health_check, e.g. {cpa_target: 75, conversion_dry_spell_hours: 48, impression_share_floor: 50, frequency_cap: 3.0, pacing_tolerance_pct: 10, overspend_threshold: 100, forecast_watch_pct: 95, forecast_under_pct: 90, overdelivery_pct: 5, minimum_daily_change: 2}. " +
                            "Pass false to exclude the account from health checks entirely. Omit to monitor with health_defaults.",
                    },
                    inactive: { description: "Mark the account inactive with a reason string (API calls skipped, shown as skipped in pacing). Pass false to clear it." },
                    add_note: { type: "string", description: "Append a known-context note all routines will see (e.g. 'Meta disabled; $2.5K redirected to Google until restored')." },
                    note_expires: { type: "string", description: "YYYY-MM-DD the add_note should be re-reviewed (default: 30 days out)." },
                    clear_notes: { type: "boolean", description: "Remove all notes on this account (applied before add_note)." },
                    remove_note: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, description: "Remove specific notes: each entry is a note's full text exactly as list/context shows it. A partial text errors and lists the notes containing it. Other notes keep their added/expires dates. Can combine with add_note, not with clear_notes." },
                    rule: { type: "string", description: "add_rule: standing instruction text every routine will follow (e.g. 'Ignore problems on PAUSED ads')." },
                    applies_to: { type: "array", items: { type: "string" }, description: "add_rule: routine names the rule is for (daily-watchdog, weekday-watchdog, weekly-optimization, launch-watch, morning-brief, optimization-tracker, billing-review). Default [\"all\"]." },
                    rule_expires: { type: "string", description: "add_rule: optional YYYY-MM-DD after which the rule stops applying." },
                    rule_id: { type: "string", description: "remove_rule: id of the rule to remove (e.g. r2)." },
                    confirm: { type: "boolean", description: "Set true to write accounts.json. Omit for dry run." },
                },
                required: [],
            },
        },
        {
            name: "sync_accounts",
            description: "Discover all Google Ads and Meta ad accounts you have access to and compare against what's currently tracked. " +
                "Filters out accounts under specified Meta business managers. " +
                "Checks spend in the last 30 days and skips accounts with zero activity. " +
                "Returns only new active accounts ready to be added.",
            inputSchema: {
                type: "object",
                properties: {
                    platform: {
                        type: "string",
                        enum: ["google", "meta", "both"],
                        description: "Which platform to scan (default: both)",
                    },
                    exclude_business_ids: {
                        type: "array",
                        items: { type: "string" },
                        description: "Meta Business Manager IDs to exclude (all their ad accounts will be filtered out)",
                    },
                    check_spend: {
                        type: "boolean",
                        description: "Check last 30 days spend and skip accounts with $0 activity (default: true)",
                    },
                },
                required: [],
            },
        },
        {
            name: "create_ad_group",
            description: "Create a new ad group inside an existing Google Ads campaign. " +
                "Adds keywords and optionally an RSA in the same batch. " +
                "Status defaults to PAUSED for review before launch. " +
                "Dry run by default — set confirm=true to create.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:   { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:  { type: "string", description: "Existing campaign name (partial match ok)" },
                    ad_group_name:  { type: "string", description: "Name for the new ad group" },
                    status:         { type: "string", enum: ["PAUSED", "ENABLED"], description: "Ad group status (default: PAUSED)" },
                    keywords: {
                        type: "array",
                        description: "Keywords to add to the ad group",
                        items: {
                            type: "object",
                            properties: {
                                text:       { type: "string" },
                                match_type: { type: "string", enum: ["EXACT", "PHRASE", "BROAD"] },
                            },
                            required: ["text"],
                        },
                    },
                    headlines: {
                        type: "array",
                        description: "RSA headlines (3–15, max 30 chars each). Omit to skip creating an ad.",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string" },
                                pinned_field: { type: "string", enum: ["HEADLINE_1", "HEADLINE_2", "HEADLINE_3"] },
                            },
                            required: ["text"],
                        },
                    },
                    descriptions: {
                        type: "array",
                        description: "RSA descriptions (2–4, max 90 chars each). Required if headlines provided.",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string" },
                                pinned_field: { type: "string", enum: ["DESCRIPTION_1", "DESCRIPTION_2"] },
                            },
                            required: ["text"],
                        },
                    },
                    final_url:  { type: "string", description: "Final URL for the RSA (required if headlines/descriptions provided)" },
                    path1: { type: "string", description: "RSA display path 1 (max 15 chars, no spaces), e.g. 'Private-Rides'" },
                    path2: { type: "string", description: "RSA display path 2 (max 15 chars, no spaces). Requires path1." },
                    confirm: { type: "boolean", description: "Set true to create. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "ad_group_name"],
            },
        },
        {
            name: "populate_ad_group",
            description: "Add keywords and/or an RSA to an existing Google Ads ad group using its resource name. " +
                "Use after create_ad_group to finish setting up an ad group. Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    ad_group_resource: { type: "string", description: "Full ad group resource name (e.g. customers/123/adGroups/456)" },
                    keywords: {
                        type: "array",
                        description: "Keywords to add",
                        items: {
                            type: "object",
                            properties: {
                                text:       { type: "string" },
                                match_type: { type: "string", enum: ["EXACT", "PHRASE", "BROAD"] },
                            },
                            required: ["text"],
                        },
                    },
                    headlines: {
                        type: "array",
                        description: "RSA headlines (3–15, max 30 chars each)",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string" },
                                pinned_field: { type: "string", enum: ["HEADLINE_1", "HEADLINE_2", "HEADLINE_3"] },
                            },
                            required: ["text"],
                        },
                    },
                    descriptions: {
                        type: "array",
                        description: "RSA descriptions (2–4, max 90 chars each)",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string" },
                                pinned_field: { type: "string", enum: ["DESCRIPTION_1", "DESCRIPTION_2"] },
                            },
                            required: ["text"],
                        },
                    },
                    final_url: { type: "string", description: "Final URL for the RSA (required if providing headlines)" },
                    path1: { type: "string", description: "RSA display path 1 (max 15 chars, no spaces), e.g. 'Private-Rides'" },
                    path2: { type: "string", description: "RSA display path 2 (max 15 chars, no spaces). Requires path1." },
                    confirm:   { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "ad_group_resource"],
            },
        },
        {
            name: "get_budget_overview",
            description: "Pull daily and lifetime budgets for all campaigns across all tracked Google Ads and Meta accounts. Shows which campaigns use daily vs lifetime budgets and current amounts. Google spend (mtd_spend_incl_today) runs the 1st through today and includes today's partial day, unlike get_full_pacing, which stops at yesterday.",
            inputSchema: {
                type: "object",
                properties: {
                    platform: { type: "string", enum: ["google", "meta", "both"], description: "Platform to pull (default: both)" },
                    account_name: { type: "string", description: "Filter to a specific account (partial match ok). Omit for all accounts." },
                    active_only: { type: "boolean", description: "Only show enabled/active campaigns (default: false)" },
                },
                required: [],
            },
        },
        {
            name: "set_bidding_strategy",
            description: "Change the bidding strategy on a Google Ads campaign. Supports MANUAL_CPC, ENHANCED_CPC, MAXIMIZE_CLICKS, MAXIMIZE_CONVERSIONS, MAXIMIZE_CONVERSION_VALUE, TARGET_CPA, TARGET_ROAS. Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:    { type: "string", description: "Campaign name (partial match ok)" },
                    strategy:         { type: "string", enum: ["MANUAL_CPC","ENHANCED_CPC","MAXIMIZE_CLICKS","MAXIMIZE_CONVERSIONS","MAXIMIZE_CONVERSION_VALUE","TARGET_CPA","TARGET_ROAS"], description: "Bidding strategy to apply" },
                    target_cpa:       { type: "number", description: "Target CPA in dollars — required for TARGET_CPA, optional for MAXIMIZE_CONVERSIONS (sets a tCPA target without changing strategy type)" },
                    target_roas:      { type: "number", description: "Target ROAS as a multiplier — required for TARGET_ROAS, optional for MAXIMIZE_CONVERSION_VALUE (adds a tROAS target without switching strategy)" },
                    cpc_bid_ceiling:  { type: "number", description: "Optional max CPC ceiling in dollars — for MAXIMIZE_CLICKS only" },
                    confirm:          { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "strategy"],
            },
        },
        {
            name: "create_campaign",
            description: "Create a new Google Ads Search campaign with ad groups and keywords in one step. " +
                "Campaign is created in PAUSED status for review before launch. " +
                "Use build_campaign_plan first to design the structure, then pass the result here. " +
                "Policy-restricted keywords (e.g. healthcare terms like LASIK/surgery) are submitted with exception requests automatically. " +
                "Dry run by default (validated with Google, nothing created) — set confirm=true to build it.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:      { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:     { type: "string", description: "Name for the new campaign" },
                    daily_budget:      { type: "number", description: "Daily budget in dollars" },
                    campaign_type:     { type: "string", enum: ["SEARCH","DISPLAY","SHOPPING"], description: "Campaign type (default: SEARCH). SHOPPING builds a Standard Shopping campaign: requires merchant_id; each ad group becomes a product ad group with one Shopping ad and an all-products listing group (keywords ignored)." },
                    merchant_id:       { type: "string", description: "SHOPPING only: linked Merchant Center ID to advertise from." },
                    default_cpc_bid:   { type: "number", description: "SHOPPING only: ad group / listing group CPC bid in dollars (default 1.00; used by Manual CPC, ignored by automated bidding)." },
                    bidding_strategy:  { type: "string", enum: ["MANUAL_CPC","MAXIMIZE_CLICKS","MAXIMIZE_CONVERSIONS"], description: "Bidding strategy (default: MANUAL_CPC). For TARGET_CPA/TARGET_ROAS, create with MAXIMIZE_CONVERSIONS then switch via set_bidding_strategy." },
                    geo_targets: { type: "array", description: GEO_TARGETS_DESC, items: GEO_TARGET_SPEC_SCHEMA },
                    copy_geo_from_campaign: COPY_GEO_FROM_CAMPAIGN_PROP,
                    ad_groups: {
                        type: "array",
                        description: "Ad groups to create",
                        items: {
                            type: "object",
                            properties: {
                                name:     { type: "string", description: "Ad group name" },
                                keywords: {
                                    type: "array",
                                    items: {
                                        type: "object",
                                        properties: {
                                            text:       { type: "string" },
                                            match_type: { type: "string", enum: ["EXACT","PHRASE","BROAD"] },
                                        },
                                        required: ["text"],
                                    },
                                },
                            },
                            required: ["name"],
                        },
                    },
                    confirm: { type: "boolean", description: "Set true to actually create. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "daily_budget", "ad_groups"],
            },
        },
        {
            name: "list_account_assets",
            description: "List creative assets (images, text, YouTube videos) already uploaded to a Google Ads account. " +
                "Use to find existing asset resource names for create_pmax_campaign. " +
                "Filter by type: IMAGE, TEXT, YOUTUBE_VIDEO.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    asset_types: {
                        type: "array",
                        description: "Filter to specific types (default: all). Options: IMAGE, TEXT, YOUTUBE_VIDEO.",
                        items: { type: "string", enum: ["IMAGE", "TEXT", "YOUTUBE_VIDEO"] },
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "create_pmax_campaign",
            description: "Create a Performance Max campaign with asset group, text assets, and links to existing image/video assets. " +
                "Campaign is created in PAUSED status for review. " +
                "Use list_account_assets to find existing image/logo resource names first. " +
                "Dry run by default — set confirm=true to build it. " +
                "Minimum: 3 headlines (30 char), 1 long headline (90 char), 2 descriptions (90 char), " +
                "1 marketing image (landscape 1.91:1), 1 square marketing image, " +
                "1 business name asset, 1 logo asset.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:      { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:     { type: "string", description: "Name for the new campaign" },
                    daily_budget:      { type: "number", description: "Daily budget in dollars" },
                    bidding_strategy:  { type: "string", enum: ["MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE"], description: "Bidding strategy (default: MAXIMIZE_CONVERSIONS)" },
                    final_url:         { type: "string", description: "Final URL / landing page for the asset group" },
                    geo_targets: { type: "array", description: GEO_TARGETS_DESC, items: GEO_TARGET_SPEC_SCHEMA },
                    copy_geo_from_campaign: COPY_GEO_FROM_CAMPAIGN_PROP,
                    business_name_asset: { type: "string", description: "Resource name of an existing text asset to use as business name (from list_account_assets)" },
                    logo_asset:          { type: "string", description: "Resource name of an existing image asset to use as campaign logo (from list_account_assets)" },
                    asset_group_name:    { type: "string", description: "Name for the asset group (defaults to campaign name)" },
                    headlines: {
                        type: "array",
                        description: "3–15 headlines, each up to 30 characters",
                        items: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                    },
                    long_headlines: {
                        type: "array",
                        description: "1–5 long headlines, each up to 90 characters",
                        items: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                    },
                    descriptions: {
                        type: "array",
                        description: "2–5 descriptions, each up to 90 characters",
                        items: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                    },
                    marketing_images: {
                        type: "array",
                        description: "Resource names of existing landscape (1.91:1) image assets",
                        items: { type: "string" },
                    },
                    square_marketing_images: {
                        type: "array",
                        description: "Resource names of existing square (1:1) image assets",
                        items: { type: "string" },
                    },
                    logo_assets: {
                        type: "array",
                        description: "Additional logo asset resource names to link to the asset group (optional)",
                        items: { type: "string" },
                    },
                    youtube_videos: {
                        type: "array",
                        description: "Resource names of existing YouTube video assets (optional)",
                        items: { type: "string" },
                    },
                    confirm: { type: "boolean", description: "Set true to actually create. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "daily_budget", "final_url",
                           "business_name_asset", "logo_asset", "headlines", "long_headlines", "descriptions",
                           "marketing_images", "square_marketing_images"],
            },
        },
        {
            name: "create_video_campaign",
            description: "Create a YouTube / Video campaign with skippable in-stream ads. " +
                "Campaign is created in PAUSED status for review. " +
                "Use list_account_assets with asset_types=['YOUTUBE_VIDEO'] to find existing video assets first. " +
                "Dry run by default — set confirm=true to build it.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:    { type: "string", description: "Name for the new campaign" },
                    daily_budget:     { type: "number", description: "Daily budget in dollars. Give this OR lifetime_budget." },
                    lifetime_budget:  { type: "number", description: "Total campaign budget in dollars over the flight (custom-period budget). Requires start_date and end_date. Give this OR daily_budget." },
                    start_date:       { type: "string", description: "Campaign start date YYYY-MM-DD (starts 00:00 account time). Required with lifetime_budget." },
                    end_date:         { type: "string", description: "Campaign end date YYYY-MM-DD (ends 23:59:59). Required with lifetime_budget." },
                    language:         { type: "string", description: "Language targeting: code (en, es, fr, de, pt, it, zh, ja, ko), name (e.g. 'Spanish'), or numeric languageConstants ID. Default: en." },
                    bidding_strategy: { type: "string", enum: ["TARGET_CPV", "MAXIMIZE_CONVERSIONS", "TARGET_CPM"], description: "Bidding strategy (default: TARGET_CPM). TARGET_CPV currently creates Target CPM (API rejects CPV on create) — switch to CPV in the UI. MAXIMIZE_CONVERSIONS for action-oriented, TARGET_CPM for reach." },
                    final_url:        { type: "string", description: "Landing page URL for the video ads" },
                    geo_targets: { type: "array", description: GEO_TARGETS_DESC, items: GEO_TARGET_SPEC_SCHEMA },
                    copy_geo_from_campaign: COPY_GEO_FROM_CAMPAIGN_PROP,
                    ad_groups: {
                        type: "array",
                        description: "Ad groups to create, each with a YouTube video ad",
                        items: {
                            type: "object",
                            properties: {
                                name:            { type: "string", description: "Ad group name" },
                                youtube_video:   { type: "string", description: "Single YouTube video URL, video ID, or asset resource name (use youtube_videos for multiple)" },
                                youtube_videos:  {
                                    type: "array",
                                    description: "Multiple videos — one ad per entry. Each entry is a string (URL/ID) or object {url, final_url, ad_name} for per-ad landing pages.",
                                    items: {
                                        oneOf: [
                                            { type: "string" },
                                            { type: "object", properties: {
                                                url:       { type: "string", description: "YouTube video URL, ID, or asset resource name" },
                                                final_url: { type: "string", description: "Landing page for this specific ad (overrides campaign final_url)" },
                                                ad_name:   { type: "string", description: "Name for this ad" },
                                            }, required: ["url"] },
                                        ],
                                    },
                                },
                                headline:        { type: "string", description: "CTA headline shown with the ad (max 15 chars, defaults to campaign name)" },
                                call_to_action:  { type: "string", description: "CTA button text, e.g. 'Learn More', 'Shop Now', 'Sign Up' (max 10 chars, default: 'Learn More')" },
                                ad_name:         { type: "string", description: "Name for the ad (defaults to '<ad group name> - Video Ad')" },
                            },
                            required: ["name", "youtube_video"],
                        },
                    },
                    confirm: { type: "boolean", description: "Set true to actually create. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "final_url", "ad_groups"],
            },
        },
        {
            name: "get_ad_copy",
            description: "Read responsive search ad (RSA) headlines, descriptions, pins, and final URLs in a Google Ads account. " +
                "Read-only. Omit campaign_name to list every non-removed RSA in the account. " +
                "Each ad includes status, ad_group_status, campaign_status, approval_status, and running (true only when the ad, ad group, and campaign are all ENABLED and the ad isn't disapproved). " +
                "Set running_only=true to return only running ads. " +
                "Use to copy an existing ad's format when building new ad groups.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (exact match preferred, falls back to substring). Omit for all campaigns." },
                    ad_group_name: { type: "string", description: "Ad group name (exact match preferred, falls back to substring). Omit for all ad groups." },
                    running_only:  { type: "boolean", description: "Only return ads that are actually running (ad, ad group, and campaign all ENABLED; not disapproved). Default false." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "update_ad_copy",
            description: "View or update responsive search ad (RSA) headlines, descriptions, and display paths (path1/path2) in a Google Ads ad group. " +
                "Omit headlines/descriptions/paths to preview current copy. Provide new copy to replace it; paths can be updated alone (pass \"\" to clear one). " +
                "Dry run by default — set confirm=true to apply. Google requires 3–15 headlines and 2–4 descriptions.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:    { type: "string", description: "Campaign name (partial match ok)" },
                    ad_group_name:    { type: "string", description: "Ad group name (exact match preferred, falls back to substring). Omit to search entire campaign." },
                    ad_resource_name: { type: "string", description: "Ad resource name (e.g. customers/123/ads/456). If provided, bypasses name matching entirely." },
                    headlines: {
                        type: "array",
                        description: "New headlines (3–15 required). Each up to 30 chars.",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string", description: "Headline text (max 30 chars)" },
                                pinned_field: { type: "string", enum: ["HEADLINE_1","HEADLINE_2","HEADLINE_3"], description: "Optional: pin to position" },
                            },
                            required: ["text"],
                        },
                    },
                    descriptions: {
                        type: "array",
                        description: "New descriptions (2–4 required). Each up to 90 chars.",
                        items: {
                            type: "object",
                            properties: {
                                text:         { type: "string", description: "Description text (max 90 chars)" },
                                pinned_field: { type: "string", enum: ["DESCRIPTION_1","DESCRIPTION_2"], description: "Optional: pin to position" },
                            },
                            required: ["text"],
                        },
                    },
                    path1: { type: "string", description: "Display path 1 (max 15 chars, no spaces). Pass \"\" to clear. Can be set without headlines/descriptions." },
                    path2: { type: "string", description: "Display path 2 (max 15 chars, no spaces). Requires path1. Pass \"\" to clear." },
                    confirm: { type: "boolean", description: "Set true to apply changes. Omit for dry run / preview." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "update_ad_url",
            description: "View or update the Final URL on responsive search ads in a Google Ads campaign. " +
                "Omit final_url to preview current URLs. Provide a new URL to update. " +
                "Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:    { type: "string", description: "Campaign name (partial match ok)" },
                    ad_group_name:    { type: "string", description: "Ad group name (exact match preferred, falls back to substring). Omit to search entire campaign." },
                    ad_resource_name: { type: "string", description: "Ad resource name (e.g. customers/123/ads/456). If provided, bypasses name matching entirely." },
                    final_url:        { type: "string", description: "New Final URL to set on the ad(s)" },
                    confirm:       { type: "boolean", description: "Set true to apply. Omit for dry run / preview." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "update_geo_targeting",
            description: "View or update the geo targeting on a Google Ads campaign: locations, exclusions, and radius (proximity) targets, " +
                "plus the presence vs presence-or-interest setting. " +
                "Omit add/remove/copy_from_campaign to preview current targets. " +
                "add accepts geo constant IDs (2840 = US), location names ('Mesa, AZ'), {geo_target_constant, negative:true} exclusions, " +
                "or radius targets {lat, lng, radius, units} / {address, radius, units}. " +
                "copy_from_campaign clones another campaign's location + radius criteria. " +
                "Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    add: {
                        type: "array",
                        items: GEO_TARGET_SPEC_SCHEMA,
                        description: "Geo targets to add — IDs ('2840'), names ('Mesa, AZ'), {geo_target_constant, negative:true}, or radius {lat, lng, radius, units} / {address, radius, units}",
                    },
                    remove: {
                        type: "array",
                        items: { type: "string" },
                        description: "Targets to remove — criterion resource names or criterion IDs from the preview (required for radius targets), geo constant IDs, or location names",
                    },
                    copy_from_campaign: {
                        type: "string",
                        description: "Clone all location + radius criteria (incl. exclusions) and the presence/interest setting from this campaign in the same account. Criteria already on the target are skipped.",
                    },
                    replace_existing: {
                        type: "boolean",
                        description: "With copy_from_campaign: also remove target criteria that the source campaign doesn't have, so targeting matches exactly.",
                    },
                    geo_target_type: {
                        type: "string",
                        enum: ["PRESENCE", "PRESENCE_OR_INTEREST"],
                        description: "Set who is targeted: PRESENCE (people in the locations) or PRESENCE_OR_INTEREST (in or interested in). Overrides the setting copied by copy_from_campaign.",
                    },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry run / preview." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "remove_negative_keywords",
            description: "Remove campaign-level negative keywords (exact text match, case-insensitive; never substring). " +
                "Omit match_type to remove every match type of that text. Shared-list negatives are not touched. " +
                "Dry run by default (validated with Google validateOnly) — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    keywords:      { type: "array", items: { type: "string" }, description: "Negative keyword texts to remove" },
                    match_type:    { type: "string", enum: ["EXACT", "PHRASE", "BROAD"], description: "Only remove this match type (default: all)" },
                    confirm:       { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "keywords"],
            },
        },
        {
            name: "remove_ad_extension",
            description: "Unlink callouts/sitelinks/snippets from ONE campaign (removes the campaign_asset link only; the asset is not deleted and other campaigns keep it). " +
                "Identify by asset_ids and/or exact texts. Dry run by default (validateOnly) — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok)" },
                    asset_ids:     { type: "array", items: { type: "string" }, description: "Asset IDs to unlink (see get_ad_extensions)" },
                    texts:         { type: "array", items: { type: "string" }, description: "Exact callout text / sitelink link text to unlink (case-insensitive)" },
                    confirm:       { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "update_ad_schedule",
            description: "View or edit a Google Ads campaign's ad schedule. No days/remove_days/replace_existing = view (also shows the account time zone). " +
                "days accepts MONDAY..SUNDAY, WEEKDAYS, WEEKENDS, ALL; times are 24h HH:MM in the ACCOUNT time zone (minutes 00/15/30/45). " +
                "Dry run by default (validateOnly) — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:    { type: "string", description: "Campaign name (partial match ok)" },
                    days:             { type: "array", items: { type: "string" }, description: "Days to add, e.g. [\"WEEKDAYS\"]" },
                    start_time:       { type: "string", description: "HH:MM, required with days" },
                    end_time:         { type: "string", description: "HH:MM (24:00 ok), required with days" },
                    remove_days:      { type: "array", items: { type: "string" }, description: "Remove existing entries on these days" },
                    replace_existing: { type: "boolean", description: "Remove all existing entries first" },
                    confirm:          { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "audit_campaign_settings",
            description: "Read-only settings audit for Google Ads campaigns: networks, geo target type + locations, language, end date, ad rotation, AI Max, " +
                "asset automation, broad-match keywords, conversion goal, attached shared negative lists, ad schedule. " +
                "With include_account (default true): time zone, auto-tagging, auto-apply recommendation subscriptions, account-level assets.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:    { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:   { type: "string", description: "Filter to campaigns whose name contains this (case-insensitive). Omit for all." },
                    include_account: { type: "boolean", description: "Include account-level settings (default true)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "add_ad_extension",
            description: "Add sitelinks, callouts, structured snippets, or call extensions (phone numbers) to a Google Ads campaign. " +
                "Dry run by default — set confirm=true to apply. " +
                "Sitelinks: link_text, description1, description2, url. " +
                "Callouts: text (25 char max). " +
                "Structured snippets: header + values list. " +
                "Call: phone_number + country_code (2-letter, default US); calls count under the account-level call conversion action(s).",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:   { type: "string", description: "Client name (partial match ok)" },
                    campaign_name:  { type: "string", description: "Campaign name (partial match ok)" },
                    extension_type: { type: "string", enum: ["SITELINK","CALLOUT","STRUCTURED_SNIPPET","CALL"], description: "Type of extension to add" },
                    assets: {
                        type: "array",
                        description: "Extensions to add. For SITELINK: {link_text, description1, description2, url}. For CALLOUT: {text}. For STRUCTURED_SNIPPET: {header, values:[]}. For CALL: {phone_number, country_code}.",
                        items: { type: "object" },
                    },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry run." },
                },
                required: ["account_name", "campaign_name", "extension_type", "assets"],
            },
        },
        {
            name: "get_ad_extensions",
            description: "Read sitelinks, callouts, and structured snippets in a Google Ads account — linked per campaign and at the account level. Read-only. " +
                "Assets come back in the same shape add_ad_extension takes, so they can be copied to another campaign as-is. " +
                "Account-level extensions already apply to every campaign and don't need copying.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Filter to campaigns whose name contains this (case-insensitive). Omit for all campaigns." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "add_negative_keywords",
            description: "Add negative keywords to a Google Ads campaign (default) or a specific ad group (level=ad_group). " +
                "For negatives shared across campaigns, use manage_negative_lists instead. " +
                "By default runs as a DRY RUN (preview only). Set confirm=true to actually write to the account. " +
                "If campaign_name is omitted, returns a list of available campaigns to choose from.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name (partial match ok). Omit to list campaigns." },
                    level: { type: "string", enum: ["campaign", "ad_group"], description: "Where to add the negatives (default: campaign)" },
                    ad_group_name: { type: "string", description: "Ad group name (partial match ok). Required when level=ad_group." },
                    keywords: {
                        type: "array",
                        items: { type: "string" },
                        description: "Keywords to add as negatives. Quotes around phrase-match terms are stripped automatically.",
                    },
                    match_type: {
                        type: "string",
                        description: "EXACT (default), PHRASE, or BROAD",
                        enum: ["EXACT", "PHRASE", "BROAD"],
                    },
                    confirm: {
                        type: "boolean",
                        description: "Set true to actually write changes. Omit or false for dry-run preview only.",
                    },
                },
                required: ["account_name", "keywords"],
            },
        },
        {
            name: "duplicate_meta_campaign",
            description: "Duplicate a Meta campaign (copies campaign, ad sets, and ads individually to avoid Meta's 3-object limit). " +
                "Designed for monthly campaign cloning — e.g. copying NSW's campaign at the start of each month. " +
                "Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:     { type: "string", description: "Meta account name (partial match ok)" },
                    source_campaign:  { type: "string", description: "Name of the campaign to duplicate (partial match ok)" },
                    new_name:         { type: "string", description: "Exact name for the new campaign. Defaults to 'Copy of [original name]'." },
                    status:           { type: "string", enum: ["PAUSED", "ACTIVE", "INHERITED_FROM_SOURCE"], description: "Status for the copy (default: PAUSED)" },
                    start_time:       { type: "string", description: "ISO 8601 start time for the new campaign (e.g. '2026-09-01T00:00:00-0600'). Omit to inherit from source." },
                    stop_time:        { type: "string", description: "ISO 8601 end time for the new campaign. Omit to inherit from source." },
                    daily_budget:     { type: "number", description: "Daily budget in dollars for the new campaign. Omit to inherit from source." },
                    lifetime_budget:  { type: "number", description: "Lifetime budget in dollars for the new campaign. Omit to inherit from source." },
                    objective:        { type: "string", enum: ["OUTCOME_TRAFFIC", "OUTCOME_LEADS", "OUTCOME_SALES", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT", "OUTCOME_APP_PROMOTION"],
                                        description: "Objective override. Builds a NEW campaign with this objective (Meta won't change objective on a campaign with ad sets), re-creates each ad set in it, and copies the ads. Pair with optimization_goal." },
                    optimization_goal: { type: "string", description: "With objective: optimization goal for every copied ad set (e.g. LANDING_PAGE_VIEWS for OUTCOME_TRAFFIC). Omit to keep each source goal." },
                    billing_event:    { type: "string", description: "With objective: billing event for copied ad sets (default IMPRESSIONS when the goal changes)." },
                    confirm:          { type: "boolean", description: "Set true to create the copy. Omit for dry-run preview." },
                },
                required: ["account_name", "source_campaign"],
            },
        },
        {
            name: "get_change_history",
            description: "Pull the Google Ads change event log for an account — who changed what and when. " +
                "Useful for investigating removed keywords, budget changes, or status changes. " +
                "Covers the last 7, 14, or 30 days. Optionally filter to a specific resource type.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    days:          { type: "number", enum: [7, 14, 30], description: "How far back to look (default: 14)" },
                    resource_type: {
                        type: "string",
                        description: "Filter to a specific resource type. AD_GROUP_CRITERION = keywords, CAMPAIGN_CRITERION = campaign negatives.",
                        enum: ["CAMPAIGN", "AD_GROUP", "AD", "AD_GROUP_CRITERION", "CAMPAIGN_CRITERION", "CAMPAIGN_BUDGET"],
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_archived_changes",
            description: "Search the archived change event log (Postgres). Unlike get_change_history (live API, max 30 days), this reads from the persisted archive with no time limit. " +
                "Use for investigating what changed months ago — removed keywords, old budget changes, campaign deletions. " +
                "Requires DATABASE_URL to be configured.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    days:          { type: "number", description: "How far back to look (default: 90, no upper cap)" },
                    resource_type: { type: "string", description: "Filter to a resource type (e.g. AD_GROUP_CRITERION, CAMPAIGN, AD_GROUP, CAMPAIGN_BUDGET)" },
                    search:        { type: "string", description: "Substring match against change_resource_name and changed_fields (case insensitive)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_bidding_strategy",
            description: "Read the current bidding strategy and any CPC caps or target values for all campaigns in a Google Ads account. " +
                "Use to check whether a MAXIMIZE_CLICKS campaign has a CPC cap set, or to see current Target CPA/ROAS targets. " +
                "Optionally filter to a specific campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Campaign name filter (partial match ok). Omit to see all campaigns." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "list_ad_groups",
            description: "List all ad groups (with resource names) in a Google Ads account or campaign. " +
                "Returns the ad_group_resource needed for populate_ad_group and add_negative_keywords. " +
                "Optionally filter to a specific campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "Filter to a specific campaign (partial match ok). Omit for all campaigns." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_pmax_asset_groups",
            description: "Performance Max asset group report — spend, clicks, conversions, CPA, ROAS per asset group, plus status/primary_status to spot limited or disapproved groups. " +
                "Set include_assets=true to pull enabled asset inventory and policy details; aggregate PMax asset performance labels are not available. " +
                "Use with get_pmax_search_terms for a full picture of what PMax is doing.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date:     { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:       { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    include_assets: { type: "boolean", description: "Also return per-asset serving status (primary_status, policy approval) for enabled assets. Performance labels (BEST/GOOD/LOW) are no longer available from the API for PMax asset groups." },
                    top_n:          { type: "integer", description: "Max asset groups to return, sorted by spend descending (default 50, max 500)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_pmax_channel_performance",
            description: "Performance Max performance broken down by channel — Search, Shopping, Search Partners, Display, YouTube, Gmail, Discover, Maps — per campaign plus an account-level rollup across all PMax campaigns. " +
                "Returns spend, impressions, clicks, CTR, avg CPC, conversions, conv value, view-through conversions, CPA, ROAS, and each channel's share of campaign spend and conversions. " +
                "Shopping = Search-network ads using product data; product ads on other networks stay on that network (see format_split). " +
                "Includes a reconciliation block (sum of channels vs campaign spend, unattributed/MIXED spend flagged) and a display_summary for a quick read on whether Display earns its spend. " +
                "Requires Google Ads API v23+.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    campaign_name: { type: "string", description: "PMax campaign name filter (partial match ok). Omit for all PMax campaigns." },
                    date_range: {
                        type: "string",
                        description: "LAST_90_DAYS (default), THIS_MONTH, LAST_7_DAYS, LAST_30_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "manage_content_targeting",
            description: "Content exclusions and topic targeting for YouTube / Display / Demand Gen: TOPICS (exclude, or include on an ad group) and CONTENT LABELS (exclude only, e.g. JUVENILE, PROFANITY, TRAGEDY, SEXUALLY_SUGGESTIVE, EMBEDDED_VIDEO, LIVE_STREAMING_VIDEO, VIDEO_NOT_YET_RATED). " +
                "action=search_topics browses Google's topic tree (query=text); topics[] accepts a numeric ID, full path (/Games/Roleplaying Games) or a unique name. " +
                "action=exclude adds negatives at level=campaign (default), ad_group (topics only), or account (content labels only). Video campaigns may reject campaign-level criteria (MUTATE_NOT_ALLOWED) — use ad_group for topics there. " +
                "action=include adds topic targeting on an ad group (level=ad_group only). " +
                "action=remove deletes matching exclusions (kind=exclusion, default) or inclusions. action=list shows what is set. " +
                "Already-present items are skipped. Dry run by default (validated against Google without writing) — set confirm=true to apply atomically. " +
                "For specific channels/videos/sites use manage_placements. Exclusions apply to future delivery only.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:   { type: "string", description: "Client name (partial match ok)" },
                    action:         { type: "string", enum: ["list", "exclude", "include", "remove", "search_topics"], description: "Default list" },
                    level:          { type: "string", enum: ["account", "campaign", "ad_group"], description: "Scope. Default campaign (ad_group for include). account = content labels across all campaigns." },
                    campaign_name:  { type: "string", description: "Campaign (partial match). Required for campaign/ad_group writes; optional filter for list." },
                    ad_group_name:  { type: "string", description: "Ad group (partial match). Required for level=ad_group." },
                    topics:         { type: "array", items: { type: "string" }, description: "Topic IDs, full paths or unique names (see search_topics)." },
                    content_labels: { type: "array", items: { type: "string" }, description: "Content label names to exclude, e.g. JUVENILE, PROFANITY." },
                    query:          { type: "string", description: "search_topics: text to match in topic paths." },
                    kind:           { type: "string", enum: ["exclusion", "inclusion"], description: "For action=remove (default exclusion) and to filter list." },
                    top_n:          { type: "integer", description: "search_topics: max rows (default 50, max 500)" },
                    confirm:        { type: "boolean", description: "Set true to apply. Omit for a validated dry run." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "manage_placements",
            description: "Add, remove or list placement EXCLUSIONS and INCLUSIONS for YouTube / Display / Demand Gen. " +
                "Placements can be YouTube channel IDs or URLs (UC…, youtube.com/channel/UC…), video IDs or URLs, website domains, or mobile app IDs (mobileapp::1-com.x.y); the type is auto-detected (override with placement_type). " +
                "Find channel IDs with get_placements. YouTube @handle URLs are rejected (the API needs the channel ID). " +
                "action=exclude adds negative placements at level=campaign (default), ad_group, or account (all campaigns). " +
                "action=include adds positive placement targeting on an ad group (level=ad_group only; optional cpc_bid). " +
                "action=remove deletes existing exclusions (kind=exclusion, default) or inclusions (kind=inclusion) matching the placements. " +
                "action=list shows what is set at the chosen level. " +
                "Already-present placements are skipped. Dry run by default (validated against Google without writing) — set confirm=true to apply atomically. " +
                "Note: placement exclusions apply to future delivery only and do not remove past spend.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:   { type: "string", description: "Client name (partial match ok)" },
                    action:         { type: "string", enum: ["list", "exclude", "include", "remove"], description: "Default list" },
                    level:          { type: "string", enum: ["account", "campaign", "ad_group"], description: "Scope. Default campaign (ad_group for include). account = exclusions across all campaigns." },
                    campaign_name:  { type: "string", description: "Campaign (partial match). Required for level campaign/ad_group writes; optional filter for list." },
                    ad_group_name:  { type: "string", description: "Ad group (partial match). Required for level=ad_group." },
                    placements:     { type: "array", items: { type: "string" }, description: "Channel IDs/URLs, video IDs/URLs, domains, or app IDs. Required except for list." },
                    placement_type: { type: "string", enum: ["YOUTUBE_CHANNEL", "YOUTUBE_VIDEO", "WEBSITE", "MOBILE_APP"], description: "Force the type for every placement instead of auto-detecting." },
                    kind:           { type: "string", enum: ["exclusion", "inclusion"], description: "For action=remove (default exclusion) and to filter list." },
                    cpc_bid:        { type: "number", description: "Optional max CPC bid in dollars for included placements (include only)." },
                    top_n:          { type: "integer", description: "list: max rows (default 200, max 500)" },
                    confirm:        { type: "boolean", description: "Set true to apply. Omit for a validated dry run." },
                },
                required: ["account_name"],
            },
        },
        require("./src/google-placements-tool").tool,
        {
            name: "get_shopping_performance",
            description: "Product-level performance for Shopping and Performance Max retail campaigns, from shopping_performance_view. " +
                "Group by item_id, title, product_type, brand, or custom_label_0-4 to find which products or merchandising buckets carry the spend and the return. " +
                "Returns spend, impressions, clicks, CTR, avg CPC, conversions, conversion value, CPA and ROAS per row, plus account-level totals and a reconciliation block against campaign spend. " +
                "Use this instead of get_campaign_performance when diagnosing an ecommerce account at the product level.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "LAST_30_DAYS (default), THIS_MONTH, LAST_7_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    group_by: {
                        type: "string",
                        description: "Product dimension to group on: item_id (default), title, product_type (level 1), brand, or custom_label_0-4. Custom labels come from the Merchant Center feed.",
                        enum: ["item_id", "title", "product_type", "brand", "custom_label_0", "custom_label_1", "custom_label_2", "custom_label_3", "custom_label_4"],
                    },
                    top_n: { type: "integer", description: "Max rows to return, sorted by spend descending (default 50, max 500). Totals always cover every row." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_pmax_listing_groups",
            description: "Performance Max listing group (product partition) tree per asset group, with metrics where available. " +
                "Shows how product inventory is partitioned inside PMax — by item ID, brand, product type, condition, channel, or custom label — and flags asset groups that are a single undifferentiated catch-all node. " +
                "Parent/child metrics overlap and are not additive; totals roll up leaf units only. For product-level performance, use get_shopping_performance. " +
                "Use when a retail PMax campaign needs diagnosing and you want to know whether inventory is actually segmented or all lumped together.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    date_range: {
                        type: "string",
                        description: "LAST_30_DAYS (default), THIS_MONTH, LAST_7_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:   { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    top_n: { type: "integer", description: "Max listing group nodes to return per asset group, sorted by spend descending (default 50, max 500)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "manage_shopping_listing_groups",
            description: "View or edit the product tree (listing groups) of a Standard Shopping campaign. " +
                "action=view shows how products are partitioned, which are excluded, and unit bids. " +
                "action=split rebuilds the tree one level deep by a dimension (item_id, product type, brand, custom label): each node excludes a value or sets its CPC bid, and an 'Everything else' unit keeps the catch-all bid. " +
                "For item_id, a node can use title_contains instead of value to match every product whose title contains the text (only products that served in the last 90 days can be found). " +
                "action=reset collapses the tree back to a single 'All products' unit. " +
                "Unit bids only apply under Manual CPC; under Maximize Clicks or Target ROAS only exclusions take effect. " +
                "Trees deeper than one level are refused. Dry run by default (validated by Google without saving) — set confirm=true to apply. For Performance Max, use get_pmax_listing_groups.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (exact name required with confirm=true)" },
                    campaign_name: { type: "string", description: "Standard Shopping campaign name (exact name required with confirm=true)" },
                    ad_group_name: { type: "string", description: "Ad group name — only needed when the campaign has more than one ad group" },
                    action: { type: "string", enum: ["view", "split", "reset"], description: "view (default), split, or reset" },
                    dimension: {
                        type: "string",
                        enum: ["item_id", "product_type_l1", "product_type_l2", "brand", "custom_label_0", "custom_label_1", "custom_label_2", "custom_label_3", "custom_label_4"],
                        description: "split: the dimension to partition by",
                    },
                    nodes: {
                        type: "array",
                        description: "split: values to exclude or bid on. Each needs value (or title_contains for item_id) plus exclude=true or a cpc_bid.",
                        items: {
                            type: "object",
                            properties: {
                                value:          { type: "string", description: "Dimension value, e.g. an item ID or product type" },
                                title_contains: { type: "string", description: "item_id only: match products whose title contains this text" },
                                exclude:        { type: "boolean", description: "true to stop these products from serving" },
                                cpc_bid:        { type: "number", description: "Unit CPC bid in dollars (Manual CPC only)" },
                            },
                        },
                    },
                    others_cpc_bid: { type: "number", description: "split/reset: bid for 'Everything else' / 'All products'. Defaults to the current catch-all bid." },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for a dry run." },
                },
                required: ["account_name", "campaign_name"],
            },
        },
        {
            name: "get_performance_breakdown",
            description: "Break down Google Ads performance by geo (state), device, hour of day, day of week, or date. " +
                "Returns spend, clicks, impressions, CTR, CPC, conversions, CPA per segment. " +
                "segment=date also adds YouTube/VIDEO metrics on dates with video delivery: video_spend, views, view_rate (%), avg_cpv ($), cpv ($ = video_spend / views), quartile_p25/p50/p75/p100 (%). " +
                "Use for questions like 'where are the leads coming from', 'which device converts best', or 'what hours should we dayparts'.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    segment: {
                        type: "string",
                        description: "geo (state-level) | geo_city (city-level) | device | hour | day_of_week | date. Geo segments use the user's physical location; note PMax campaigns don't report geo data.",
                        enum: ["geo", "geo_city", "device", "hour", "day_of_week", "date"],
                    },
                    date_range: {
                        type: "string",
                        description: "THIS_MONTH (default), LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, LAST_MONTH, YEAR_TO_DATE, or CUSTOM (requires start_date + end_date)",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "LAST_MONTH", "YEAR_TO_DATE", "CUSTOM"],
                    },
                    start_date:    { type: "string", description: "Start date YYYY-MM-DD (only with CUSTOM)" },
                    end_date:      { type: "string", description: "End date YYYY-MM-DD (only with CUSTOM)" },
                    campaign_name: { type: "string", description: "Filter to campaigns whose name contains this (optional)" },
                },
                required: ["account_name", "segment"],
            },
        },
        {
            name: "manage_negative_lists",
            description: "Manage shared negative keyword lists in a Google Ads account. " +
                "Actions: list (all lists + attached campaigns), view (keywords in a list), create (new empty list), " +
                "add_keywords (add negatives to a list), attach (link a list to campaigns), " +
                "campaign_negatives (read negatives set directly on campaigns and ad groups, outside shared lists; optional campaign_names filter). " +
                "Write actions are dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    action:       { type: "string", enum: ["list", "view", "create", "add_keywords", "attach", "campaign_negatives"], description: "What to do (default: list)" },
                    list_name:    { type: "string", description: "Shared list name (partial match ok for view/add_keywords/attach; exact name for create)" },
                    keywords:     { type: "array", items: { type: "string" }, description: "Keywords to add (for add_keywords)" },
                    match_type:   { type: "string", enum: ["EXACT", "PHRASE", "BROAD"], description: "Match type for added keywords (default: PHRASE)" },
                    campaign_names: { type: "array", items: { type: "string" }, description: "Campaign names (partial match ok) — targets for attach, or filter for campaign_negatives" },
                    confirm:      { type: "boolean", description: "Set true to apply create/add_keywords/attach. Omit for dry run." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_write_log",
            description: "Read the audit log of confirmed changes made through this MCP (budget updates, pauses, keyword adds, etc.) across all platforms. " +
                "Every tool call with confirm=true is recorded. Filter by account, tool, or lookback window.",
            inputSchema: {
                type: "object",
                properties: {
                    days:         { type: "number", description: "Lookback window in days (default: 30)" },
                    account_name: { type: "string", description: "Filter to changes for one client (partial match ok)" },
                    tool:         { type: "string", description: "Filter to one tool name (e.g. update_budget)" },
                    limit:        { type: "number", description: "Max entries to return (default: 50, newest first)" },
                },
                required: [],
            },
        },
        {
            name: "run_health_check",
            description: "Run automated health checks across all tracked accounts. Returns findings sorted by severity. " +
                "Daily checks run by default (forecast_risk on monthly and flight budgets, pacing drift, conversion dry spell, CPA/ROAS breach, spend anomalies, zero-impression campaigns, budget exhaustion). " +
                "Pass weekly=true for impression share decay, CTR degradation, Meta frequency creep, and Quality Score watch. " +
                "Pass structural=true for dormant campaigns, ad disapprovals, and negative keyword conflicts. " +
                "Thresholds come from each account's health block in accounts.json (edit via manage_accounts), merged over health_defaults; accounts with health=false are skipped.",
            inputSchema: {
                type: "object",
                properties: {
                    weekly:    { type: "boolean", description: "Include weekly checks (IS decay, CTR degradation, Meta frequency, QS watch). Default false." },
                    structural:{ type: "boolean", description: "Include structural checks (dormant campaigns, ad disapprovals, negative keyword conflicts). Default false." },
                    account:   { type: "string", description: "Run checks for a single account only (partial name match). Default: all accounts." },
                    platform:  { type: "string", enum: ["google", "meta", "both"], description: "Platform to check. Default: both." },
                },
                required: [],
            },
        },
        {
            name: "list_meta_media",
            description: "List images and videos uploaded to a Meta ad account's Media Library. " +
                "Use to find image hashes or video IDs needed for create_meta_campaign. Videos include width, height and aspect_ratio (e.g. '4:5', '9:16'). " +
                "Videos uploaded to the Business Manager library or another ad account may be usable but not listed here; prepare_meta_placement_videos looks those up by ID.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    media_type:   { type: "string", enum: ["image", "video", "both"], description: "Filter by media type (default: both)" },
                    name_filter:  { type: "string", description: "Filter by filename (partial match, optional)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "upload_meta_media",
            description: "Upload images or videos to a Meta ad account's Media Library. " +
                "Returns image hashes or video IDs for use in create_meta_campaign. " +
                "Supports local file paths, public URLs, Google Drive / Dropbox share links (downloaded and content-type checked), and base64 data. " +
                "Pass folder (a Google Drive folder link) to upload every image/video in it — private folders work via Drive auth; use list_drive_creative first to see what's there. " +
                "For files too large for one base64 string (e.g. from Claude.ai's sandbox), use upload_meta_media_chunk. Returns image_hash, name, width and height for each image. " +
                "Dry run by default — set confirm=true to upload.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    files: {
                        type: "array",
                        description: "Files to upload. Provide source (path/URL) OR base64_data (for images dragged into chat).",
                        items: {
                            type: "object",
                            properties: {
                                source:      { type: "string", description: "Server-local file path, public URL, or a Google Drive (drive.google.com/file/d/…/view) or Dropbox share link. Drive links are read privately when Drive auth is set up; otherwise (and for Dropbox) they must be 'Anyone with the link'. Images: jpg/jpeg/png/gif/bmp/tiff. Videos: mp4/mov/avi/wmv/flv/mkv/webm." },
                                base64_data: { type: "string", description: "Base64-encoded file content. Use when a file is dragged into chat — Claude encodes it and passes it here. Must also provide name with extension." },
                                name:        { type: "string", description: "Display name in Media Library (with extension). Required when using base64_data, optional for source." },
                            },
                        },
                    },
                    folder:  { type: "string", description: "Google Drive folder link or ID — uploads every image/video in it (and subfolders). Combine with match/aspects to narrow." },
                    match:   { type: "string", description: "Only Drive files whose folder/name contains this text (case-insensitive)." },
                    aspects: { type: "array", items: { type: "string", enum: ["1:1", "4:5", "9:16", "1.91:1", "16:9"] }, description: "Only Drive files with these aspect ratios." },
                    confirm: { type: "boolean", description: "Set true to upload. Omit for dry run (validates files and formats)." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "upload_meta_media_chunk",
            description: "Upload a large image to a Meta ad account in base64 chunks (for files that can't be passed as one base64 string or reached by URL, e.g. Claude.ai sandbox files). " +
                "Split the base64 text anywhere into total_chunks pieces and send each with the same upload_id (any order, retries of the same chunk are safe). " +
                "Chunks are staged server-side and expire 30 minutes after the first one. When all chunks have arrived, the call previews the image (dry run) — " +
                "then call once more with upload_id + confirm=true and no data to upload it, or send the final chunk with confirm=true. Returns image_hash, name, width and height.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    upload_id:    { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "Caller-chosen ID shared by every chunk of one file (e.g. 'summit-hire-1')" },
                    chunk_index:  { type: "integer", minimum: 0, description: "0-based index of this chunk. Omit (with data) on the finalize call." },
                    total_chunks: { type: "integer", minimum: 1, maximum: 1000, description: "Total number of chunks for this file (same on every call)" },
                    data:         { type: "string", description: "This chunk's base64 text. A data:image/...;base64, prefix on chunk 0 is stripped." },
                    name:         { type: "string", description: "File name with extension, e.g. 'hiring-1080x1080.jpg' (send on the first chunk)" },
                    confirm:      { type: "boolean", description: "Set true to upload once all chunks are staged. Omit for dry run." },
                },
                required: ["account_name", "upload_id"],
            },
        },
        {
            name: "list_drive_creative",
            description: "List the images and videos in a Google Drive creative folder (private — read with Drive auth, no public sharing needed). " +
                "Returns each file's size, dimensions, aspect ratio, which Meta placements and Google Ads image fields it fits, grouped by concept (sizes of the same creative together) with missing Meta sizes flagged. " +
                "Pass folder (link or ID), or account_name to open that client's folder under the creative root (Creative/<Client>/<Campaign>). " +
                "Then upload with upload_meta_media or upload_google_image_assets using the same folder link.",
            inputSchema: {
                type: "object",
                properties: {
                    folder:       { type: "string", description: "Google Drive folder link or folder ID" },
                    account_name: { type: "string", description: "Client name — opens Creative/<Client> under the creative root folder (CREATIVE_DRIVE_ROOT_ID)" },
                    subfolder:    { type: "string", description: "With account_name: campaign/flight subfolder name (partial match ok)" },
                    recursive:    { type: "boolean", description: "Include subfolders (default true, up to 3 levels)" },
                    match:        { type: "string", description: "Only files whose folder/name contains this text" },
                },
            },
        },
        {
            name: "upload_google_image_assets",
            description: "Upload images to a Google Ads account as image assets (for PMax / Demand Gen / Display). " +
                "Takes a Google Drive folder link (private OK with Drive auth), Drive/Dropbox file links, public URLs, local paths or base64. " +
                "Checks each image against Google's specs (1.91:1 ≥600x314 marketing, 1:1 ≥300x300 square, 4:5 ≥480x600 portrait, 1:1 ≥128 logo, 4:1 ≥512x128 landscape logo, ≤5 MB) and skips ones that fit none. " +
                "Returns asset resource names with the field each fits, ready for create_pmax_campaign (marketing_images, square_marketing_images, logo_assets). " +
                "Dry run by default — set confirm=true to upload.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Client name (partial match ok)" },
                    folder:  { type: "string", description: "Google Drive folder link or ID — every image in it (and subfolders)" },
                    files: {
                        type: "array",
                        description: "Individual images. Provide source OR base64_data.",
                        items: {
                            type: "object",
                            properties: {
                                source:      { type: "string", description: "Drive/Dropbox share link, public URL, or server-local path" },
                                base64_data: { type: "string", description: "Base64 image content (requires name)" },
                                name:        { type: "string", description: "Asset name (defaults to the file name)" },
                            },
                        },
                    },
                    match:   { type: "string", description: "Only Drive files whose folder/name contains this text" },
                    aspects: { type: "array", items: { type: "string", enum: ["1:1", "4:5", "1.91:1", "4:1"] }, description: "Only images with these aspect ratios" },
                    confirm: { type: "boolean", description: "Set true to upload. Omit for dry run." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "search_meta_interests",
            description: "Search Meta's interest targeting options by keyword. Returns IDs needed for targeting specs in create_meta_campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Interest keyword to search (e.g. 'interior design', 'real estate')" },
                },
                required: ["query"],
            },
        },
        {
            name: "list_meta_audiences",
            description: "List custom audiences in a Meta ad account. Use to find audience IDs for retargeting or exclusions in create_meta_campaign.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "create_meta_campaign",
            description: "Create a new Meta Ads campaign with ad sets and ads in one step. " +
                "All objects are created PAUSED for review. Dry run by default — set confirm=true to build. " +
                "With existing_campaign_id, the dry run also asks Meta to validate each new ad set (validate_only; creates nothing) and reports meta_validation per ad set. " +
                "Use list_meta_media to find image hashes / video IDs, search_meta_interests for targeting IDs, " +
                "and list_meta_audiences for retargeting / exclusion audience IDs.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:  { type: "string", description: "Client name (partial match ok)" },
                    page_id: { type: "string", pattern: "^[0-9]+$", description: "Facebook Page ID to run ads as. Overrides accounts.json. If omitted and accounts.json has none, the ad account's promote_pages edge is used when it lists exactly one page." },
                    existing_campaign_id: { type: "string", description: "Existing campaign ID to add ad sets/ads into (skip campaign creation). When set, campaign_name/objective/budget are optional." },
                    campaign_name: { type: "string", description: "Name for the new campaign" },
                    objective: {
                        type: "string",
                        enum: ["OUTCOME_TRAFFIC", "OUTCOME_LEADS", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT", "OUTCOME_SALES"],
                        description: "Campaign objective. Most common: OUTCOME_TRAFFIC for link clicks, OUTCOME_LEADS for lead gen.",
                    },
                    daily_budget: { type: "number", description: "Campaign daily budget in dollars (when using CBO). Converted to cents for the API." },
                    lifetime_budget: { type: "number", description: "Campaign lifetime budget in dollars (alternative to daily_budget for CBO). Requires end_time on ad sets." },
                    campaign_bid_strategy: {
                        type: "string",
                        enum: ["LOWEST_COST_WITHOUT_CAP", "COST_CAP", "LOWEST_COST_WITH_BID_CAP", "LOWEST_COST_WITH_MIN_ROAS"],
                        description: "Campaign-level bid strategy for CBO. Default: LOWEST_COST_WITHOUT_CAP. COST_CAP/BID_CAP require bid_amount on ad sets.",
                    },
                    special_ad_categories: { type: "array", items: { type: "string", enum: ["EMPLOYMENT", "HOUSING", "CREDIT", "ISSUES_ELECTIONS_POLITICS"] }, description: "Special ad categories (e.g. ['EMPLOYMENT']). Restricts targeting options per Meta policy — the dry run flags targeting Meta will reject or strip (age, gender, ZIPs, radius <15mi, detailed-targeting exclusions, lookalikes, interests/behaviors)." },
                    special_ad_category_country: { type: "array", items: { type: "string", pattern: "^[A-Z]{2}$" }, description: "Countries the special ad category applies to (default ['US'] when special_ad_categories is set)." },
                    cbo: { type: "boolean", description: "Campaign Budget Optimization (default: true). When true, budget is at campaign level. When false, set budgets per ad set." },
                    ad_sets: {
                        type: "array",
                        description: "Ad sets to create inside the campaign",
                        items: {
                            type: "object",
                            properties: {
                                name:         { type: "string", description: "Ad set name" },
                                existing_adset_id: { type: "string", description: "Existing ad set ID to add ads into (skip ad set creation). When set, targeting/budget/etc are ignored." },
                                daily_budget: { type: "number", description: "Ad set daily budget in dollars (only when CBO is off)" },
                                lifetime_budget: { type: "number", description: "Ad set lifetime budget in dollars (only when CBO is off). Requires end_time." },
                                optimization_goal: {
                                    type: "string",
                                    enum: ["LINK_CLICKS", "LANDING_PAGE_VIEWS", "IMPRESSIONS", "REACH", "LEAD_GENERATION", "OFFSITE_CONVERSIONS"],
                                    description: "Optimization goal (default: LINK_CLICKS)",
                                },
                                billing_event: {
                                    type: "string",
                                    enum: ["IMPRESSIONS", "LINK_CLICKS"],
                                    description: "Billing event (default: IMPRESSIONS)",
                                },
                                bid_strategy: {
                                    type: "string",
                                    enum: ["LOWEST_COST_WITHOUT_CAP", "COST_CAP", "BID_CAP", "LOWEST_COST_WITH_MIN_ROAS"],
                                    description: "Bid strategy for this ad set (default: inherited from campaign; ABO ad sets with their own budget default to LOWEST_COST_WITHOUT_CAP). COST_CAP requires bid_amount as cost target. BID_CAP requires bid_amount as max bid. LOWEST_COST_WITH_MIN_ROAS requires roas_control.",
                                },
                                bid_amount: { type: "number", description: "Bid/cost cap in dollars (for COST_CAP or BID_CAP strategies). Converted to cents for the API." },
                                roas_control: { type: "number", description: "Minimum ROAS target (for LOWEST_COST_WITH_MIN_ROAS). E.g. 2.0 means $2 revenue per $1 spent." },
                                daily_min_spend_target: { type: "number", description: "CBO only: minimum daily spend target for this ad set (dollars)" },
                                daily_spend_cap: { type: "number", description: "CBO only: maximum daily spend cap for this ad set (dollars)" },
                                is_dynamic_creative: { type: "boolean", description: "Enable Dynamic Creative — Meta auto-combines creative assets. When true, the ad set must contain exactly one ad, and that ad must use asset_feed_spec." },
                                targeting: {
                                    type: "object",
                                    description: "Simplified targeting spec. Fields: geos (array of {name, radius?, type?} — cities, counties like 'Summit County, CO', states, ZIPs; resolved keys are returned in the dry run), " +
                                        "geo (single string like 'Denver, CO'), geo_radius (miles, default 25), " +
                                        "countries (array of country codes like ['US'] for broad reach), " +
                                        "age_min, age_max, interests (array of names), behaviors (array of names), " +
                                        "custom_audiences (array of IDs), excluded_audiences (array of IDs), " +
                                        "placements ('advantage_plus' or 'manual' — default: advantage_plus). " +
                                        "For manual placements, also provide publisher_platforms, facebook_positions, instagram_positions arrays. " +
                                        "Defaults added unless overridden here (or set to null to omit): locales [6] (English US), targeting_relaxation_types {lookalike: 0, custom_audience: 0}, " +
                                        "targeting_automation {advantage_audience: 0}, and device_platforms ['mobile','desktop'] on manual placements. Other Meta targeting keys pass through as-is.",
                                    properties: {
                                        geos: {
                                            type: "array",
                                            description: "Multiple locations, each resolved via Meta's location search to an exact key (no guessing — ambiguous or unmatched names fail validation with Meta's suggestions). " +
                                                "Include the state to disambiguate. Counties resolve to Meta medium_geo_area keys. Takes precedence over geo/geo_raw/countries.",
                                            items: {
                                                type: "object",
                                                properties: {
                                                    name:   { type: "string", description: "e.g. 'Frisco, CO', 'Summit County, CO', 'Colorado', '80443'" },
                                                    radius: { type: "number", description: "Miles around a city (10-50, default 25). Ignored for counties/regions/ZIPs." },
                                                    type:   { type: "string", enum: ["city", "county", "region", "state", "zip", "dma", "neighborhood", "subcity", "country"], description: "Optional: restrict the search to one location type." },
                                                },
                                                required: ["name"],
                                            },
                                        },
                                        geo:          { type: "string", description: "Location name to target (e.g. 'Denver, CO', 'Miami, FL')" },
                                        geo_radius:   { type: "number", description: "Radius in miles around geo location (default: 25)" },
                                        countries:    { type: "array", items: { type: "string" }, description: "Country codes for country-level targeting (e.g. ['US', 'CA', 'GB']). Use instead of geo for broad reach." },
                                        geo_raw:      { description: "Raw geo_locations spec — pass an object like {regions: [{key: '3852'}]} or {countries: ['US']}. Set directly as targeting.geo_locations." },
                                        age_min:      { type: "number", description: "Minimum age (default: 18)" },
                                        age_max:      { type: "number", description: "Maximum age (default: 65)" },
                                        genders:      { type: "array", items: { type: "integer", enum: [1, 2] }, description: "1 = men, 2 = women. Omit for all. Not allowed with EMPLOYMENT/HOUSING/CREDIT." },
                                        interests:    { type: "array", items: { type: "string" }, description: "Interest names — resolved to IDs via search" },
                                        behaviors:    { type: "array", items: { type: "string" }, description: "Behavior names — resolved to IDs via search" },
                                        custom_audiences:  { type: "array", items: { type: "string" }, description: "Custom audience IDs for targeting" },
                                        excluded_audiences:{ type: "array", items: { type: "string" }, description: "Custom audience IDs to exclude" },
                                        excluded_interests:{ type: "array", items: { type: "string" }, description: "Interest names to exclude (detailed-targeting exclusion). Not allowed with EMPLOYMENT/HOUSING/CREDIT." },
                                        placements:        { type: "string", enum: ["advantage_plus", "manual"], description: "Placement strategy (default: advantage_plus)" },
                                        publisher_platforms:  { type: "array", items: { type: "string" }, description: "For manual placements: ['facebook', 'instagram']" },
                                        facebook_positions:  { type: "array", items: { type: "string" }, description: "For manual placements: ['feed', 'story', 'reels', etc.]" },
                                        instagram_positions: { type: "array", items: { type: "string" }, description: "For manual placements: ['stream', 'story', 'reels', 'explore']" },
                                    },
                                },
                                targeting_raw: {
                                    type: "object",
                                    description: "Raw Meta targeting spec merged verbatim over the spec built from `targeting` (keys here win; null removes a key). " +
                                        "Use for fields the simplified object doesn't model (family_statuses, income, education_statuses, work_positions, flexible_spec with IDs) " +
                                        "or to copy an existing ad set's targeting as-is. House defaults (locales [6], targeting_relaxation_types off, " +
                                        "advantage_audience 0, device_platforms mobile+desktop on manual placements) still fill any keys it leaves out.",
                                },
                                promoted_object: { type: "object", description: "Required for OFFSITE_CONVERSIONS. Standard pixel event: {pixel_id: '123', custom_event_type: 'LEAD'}. Custom conversion: pass {custom_conversion_id: '456'} alone — Meta rejects it combined with pixel_id (subcode 1885014); the conversion already belongs to its pixel." },
                                destination_type: { type: "string", enum: ["WEBSITE", "ON_AD", "MESSENGER", "WHATSAPP", "INSTAGRAM_DIRECT", "PHONE_CALL", "APP", "UNDEFINED"], description: "Where the conversion happens (Meta's 'conversion location'). E.g. WEBSITE for pixel conversions in an OUTCOME_LEADS campaign, ON_AD for instant forms. Omit to let Meta default." },
                                start_time: { type: "string", description: "ISO 8601 start time (optional)" },
                                end_time:   { type: "string", description: "ISO 8601 end time (optional)" },
                                ads: {
                                    type: "array",
                                    description: "Ads to create inside this ad set",
                                    items: {
                                        type: "object",
                                        properties: {
                                            name:         { type: "string", description: "Ad name" },
                                            primary_text: { type: "string", description: "Main ad body text" },
                                            headline:     { type: "string", description: "Headline shown below creative" },
                                            description:  { type: "string", description: "Short description / link description" },
                                            cta: {
                                                type: "string",
                                                enum: ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "APPLY_NOW", "BUY_TICKETS", "BOOK_NOW", "BOOK_TRAVEL", "CONTACT_US", "GET_OFFER", "NO_BUTTON"],
                                                description: "Call-to-action button (default: LEARN_MORE)",
                                            },
                                            url:        { type: "string", description: "Destination URL" },
                                            image_hash: { type: "string", description: "Image hash from Media Library (use list_meta_media to find). For video ads, used as the thumbnail — if omitted, the video's auto-generated thumbnail is fetched." },
                                            video_id:   { type: "string", description: "Video ID from Media Library (use list_meta_media to find)" },
                                            object_story_id: { type: "string", description: "Existing Page post ID (PAGE_ID_POST_ID) to promote as an ad. When set, primary_text/headline/url are not needed." },
                                            creative_id: { type: "string", description: "Existing creative ID to reuse. When set, no new creative is created — the ad references this creative directly." },
                                            asset_feed_spec: {
                                                type: "object",
                                                description: "Dynamic creative / flexible format assets. Required when the ad set has is_dynamic_creative. " +
                                                    "Replaces image_hash/video_id/primary_text/headline/description on this ad. Text is sent byte-for-byte (never trimmed or truncated); over-length copy only produces a warning.",
                                                properties: {
                                                    images:       { type: "array", items: { type: "string" }, description: "Image hashes (max 10)" },
                                                    videos:       { type: "array", items: { type: "string" }, description: "Video IDs (max 10)" },
                                                    bodies:       { type: "array", items: { type: "string" }, description: "Primary texts (max 5)" },
                                                    titles:       { type: "array", items: { type: "string" }, description: "Headlines (max 5)" },
                                                    descriptions: { type: "array", items: { type: "string" }, description: "Link descriptions (max 5)" },
                                                    link_urls:    { type: "array", items: { type: "string" }, description: "Destination URLs (usually one). Defaults to the ad's url." },
                                                    call_to_action_types: { type: "array", items: { type: "string", enum: ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "APPLY_NOW", "BUY_TICKETS", "BOOK_NOW", "BOOK_TRAVEL", "CONTACT_US", "GET_OFFER", "GET_QUOTE", "SUBSCRIBE", "DOWNLOAD", "ORDER_NOW", "NO_BUTTON"] }, description: "CTA buttons (max 5). Defaults to the ad's cta." },
                                                    ad_formats:   { type: "array", items: { type: "string", enum: metaBuild.AD_FORMATS }, description: "Default: SINGLE_IMAGE for images, SINGLE_VIDEO for videos, AUTOMATIC_FORMAT for both." },
                                                },
                                            },
                                            placement_videos: {
                                                type: "array", minItems: 1, maxItems: 8,
                                                description: "Placement-customized video: show a different video per placement group (e.g. 4:5 for feeds, 9:16 for Stories/Reels). " +
                                                    "Requires video_id (used for any placement not listed here), primary_text, headline and url; copy is sent byte-for-byte. Each placement may appear once. Not allowed with is_dynamic_creative, asset_feed_spec, carousel_cards, object_story_id or creative_id.",
                                                items: {
                                                    type: "object",
                                                    properties: {
                                                        video_id:   { type: "string", pattern: "^[0-9]+$" },
                                                        placements: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: require('./src/meta-placement-videos').VIDEO_PLACEMENT_KEYS } },
                                                        image_hash: { type: "string", description: "Optional thumbnail; defaults to the video's auto-generated thumbnail." },
                                                    },
                                                    required: ["video_id", "placements"],
                                                },
                                            },
                                            carousel_cards: {
                                                type: "array", minItems: 2, maxItems: 10,
                                                description: "Carousel (multi-image) ad: one card per image. Uses the ad's primary_text, headline, description, cta and url unless a card overrides headline/description/cta/url. Not allowed with image_hash, video_id, asset_feed_spec, object_story_id, creative_id or placement_videos.",
                                                items: {
                                                    type: "object",
                                                    properties: {
                                                        image_hash:  { type: "string", description: "Image hash from the Media Library" },
                                                        headline:    { type: "string" },
                                                        description: { type: "string" },
                                                        cta:         { type: "string", enum: ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "APPLY_NOW", "BUY_TICKETS", "BOOK_NOW", "BOOK_TRAVEL", "CONTACT_US", "GET_OFFER", "NO_BUTTON"] },
                                                        url:         { type: "string" },
                                                    },
                                                    required: ["image_hash"],
                                                },
                                            },
                                            url_tags: { type: "string", description: "UTM query string appended to the destination URL, e.g. 'utm_source=facebook&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}'. Falls back to the ad set's url_tags, then a default with {{campaign.name}}/{{adset.name}}/{{ad.name}}/{{placement}} macros." },
                                        },
                                        required: ["name"],
                                    },
                                },
                            },
                            required: ["name"],
                        },
                    },
                    confirm: { type: "boolean", description: "Set true to create. Omit for dry-run preview." },
                },
                required: ["account_name", "ad_sets"],
            },
        },
        {
            name: "prepare_meta_placement_images",
            description: "Resize a single-image creative into separate images for individual placements, upload them and prepare an unattached placement-customized creative. Defaults to contain (preserve full artwork with padding), with optional cover cropping, background color and safe-area padding. Dry run by default. Confirm creates media/creative only; preview before attaching with update_meta_object. Supports unpublished single-image link creatives with headline and primary text; rejects existing-post, video, carousel and existing placement-asset creatives. Unspecified placements retain the original image; image_auto_crop is opted out. Partial uploads are returned for reconciliation.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string" },
                    creative_id: { type: "string", pattern: "^[0-9]+$" },
                    variants: { type: "array", minItems: 1, maxItems: 6, items: {
                        type: "object", properties: {
                            image_hash: { type: "string", pattern: "^[a-fA-F0-9]{32}$", description: "Reuse an existing account image of these exact dimensions instead of uploading again; useful for reconciliation." },
                            width: { type: "integer", minimum: 100, maximum: 4096 },
                            height: { type: "integer", minimum: 100, maximum: 4096 },
                            placements: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: Object.keys(require('./src/meta-placement-images').PLACEMENTS) } },
                            fit: { type: "string", enum: ["contain", "cover"], description: "contain preserves all content; cover crops from the center." },
                            background: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
                            padding: { type: "integer", minimum: 0, description: "Inset all artwork by this many output pixels on every edge." }
                        }, required: ["width", "height", "placements"]
                    } },
                    cta: { type: "string", enum: require('./src/meta-placement-images').CTA_OVERRIDES, description: "Override the source creative's CTA in the placement creative. Use BOOK_TRAVEL when the source uses BOOK_NOW on a Sales campaign — Meta rejects BOOK_NOW in placement asset feeds there." },
                    confirm: { type: "boolean" }
                }, required: ["account_name", "creative_id", "variants"]
            }
        },
        {
            name: "prepare_meta_placement_videos",
            description: "Prepare an unattached placement-customized VIDEO creative from a single-video creative: assign a different video to each group of placements (e.g. 4:5 for feeds, 9:16 for Stories/Reels). " +
                "Copies the source's primary text, headline, description, CTA, link and url_tags byte-for-byte (over-length copy only warns). Placements no variant covers fall back to the source video via a default rule. " +
                "Dry run by default: checks every video exists (ad account library, then direct lookup for Business Manager/shared videos), is ready (not processing), and that no placement is assigned twice; reports each video's dimensions/aspect ratio. " +
                "confirm=true uploads auto-generated thumbnails where no image_hash is given, then creates the creative. Never attaches it — preview with preview_meta_ad, then attach with update_meta_object (level=ad, updates: {creative: {creative_id}}).",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    creative_id: { type: "string", pattern: "^[0-9]+$", description: "Source single-video creative to copy text, CTA, link and url_tags from" },
                    variants: { type: "array", minItems: 1, maxItems: 8, items: {
                        type: "object", properties: {
                            video_id: { type: "string", pattern: "^[0-9]+$", description: "Video to show in these placements" },
                            placements: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: require('./src/meta-placement-videos').VIDEO_PLACEMENT_KEYS } },
                            image_hash: { type: "string", pattern: "^[a-fA-F0-9]{32}$", description: "Optional thumbnail image hash from this account. If omitted, the video's auto-generated thumbnail is uploaded on confirm (the source video reuses the source creative's thumbnail)." },
                        }, required: ["video_id", "placements"]
                    } },
                    confirm: { type: "boolean", description: "Set true to upload thumbnails and create the unattached creative. Omit for dry run." }
                }, required: ["account_name", "creative_id", "variants"]
            }
        },
        {
            name: "prepare_meta_image_enhancements",
            description: "Prepare a replacement single-image creative with selected Meta image enhancements. Dry run by default; confirm=true creates an unattached creative, never changes a live ad. Preserves source copy and existing enhancement settings. Preview the returned creative_id with preview_meta_ad, then attach using update_meta_object. Existing-post, video, carousel and placement-asset creatives are rejected rather than flattened. Missing settings mean unspecified, not disabled. Meta eligibility and rendered results vary.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string" },
                    creative_id: { type: "string", pattern: "^[0-9]+$" },
                    enhancements: {
                        type: "object", minProperties: 1,
                        properties: {
                            image_auto_crop: { type: "string", enum: ["OPT_IN", "OPT_OUT"] },
                            image_touchups: { type: "string", enum: ["OPT_IN", "OPT_OUT"] },
                            image_uncrop: { type: "string", enum: ["OPT_IN", "OPT_OUT"] },
                            image_brightness_and_contrast: { type: "string", enum: ["OPT_IN", "OPT_OUT"] }
                        }
                    },
                    confirm: { type: "boolean" }
                },
                required: ["account_name", "creative_id", "enhancements"]
            }
        },
        {
            name: "preview_meta_ad",
            description: "Generate a preview of a Meta ad by ad ID, creative ID, or creative spec. Returns an iframe HTML preview valid for 24 hours; with ad_id also returns shareable_link (fb.me link for clients).",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    ad_id:        { type: "string", description: "Existing ad ID to preview" },
                    creative_id:  { type: "string", description: "Existing creative ID to preview" },
                    ad_format: {
                        type: "string",
                        enum: ["DESKTOP_FEED_STANDARD", "MOBILE_FEED_STANDARD", "RIGHT_COLUMN_STANDARD", "INSTAGRAM_STANDARD", "INSTAGRAM_STORY", "FACEBOOK_STORY_MOBILE", "FACEBOOK_REELS_MOBILE"],
                        description: "Ad format / placement to preview (default: DESKTOP_FEED_STANDARD)",
                    },
                },
                required: ["account_name"],
            },
        },
        {
            name: "subscribe_meta_webhooks",
            description: "Subscribe the Meta app to ad_account webhook fields (effective_status, subscriptions, creative_fatigue, ad_recommendations, in_process_ad_objects, with_issues_ad_objects). " +
                "Requires META_APP_ID and META_APP_SECRET env vars. This is a one-time setup call that registers the callback URL and fields with Meta.",
            inputSchema: {
                type: "object",
                properties: {
                    callback_url:  { type: "string", description: "HTTPS callback URL to receive webhook POSTs" },
                    verify_token:  { type: "string", description: "A secret string your endpoint checks against hub.verify_token during verification" },
                    fields:        {
                        type: "array",
                        items: { type: "string", enum: ["effective_status", "subscriptions", "creative_fatigue", "ad_recommendations", "in_process_ad_objects", "with_issues_ad_objects"] },
                        description: "Webhook fields to subscribe to. Defaults to all six if omitted.",
                    },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                },
                required: ["callback_url", "verify_token"],
            },
        },
        {
            name: "connect_meta_webhooks",
            description: "Connect a Meta ad account to receive webhook events from the subscribed app. " +
                "Run subscribe_meta_webhooks first to register fields, then this tool for each account.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    confirm: { type: "boolean", description: "Set true to connect. Omit for dry-run preview." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "list_meta_subscriptions",
            description: "List event subscriptions on a Meta ad account (the per-account subscriptions endpoint for granular alerts like spend thresholds, new objects, metric milestones).",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "create_meta_subscription",
            description: "Create a subscription on a Meta ad account to receive granular webhook alerts. " +
                "Event types: OBJECT_CREATED (new campaign/adset/ad), OBJECT_UPDATED (metadata field changed), " +
                "INSIGHTS_UPDATED (metric crosses a threshold), INSIGHTS_MILESTONE_REACHED (metric hits a milestone). " +
                "Amounts (budgets, spend, bids) are in cents.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    event_type: {
                        type: "string",
                        enum: ["OBJECT_CREATED", "OBJECT_UPDATED", "INSIGHTS_UPDATED", "INSIGHTS_MILESTONE_REACHED"],
                        description: "What the subscription listens for",
                    },
                    filters: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                field:    { type: "string", description: "Condition field (e.g. entity_type, objective)" },
                                value:    { type: "string", description: "Value to compare against" },
                                operator: { type: "string", description: "Comparison operator (EQUAL, GREATER_THAN, LESS_THAN, IN_RANGE, NOT_IN_RANGE, IN, NOT_IN, CONTAIN, NOT_CONTAIN, ANY, ALL, NONE)" },
                            },
                            required: ["field", "value", "operator"],
                        },
                        description: "Filter conditions (up to 20). Use entity_type to scope to CAMPAIGN, ADSET, or AD.",
                    },
                    field:    { type: "string", description: "Metric or attribute to watch (required for OBJECT_UPDATED, INSIGHTS_UPDATED, INSIGHTS_MILESTONE_REACHED). E.g. spent, cpc, daily_budget, name." },
                    value:    { type: "string", description: "Threshold value (required for INSIGHTS_UPDATED and INSIGHTS_MILESTONE_REACHED). Amounts in cents." },
                    operator: { type: "string", description: "Comparison operator for the field/value (required for INSIGHTS_UPDATED and INSIGHTS_MILESTONE_REACHED). E.g. GREATER_THAN, LESS_THAN, EQUAL, IN_RANGE, NOT_IN_RANGE." },
                    confirm:  { type: "boolean", description: "Set true to create. Omit for dry-run preview." },
                },
                required: ["account_name", "event_type", "filters"],
            },
        },
        {
            name: "update_meta_subscription",
            description: "Enable or disable a Meta ad account subscription without deleting it.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:    { type: "string", description: "Meta account name (partial match ok)" },
                    subscription_id: { type: "string", description: "Subscription ID to update" },
                    status:          { type: "string", enum: ["ENABLED", "DISABLED"], description: "New status" },
                    confirm:         { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                },
                required: ["account_name", "subscription_id", "status"],
            },
        },
        {
            name: "delete_meta_subscription",
            description: "Delete a Meta ad account subscription permanently.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name:    { type: "string", description: "Meta account name (partial match ok)" },
                    subscription_id: { type: "string", description: "Subscription ID to delete" },
                    confirm:         { type: "boolean", description: "Set true to delete. Omit for dry-run preview." },
                },
                required: ["account_name", "subscription_id"],
            },
        },
        {
            name: "create_meta_audience",
            description: "Create a Meta audience: customer file, lookalike, or rule-based (website, Page/Instagram engagers, video viewers). " +
                "type=custom: empty customer-file audience for uploads via manage_meta_audience_users. " +
                "type=lookalike: from a seed custom audience, campaign conversions, or page fans. " +
                "type=website: pixel_id + optional events (e.g. ['AddToCart'], ['Purchase']; omit for all visitors), retention_days 1-180 (default 30). " +
                "type=page_engagement: page_id, everyone who engaged with the Facebook Page, retention_days 1-365 (default 365). " +
                "type=instagram_engagement: instagram_account_id, everyone who engaged with the IG business account, retention_days 1-365 (default 365). " +
                "type=video: video_ids, or campaign_id for every video in that campaign's ads; video_threshold 3s|thruplay|50_percent|95_percent (default 3s); retention_days 1-365 (default 365). " +
                "Rule-based audiences are prefilled with past activity (prefill=true). " +
                "Dry run by default (shows the rule JSON) — set confirm=true to create.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    type: { type: "string", enum: ["custom", "lookalike", "website", "page_engagement", "instagram_engagement", "video"], description: "Audience type to create" },
                    name: { type: "string", description: "Audience name" },
                    description: { type: "string", description: "Audience description (custom and rule-based types)" },
                    customer_file_source: {
                        type: "string",
                        enum: ["USER_PROVIDED_ONLY", "PARTNER_PROVIDED_ONLY", "BOTH_USER_AND_PARTNER_PROVIDED"],
                        description: "Source of customer data (custom only, default: USER_PROVIDED_ONLY)",
                    },
                    seed_audience_id: { type: "string", description: "Lookalike: seed custom audience ID (min 100 members)" },
                    country: { type: "string", description: "Lookalike: country code for the lookalike (e.g. 'US')" },
                    countries: { type: "array", items: { type: "string" }, description: "Lookalike: multiple country codes for multi-country lookalike" },
                    ratio: { type: "number", description: "Lookalike: audience size ratio 0.01-0.20 (e.g. 0.01 = top 1%, 0.05 = top 5%)" },
                    starting_ratio: { type: "number", description: "Lookalike: starting ratio for banded lookalike (must be < ratio)" },
                    lookalike_type: { type: "string", enum: ["similarity", "reach"], description: "Lookalike: 'similarity' (top 1%) or 'reach' (top 5%). Alternative to ratio." },
                    page_id: { type: "string", description: "Facebook Page ID — lookalike from page fans, or the Page for type=page_engagement" },
                    campaign_id: { type: "string", description: "Campaign ID — lookalike from campaign conversions, or for type=video: use every video in this campaign's ads" },
                    pixel_id: { type: "string", description: "Website: Meta pixel ID (must belong to the account)" },
                    events: { type: "array", items: { type: "string" }, description: "Website: pixel events to match, OR'd (e.g. PageView, ViewContent, AddToCart, Purchase, Lead). Omit for all website visitors." },
                    instagram_account_id: { type: "string", description: "Instagram engagement: Instagram business account ID" },
                    video_ids: { type: "array", items: { type: "string" }, description: "Video: Meta video IDs. Alternative to campaign_id (both may be given; IDs are merged)." },
                    video_threshold: { type: "string", enum: ["3s", "thruplay", "50_percent", "95_percent"], description: "Video: minimum view (default 3s). thruplay = 15s view or completion." },
                    retention_days: { type: "integer", description: "Rule-based: days people stay in the audience. Website max 180 (default 30); Page/IG/video max 365 (default 365)." },
                    prefill: { type: "boolean", description: "Rule-based: include past activity (default true)" },
                    confirm: { type: "boolean", description: "Set true to create. Omit for dry-run preview." },
                },
                required: ["account_name", "type", "name"],
            },
        },
        {
            name: "manage_meta_audience_users",
            description: "Add, remove, or replace users in a Meta custom audience. " +
                "Accepts hashed (SHA256) or unhashed email/phone data — unhashed data is hashed client-side before upload. " +
                "For replace: atomically swaps all users (no learning phase reset). " +
                "Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    audience_id: { type: "string", description: "Custom audience ID to modify" },
                    action: { type: "string", enum: ["add", "remove", "replace"], description: "Action to perform" },
                    schema: {
                        type: "array",
                        items: { type: "string", enum: ["EMAIL", "PHONE", "FN", "LN", "GEN", "DOBY", "DOBM", "DOBD", "ST", "CT", "ZIP", "COUNTRY", "MADID", "EXTERN_ID"] },
                        description: "Data schema — column types in order. E.g. ['EMAIL'] or ['EMAIL', 'PHONE', 'FN', 'LN']",
                    },
                    data: {
                        type: "array",
                        description: "Array of user records. Each record is an array matching the schema order. E.g. [['user@example.com'], ['other@example.com']]",
                        items: { type: "array", items: { type: "string" } },
                    },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                },
                required: ["account_name", "audience_id", "action", "schema", "data"],
            },
        },
        {
            name: "get_meta_reach_estimate",
            description: "Estimate audience size AND forecast monthly outcomes by budget for a Meta targeting spec — use for pitches and budget sizing. " +
                "Accepts local geos (cities + radius, ZIPs, counties, DMAs, states). Returns Meta's audience range plus a modeled " +
                "budget curve (impressions, reach, frequency, link clicks, results low/mid/high, saturation) at each daily budget. " +
                "Meta's own delivery_estimate curve is empty via API, so the curve is modeled from Meta audience size + CPM/CTR/cost-per-result " +
                "benchmarks from our Meta accounts' recent campaigns with the matching objective. Set forecast=false for audience size only.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account to run the estimate under (partial match ok). Any account works for prospects." },
                    geos: {
                        type: "array",
                        description: "Local locations, resolved via Meta location search to exact keys (ambiguous/unmatched names error with suggestions). Include the state. Takes precedence over countries.",
                        items: {
                            type: "object",
                            properties: {
                                name:   { type: "string", description: "e.g. 'Frisco, CO', 'Summit County, CO', 'Colorado', '80443'" },
                                radius: { type: "number", description: "Miles around a city (10-50, default 25). Ignored for non-cities." },
                                type:   { type: "string", enum: ["city", "county", "region", "state", "zip", "dma", "neighborhood", "subcity", "country"], description: "Optional: restrict the search to one location type." },
                            },
                            required: ["name"],
                        },
                    },
                    countries: { type: "array", items: { type: "string" }, description: "Country codes (e.g. ['US']) — used when geos is omitted." },
                    age_min: { type: "number", description: "Minimum age (default: 18)" },
                    age_max: { type: "number", description: "Maximum age (default: 65)" },
                    genders: { type: "array", items: { type: "number" }, description: "1=male, 2=female. Omit for all." },
                    interests: { type: "array", items: { type: "string" }, description: "Interest names (resolved to IDs)" },
                    behaviors: { type: "array", items: { type: "string" }, description: "Behavior names (resolved to IDs)" },
                    custom_audiences: { type: "array", items: { type: "string" }, description: "Custom audience IDs" },
                    excluded_audiences: { type: "array", items: { type: "string" }, description: "Excluded audience IDs" },
                    publisher_platforms: { type: "array", items: { type: "string" }, description: "e.g. ['facebook', 'instagram']" },
                    optimization_goal: {
                        type: "string",
                        enum: ["LEAD_GENERATION", "QUALITY_LEAD", "OFFSITE_CONVERSIONS", "VALUE", "LINK_CLICKS", "LANDING_PAGE_VIEWS", "REACH", "IMPRESSIONS", "AD_RECALL_LIFT", "THRUPLAY"],
                        description: "Ad set optimization goal (default LEAD_GENERATION). Picks the benchmark objective and what counts as a result.",
                    },
                    optimize_for: { type: "string", description: "Deprecated alias for optimization_goal." },
                    forecast: { type: "boolean", description: "Include the modeled budget curve (default true)." },
                    daily_budgets: { type: "array", items: { type: "number" }, description: "Daily budgets ($) to forecast. Default: 5,10,20,35,50,75,100,150,200." },
                    monthly_budgets: { type: "array", items: { type: "number" }, description: "Monthly budgets ($) to forecast — converted to daily (/30.4). Combined with daily_budgets." },
                    benchmark_accounts: { type: "array", items: { type: "string" }, description: "Meta account names to benchmark from (partial match). Default: all Meta accounts." },
                    benchmark_days: { type: "number", description: "Lookback for benchmarks, in days (default 90, max 365). Split into 30-day samples per campaign." },
                    benchmark_objective: { type: "string", description: "Override the campaign objective benchmarked (e.g. 'OUTCOME_LEADS', 'OUTCOME_TRAFFIC')." },
                    result_action_type: { type: "string", description: "Override what counts as a result with a raw Meta action_type (e.g. 'offsite_conversion.fb_pixel_custom')." },
                    min_sample_spend: { type: "number", description: "Min spend ($) for a campaign-month to count as a benchmark sample (default 50)." },
                    cpm: { type: "number", description: "Override CPM ($) instead of benchmarks." },
                    ctr: { type: "number", description: "Override link CTR as a fraction (0.012 = 1.2%)." },
                    cvr: { type: "number", description: "Override click→result conversion rate as a fraction (0.05 = 5%)." },
                    cost_per_result: { type: "number", description: "Override cost per result ($) — replaces the CTR×CVR result model." },
                    reachable_share: { type: "number", description: "Share of Meta's audience estimate actually reachable in a month (default 0.5)." },
                    frequency_floor: { type: "number", description: "Override the baseline 30-day frequency (default: benchmark median)." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "manage_meta_ad_rules",
            description: "Create, list, read, update, delete, preview, or execute automated ad rules on a Meta account. " +
                "Rules can automatically pause/unpause ads, change budgets/bids, send notifications, or rotate creatives " +
                "based on performance metrics or metadata changes. " +
                "Dry run by default for create/update/delete/execute — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    action: {
                        type: "string",
                        enum: ["list", "read", "create", "update", "delete", "preview", "execute", "history"],
                        description: "Action to perform (default: list)",
                    },
                    rule_id: { type: "string", description: "Rule ID — required for read/update/delete/preview/execute/history" },
                    name: { type: "string", description: "Rule name (for create/update)" },
                    evaluation_spec: {
                        type: "object",
                        description: "Evaluation spec — defines what triggers the rule. Must include evaluation_type ('SCHEDULE' or 'TRIGGER'), " +
                            "filters array, and optionally trigger object. See Meta ad rules docs for filter fields and operators.",
                    },
                    execution_spec: {
                        type: "object",
                        description: "Execution spec — defines what action to take. Must include execution_type " +
                            "('NOTIFICATION', 'PAUSE', 'UNPAUSE', 'CHANGE_BUDGET', 'CHANGE_BID', 'ROTATE', 'REBALANCE_BUDGET'). " +
                            "Optionally includes execution_options array for user_ids, change_spec, etc.",
                    },
                    schedule_spec: {
                        type: "object",
                        description: "Schedule spec for scheduled rules. Type: 'DAILY', 'HOURLY', 'SEMI_HOURLY', or 'CUSTOM'. " +
                            "CUSTOM requires schedule array with start_minute, end_minute, days.",
                    },
                    status: { type: "string", enum: ["ENABLED", "DISABLED"], description: "Rule status (for create/update)" },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                },
                required: ["account_name", "action"],
            },
        },
        {
            name: "get_meta_pixel_health",
            description: "Check whether a Meta ad account's pixel(s) are firing — reads the pixel itself, not ad insights, so it works " +
                "even when no ads are running. Returns each pixel's last_fired_time and status (ACTIVE <24h, STALE 24-72h, SILENT >72h, " +
                "NEVER_FIRED, UNAVAILABLE), plus event counts (PageView, Lead, etc.) per UTC day over the window. Events that fired " +
                "earlier in the window but not in the last 48h are flagged GONE_SILENT.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (exact, or a partial that matches one account)" },
                    pixel_id: { type: "string", pattern: "^[0-9]+$", description: "Only this pixel (must belong to the account). Omit for all of the account's pixels." },
                    days: { type: "integer", minimum: 1, maximum: 28, description: "UTC days of event counts, including today (default 7)." },
                },
                required: ["account_name"],
            },
        },
        {
            name: "get_meta_ad_issues",
            description: "Find Meta ads with delivery issues — disapproved, in review, or with policy violations. " +
                "Checks effective_status, issues_info (delivery error code and summary) and ad_review_feedback " +
                "(policy rejections) for all ads in the account. Both are reported as null when Meta returns nothing, " +
                "which points at the ad set or campaign rather than the ad.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok). Omit to check all Meta accounts." },
                },
                required: [],
            },
        },
        {
            name: "retag_meta_ad",
            description: "Set or replace the UTM tracking (url_tags) on a live Meta ad. Meta freezes url_tags on a creative " +
                "once it is attached to an ad, so this rebuilds the creative with the new tracking and repoints the ad at the " +
                "copy — the same thing Ads Manager does behind its URL parameters field. Ad ID, ad set, targeting, budget and " +
                "delivery history are unchanged; learning is not reset. Dry run by default — set confirm=true to apply. " +
                "Refuses ads promoting an existing Page post (rebuilding would drop the post's engagement) and catalog creatives. " +
                "Warns when the destination URL already carries the same parameters, since Meta appends url_tags rather than merging.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    ad_id: { type: "string", description: "The ad to retag. Its current creative is used as the source." },
                    url_tags: { type: "string", description: "UTM query string, no leading '?'. Supports Meta macros, e.g. 'utm_source=Facebook&utm_medium=PPC&utm_campaign={{campaign.name}}&utm_content={{placement}}'." },
                    allow_duplicate_params: { type: "boolean", description: "Proceed even though the destination URL already carries parameters that url_tags also sets. Meta appends rather than merges, so the click URL will contain each one twice. Default false." },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                },
                required: ["account_name", "ad_id", "url_tags"],
            },
        },
        {
            name: "get_meta_insights",
            description: "Get Meta Ads performance broken down by segment — age, gender, country, region, placement, device, platform, or date. " +
                "Returns spend, impressions, clicks, CTR, CPC, and conversions per segment. " +
                "Similar to get_performance_breakdown but for Meta accounts.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    include_ad_id: { type: "boolean", description: "Include the stable ad ID for ad-level joins." },
                    include_conversions: { type: "boolean", description: "Request Meta conversion events including contact_website, separate from actions." },
                    breakdown: {
                        type: "string",
                        enum: ["none", "age", "gender", "country", "region", "publisher_platform", "platform_position", "device_platform", "impression_device"],
                        description: "Dimension to break down by, or none for unsplit rows",
                    },
                    date_preset: {
                        type: "string",
                        enum: ["today", "yesterday", "this_month", "last_month", "last_7d", "last_14d", "last_30d", "last_90d"],
                        description: "Date range preset (default: last_30d)",
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (use instead of date_preset for custom range)" },
                    end_date: { type: "string", description: "End date YYYY-MM-DD (use with start_date)" },
                    campaign_name: { type: "string", description: "Filter to campaigns matching this name (optional)" },
                    adset_name: { type: "string", description: "Filter to ad sets whose name contains this (optional)" },
                    attribution: {
                        type: "string",
                        enum: ["default", "click_7d", "click_1d", "view_1d", "click_7d_view_1d", "ad_set_setting"],
                        description: "Conversion attribution window for actions. default = Meta's 7d click + 1d view (includes view-through). click_7d = click-only, use to judge placements/retargeting. ad_set_setting = each ad set's own attribution setting.",
                    },
                    level: {
                        type: "string",
                        enum: ["account", "campaign", "adset", "ad"],
                        description: "Reporting level (default: account)",
                    },
                },
                required: ["account_name", "breakdown"],
            },
        },
        {
            name: "get_meta_billing",
            description: "Meta ad account billing lookup — what was charged to the card, when, and for which spend dates. " +
                "Returns payment method (e.g. Visa ····8324), unbilled balance, transactions with the date range each one covers, " +
                "daily spend, campaigns that spent in the range, and campaigns still ACTIVE. " +
                "Pass amount to check a mystery card charge: flags a matching transaction, or a run of spend days that sums to it " +
                "(Meta sweeps leftover spend on the monthly bill date, so a charge can land weeks after ads stop). " +
                "Works on accounts not in accounts.json: pass account_id, or an account_name the token can see.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok). Falls back to every ad account the token can access." },
                    account_id: { type: "string", description: "Ad account ID (act_123 or 123). Use instead of account_name." },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD (with end_date; default: last 90 days)" },
                    end_date: { type: "string", description: "End date YYYY-MM-DD (default: today)" },
                    amount: { type: "number", description: "Charge amount to look for, in dollars (e.g. 691.40)" },
                },
            },
        },
        {
            name: "get_meta_ad_performance",
            description: "Get ad-level performance metrics from Meta (Facebook/Instagram) — spend, clicks, CTR, CPC, CPM, reach, " +
                "link clicks, landing page views, purchases, post engagement, CPA, and ROAS for each ad. " +
                "Use to see which individual ads/creatives are performing well or poorly within an account.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    campaign_name: { type: "string", description: "Filter to ads within campaigns matching this substring (optional)" },
                    date_range: {
                        type: "string",
                        enum: ["THIS_MONTH", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_MONTH", "CUSTOM"],
                        description: "Date range preset (default: LAST_30_DAYS). Use CUSTOM with start_date/end_date.",
                    },
                    start_date: { type: "string", description: "Start date YYYY-MM-DD — required with date_range=CUSTOM" },
                    end_date: { type: "string", description: "End date YYYY-MM-DD — required with date_range=CUSTOM" },
                    sort_by: {
                        type: "string",
                        enum: ["spend", "ctr", "cpc", "purchases", "cpa"],
                        description: "Field to sort the ads array by, descending (default: spend)",
                    },
                    min_spend: { type: "number", description: "Only return ads with spend >= this value (default: 0, include all)" },
                },
                required: ["account_name"],
            },
        },
        {
            name: "update_meta_object",
            description: "Update properties on a Meta campaign, ad set, or ad — name, bid strategy, schedule, targeting, status, and more. " +
                "Supports any writable field on campaigns (name, status, daily_budget, lifetime_budget, bid_strategy, spend_cap), " +
                "ad sets (name, status, daily_budget, lifetime_budget, bid_amount, bid_strategy, targeting, start_time, end_time, optimization_goal, billing_event, pacing_type), " +
                "and ads (name, status, creative). To swap an ad's creative: level='ad', updates: {creative: {creative_id: '<id>'}} — the dry run shows the current vs new creative and warns if the ad is ACTIVE (a swap resets learning). " +
                "Dry run by default — set confirm=true to apply.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok)" },
                    object_id: { type: "string", description: "The campaign, ad set, or ad ID to update" },
                    level: { type: "string", enum: ["campaign", "adset", "ad"], description: "Object type being updated" },
                    updates: {
                        type: "object",
                        description: "Fields to update. Examples: {name: 'New Name'}, {daily_budget: 50} (dollars, converted to cents), " +
                            "{bid_strategy: 'COST_CAP', bid_amount: 10}, {status: 'ACTIVE'}, {end_time: '2024-12-31T23:59:59-0500'}. " +
                            "Budget values are in dollars and automatically converted to cents.",
                    },
                    confirm: { type: "boolean", description: "Set true to apply. Omit for dry-run preview." },
                    budget_confirmed: { type: "boolean", description: "Required when updating any budget field alongside confirm=true. Double-confirmation to prevent accidental budget changes." },
                },
                required: ["account_name", "object_id", "level", "updates"],
            },
        },
        {
            name: "manage_meta_leads",
            description: "List lead forms on a Facebook Page, retrieve leads from a form, or create a new Instant Form (lead gen form). " +
                "Use to check lead gen form setup, download lead data, or build on-platform lead capture.",
            inputSchema: {
                type: "object",
                properties: {
                    account_name: { type: "string", description: "Meta account name (partial match ok) — used to find the page_id" },
                    action: { type: "string", enum: ["list_forms", "get_leads", "create_form"], description: "Action to perform" },
                    form_id: { type: "string", description: "Lead form ID — required for get_leads" },
                    limit: { type: "number", description: "Max leads to return (default: 100)" },
                    form_name: { type: "string", description: "create_form: display name for the form" },
                    questions: {
                        type: "array",
                        description: "create_form: array of question objects. Prefill fields use {type:'FULL_NAME'|'EMAIL'|'PHONE'}. " +
                            "Custom questions use {type:'CUSTOM', key:'unique_key', label:'Question text', options:[{value:'Option 1'},{value:'Option 2'}]} for dropdowns, " +
                            "or omit options for free text.",
                        items: { type: "object" },
                    },
                    privacy_policy_url: { type: "string", description: "create_form: required URL to the privacy policy page" },
                    thank_you_page: {
                        type: "object",
                        description: "create_form: optional thank-you screen config {title, body, button_text, button_url}",
                    },
                    confirm: { type: "boolean", description: "Set true to create. Omit for dry-run preview." },
                },
                required: ["account_name", "action"],
            },
        },
    ],
    };
    if (!toolCatalog) toolCatalog = new Map(listedTools.tools.map(t => [t.name, decorateTool(t)]));
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...toolCatalog.values()] }));

    srv.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        const result = await handleToolCall(name, args || {});
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result, isError: result._meta.status === "error" };
    });

    return srv;
}

const server = makeServer();

// Shared across transports and processes. Prefer Postgres on Railway; otherwise
// keep state beside the persistent audit log (WRITE_STATE_DIR can override).
const writeStore = process.env.DATABASE_URL
    ? new PostgresWriteStore(() => require("./src/archive/db").getPool())
    : new FileWriteStore(process.env.WRITE_STATE_DIR || path.join(path.dirname(WRITE_LOG_FILE), ".mcp-write-state"));
let writeStorageReady = false;

async function handleToolCall(name, args = {}) {
    const context = { requestId: randomUUID(), started: Date.now(), controller: new AbortController() };
    return requestContext.run(context, async () => {
        let result, reservationKey, timer;
        try {
            validateArgs(toolCatalog.get(name), args);
            const work = (async () => {
                const { validateOwnership } = require("./src/mcp/ownership");
                const ownership = await validateOwnership(name, args, {
                    googleAccounts: GOOGLE_ACCOUNTS, metaAccounts: META_ACCOUNTS,
                    resolveAccount, metaGetAll, metaGet,
                });
                if (ownership?.error) throw fault(ownership.code || "TARGET_ACCOUNT_MISMATCH", ownership.error);
                context.controller.signal.throwIfAborted();
                if (args.confirm === true) {
                    const { key, payloadHash } = writeIdentity(name, args);
                    const reservation = await writeStore.reserve(key, payloadHash);
                    assertReserved(reservation);
                    reservationKey = key;
                    context.controller.signal.throwIfAborted();
                }
                return dispatchToolCall(name, args);
            })();
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = fault("TOOL_TIMEOUT", "Tool deadline exceeded. A confirmed write may have an unknown outcome; reconcile before retrying.");
                    context.controller.abort(error);
                    reject(error);
                }, TOOL_TIMEOUT_MS);
            });
            result = await Promise.race([work, deadline]);
        } catch (error) {
            result = { error: error.message, code: error.code || (error.name === "TimeoutError" ? "UPSTREAM_TIMEOUT" : "TOOL_ERROR") };
        } finally {
            clearTimeout(timer);
        }
        result = annotateResult(result, context);
        if (reservationKey) {
            try { await writeStore.finish(reservationKey, result._meta.status === "success" ? "completed" : "unknown"); }
            catch (error) {
                // A pending reservation remains fail-closed if finalization fails.
                result = annotateResult({ ...result, error: "WRITE_STATE_ERROR: Could not record the final outcome. Reconcile before retrying.", code: "WRITE_STATE_ERROR" }, context);
                console.error("[write-state] finalization failed", { code: error.code || "WRITE_STATE_ERROR" });
            }
        }
        if (args?.confirm === true) logWriteAction(name, args, result);
        return result;
    });
}

async function dispatchToolCall(name, args = {}) {

    const { today, yesterday, month_start, dom, pace_dom, dim } = getDateInfo();
    let result;

    if (name === "preview_change_batch") {
        result = await require("./src/change-review").review(args.changes, {
            mapLimit, validateBudgets, googleAccounts: GOOGLE_ACCOUNTS, metaAccounts: META_ACCOUNTS,
            async googleCampaigns(cid, info) {
                const { token, error } = await getGoogleAccessToken(cid);
                if (error) throw new Error(error);
                return listGoogleCampaignsAll(token, cid, info.mcc);
            },
            async metaObject(row, fields) {
                const { creative_id, ...updates } = row.proposed;
                if (creative_id) updates.creative = { creative_id };
                const check = await require("./src/mcp/ownership").validateOwnership("update_meta_object", {
                    account_name: row.account, level: row.level, object_id: row.object_id, updates,
                }, { metaAccounts: META_ACCOUNTS, resolveAccount, metaGetAll, metaGet });
                if (check?.error) throw new Error(check.error);
                if (check.account_id !== row.account_id) throw new Error("Account selection changed.");
                return metaGet(row.object_id, { fields: fields.join(",") });
            },
        });
    } else if (name === "get_google_pacing") {
        const { token, error } = await getGoogleAccessToken();
        if (error) return { content: [{ type: "text", text: JSON.stringify({ error: `Auth failed: ${error}` }) }] };
        const googlePacing = partitionSkipped(await buildGoogleRows(token, pace_dom, dim, today, month_start, yesterday));
        result = { date: today, spend_through: yesterday, day: dom, days_in_month: dim, platform: "Google Ads", accounts: googlePacing.active };
        if (googlePacing.skipped.length) result.skipped = googlePacing.skipped;

    } else if (name === "get_meta_pacing") {
        const metaPacing = partitionSkipped(await buildMetaRows(pace_dom, dim, today, month_start, yesterday));
        result = { date: today, spend_through: yesterday, day: dom, days_in_month: dim, platform: "Meta", accounts: metaPacing.active };
        if (metaPacing.skipped.length) result.skipped = metaPacing.skipped;

    } else if (name === "get_full_pacing") {
        const { token, error } = await getGoogleAccessToken();
        const [googleRows, metaRows, stackadaptRows, linkedinRows] = await Promise.all([
            error ? [{ error: `Auth failed: ${error}` }] : buildGoogleRows(token, pace_dom, dim, today, month_start, yesterday),
            buildMetaRows(pace_dom, dim, today, month_start, yesterday),
            Object.keys(STACKADAPT_ADVERTISERS).length ? buildStackAdaptRows(pace_dom, dim, today, month_start, yesterday) : null,
            Object.keys(LINKEDIN_ACCOUNTS).length ? buildLinkedInRows(pace_dom, dim, today, month_start, yesterday) : null,
        ]);
        const g = partitionSkipped(googleRows);
        const m = partitionSkipped(metaRows);
        result = { date: today, spend_through: yesterday, day: dom, days_in_month: dim, google: g.active, meta: m.active };
        result.tracked_accounts = {
            google: Object.keys(GOOGLE_ACCOUNTS).length, meta: Object.keys(META_ACCOUNTS).length,
            linkedin: Object.keys(LINKEDIN_ACCOUNTS).length, stackadapt: Object.keys(STACKADAPT_ADVERTISERS).length,
        };
        if (stackadaptRows) result.stackadapt = stackadaptRows;
        if (linkedinRows) result.linkedin = linkedinRows;
        const allSkipped = [...g.skipped, ...m.skipped];
        if (allSkipped.length) result.skipped = allSkipped;

    } else if (name === "get_account_detail") {
        const search = args.account_name;
        const selection = selectDetailAccounts(search);
        if (selection.error) {
            result = { error: selection.error };
        } else if (!Object.keys(selection.selected).length) {
            result = { error: `No account found matching '${args.account_name}'` };
        } else {
            const selected = selection.selected;
            const results = [];
            const period = info => reportingPeriod(info, month_start, yesterday);

            // Reuse the same row builders used by the pacing tools. In
            // particular, a flight account is fetched over its flight window,
            // not MTD against the full-flight budget.
            if (selected.Meta) {
                const [id, info] = selected.Meta;
                try {
                    const row = await buildMetaRow(pace_dom, dim, today, month_start, yesterday, id, info);
                    results.push({ platform: "Meta", ...row, period: period(info) });
                } catch (error) {
                    results.push({ platform: "Meta", account: info.name, error: error.message || String(error), period: period(info) });
                }
            }
            if (selected.Google) {
                const [cid, info] = selected.Google;
                try {
                    const tokenResult = await getGoogleAccessToken(cid);
                    const row = tokenResult.error
                        ? { account: info.name, error: `Auth failed: ${tokenResult.error}` }
                        : await buildGoogleRow(tokenResult.token, pace_dom, dim, today, month_start, yesterday, cid, info);
                    results.push({ platform: "Google", ...row, period: period(info) });
                } catch (error) {
                    results.push({ platform: "Google", account: info.name, error: error.message || String(error), period: period(info) });
                }
            }

            if (selected.StackAdapt) {
                const [advId, info] = selected.StackAdapt;
                const { budget } = getEffectiveBudget(info, today);
                try {
                    if (info.flight_start && info.flight_end) {
                        const until = yesterday < info.flight_end ? yesterday : info.flight_end;
                        const { spend } = emptyWindow(info.flight_start, until) ? { spend: 0 }
                            : await fetchStackAdaptSpend(advId, info.flight_start, until);
                        results.push({ platform: "StackAdapt", account: info.name,
                            flight_spend: Math.round(spend * 100) / 100,
                            ...getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday),
                            period: period(info) });
                    } else {
                        const { spend } = emptyWindow(month_start, yesterday) ? { spend: 0 }
                            : await fetchStackAdaptSpend(advId, month_start, yesterday);
                        results.push({ platform: "StackAdapt", account: info.name,
                            mtd_spend: Math.round(spend * 100) / 100, budget,
                            ...getPacingLabel(spend, budget, pace_dom, dim), period: period(info) });
                    }
                } catch (e) { results.push({ platform: "StackAdapt", account: info.name, error: e.message, period: period(info) }); }
            }

            if (selected.LinkedIn) {
                const [acctId, info] = selected.LinkedIn;
                const { budget } = getEffectiveBudget(info, today);
                try {
                    if (info.flight_start && info.flight_end) {
                        const until = yesterday < info.flight_end ? yesterday : info.flight_end;
                        const { spend } = emptyWindow(info.flight_start, until) ? { spend: 0 }
                            : await fetchLinkedInMTD(acctId, info.flight_start, until);
                        results.push({ platform: "LinkedIn", account: info.name,
                            flight_spend: Math.round(spend * 100) / 100,
                            ...getFlightPacing(spend, budget, info.flight_start, info.flight_end, yesterday),
                            period: period(info) });
                    } else {
                        const { spend } = emptyWindow(month_start, yesterday) ? { spend: 0 }
                            : await fetchLinkedInMTD(acctId, month_start, yesterday);
                        results.push({ platform: "LinkedIn", account: info.name,
                            mtd_spend: Math.round(spend * 100) / 100, budget,
                            ...getPacingLabel(spend, budget, pace_dom, dim), period: period(info) });
                    }
                } catch (e) { results.push({ platform: "LinkedIn", account: info.name, error: e.message, period: period(info) }); }
            }

            result = { date: today, spend_through: yesterday, day: dom, days_in_month: dim, results };
        }

    } else if (name === "get_search_terms") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "THIS_MONTH";
        const startDate = args.start_date;
        const endDate   = args.end_date;
        const { match, error: matchError } = resolveAccount(GOOGLE_ACCOUNTS, search);
        if (!match) {
            result = { error: matchError };
        } else {
            const [cid, info] = match;
            const { token, error } = await getGoogleAccessToken(cid);
            if (error) { result = { error: `Auth failed: ${error}` }; }
            else {
                try {
                    const data = await fetchSearchTerms(token, cid, info.mcc, dateRange, startDate, endDate);
                    result = { account: info.name, date_range: dateRange, ...searchTermPage(data, args) };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "get_pmax_search_terms") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "THIS_MONTH";
        const startDate = args.start_date;
        const endDate   = args.end_date;
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error } = await getGoogleAccessToken(cid);
            if (error) { result = { error: `Auth failed: ${error}` }; }
            else {
                try {
                    const topN = clampTopN(args.top_n, 50);
                    result = { account: info.name, date_range: dateRange, top_n: topN, ...(await fetchPmaxSearchTermInsights(token, cid, info.mcc, dateRange, startDate, endDate, topN)) };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "list_campaigns") {
        const search   = (args.account_name || "").toLowerCase();
        const platform = args.platform || "google";
        result = { account: args.account_name };

        if (platform === "google" || platform === "both") {
            const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) { result.google_error = `No Google account matching '${args.account_name}'`; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result.google_error = authErr; }
                else {
                    try {
                        result.google = {
                            account: info.name,
                            // Stated explicitly: this window runs through today, while
                            // get_full_pacing stops at yesterday. Without the label the two
                            // reports silently disagree on the same account.
                            spend_through: getDateInfo().today,
                            spend_note: "mtd_spend_incl_today covers the 1st through today, including today's partial spend. get_full_pacing stops at yesterday, so its figures will be lower.",
                            campaigns: await listGoogleCampaignsFull(token, cid, info.mcc),
                        };
                    }
                    catch (e) { result.google_error = e.message; }
                }
            }
        }

        if (platform === "meta" || platform === "both") {
            const match = Object.entries(META_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) { result.meta_error = `No Meta account matching '${args.account_name}'`; }
            else {
                const [accountId, info] = match;
                try {
                    const campaigns = await getMetaCampaigns(accountId);
                    result.meta = { account: info.name, campaigns };
                } catch (e) { result.meta_error = e.message; }
            }
        }

    } else if (name === "keyword_research") {
        const search   = (args.account_name || "").toLowerCase();
        const seeds    = args.seed_keywords || [];
        const url      = args.url || null;
        const minVol   = args.min_volume   || 0;
        const maxCpc   = args.max_cpc      || null;
        const compFilt = args.competition  || null;
        const geoInput = args.geo_target   || null;

        if (!seeds.length && !url) {
            result = { error: "Provide at least one seed_keyword or a url." };
        } else {
            const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) { result = { error: `No Google account matching '${args.account_name}'` }; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        let geoConstant = null;
                        let geoScope = "national";
                        if (geoInput) {
                            geoConstant = await resolveGeoTarget(token, info.mcc, geoInput);
                            geoScope = geoInput.startsWith("geoTargetConstants/") ? geoConstant : geoInput;
                        }

                        let ideas = await callKeywordPlannerIdeas(token, cid, info.mcc, seeds, url, geoConstant);

                        // Apply filters
                        if (minVol)   ideas = ideas.filter(k => k.avg_monthly_searches >= minVol);
                        if (compFilt) ideas = ideas.filter(k => k.competition === compFilt);
                        if (maxCpc)   ideas = ideas.filter(k => !k.high_cpc || k.high_cpc <= maxCpc);

                        ideas.sort((a, b) => b.avg_monthly_searches - a.avg_monthly_searches);

                        // Group by cluster
                        const groups = clusterKeywords(ideas);
                        const grouped = Object.entries(groups).map(([theme, kws]) => ({
                            theme: theme.charAt(0).toUpperCase() + theme.slice(1),
                            keyword_count: kws.length,
                            total_monthly_volume: kws.reduce((s, k) => s + k.avg_monthly_searches, 0),
                            keywords: kws.slice(0, 20), // top 20 per group
                        })).sort((a, b) => b.total_monthly_volume - a.total_monthly_volume);

                        result = {
                            account: info.name,
                            geo_scope: geoScope,
                            source: url ? (seeds.length ? `seeds + ${url}` : url) : `seeds: ${seeds.join(", ")}`,
                            filters_applied: { min_volume: minVol || null, competition: compFilt, max_cpc: maxCpc },
                            total_ideas: ideas.length,
                            groups: grouped,
                        };
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "keyword_metrics") {
        const search    = (args.account_name || "").toLowerCase();
        const keywords  = (args.keywords || []).slice(0, 20);
        const showTrend = !!args.show_trend;
        const geoInput  = args.geo_target || null;

        if (!keywords.length) { result = { error: "Provide at least one keyword." }; }
        else {
            const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) { result = { error: `No Google account matching '${args.account_name}'` }; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        let geoConstant = null;
                        let geoScope = "national";
                        if (geoInput) {
                            geoConstant = await resolveGeoTarget(token, info.mcc, geoInput);
                            geoScope = geoInput.startsWith("geoTargetConstants/") ? geoConstant : geoInput;
                        }

                        const metrics = await fetchKeywordHistoricalMetrics(token, cid, info.mcc, keywords, showTrend, geoConstant);
                        metrics.sort((a, b) => b.avg_monthly_searches - a.avg_monthly_searches);
                        result = { account: info.name, geo_scope: geoScope, keyword_count: metrics.length, keywords: metrics };
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "build_campaign_plan") {
        const search    = (args.account_name || "").toLowerCase();
        const keywords  = (args.keywords || []).slice(0, 50);
        const campName  = args.campaign_name || "New Campaign";
        const dailyBudget = args.daily_budget || null;

        if (!keywords.length) { result = { error: "Provide at least one keyword." }; }
        else {
            const match = resolveAccount(GOOGLE_ACCOUNTS, search).match;
            if (!match) { result = { error: `No Google account matching '${args.account_name}'` }; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        // Fetch historical metrics for all keywords
                        const metrics = await fetchKeywordHistoricalMetrics(token, cid, info.mcc, keywords, false);

                        // Cluster into ad groups
                        const groups = clusterKeywords(metrics);
                        const adGroups = Object.entries(groups).map(([theme, kws]) => {
                            const planned = kws.map(kw => ({
                                keyword:      kw.keyword,
                                match_type:   recommendMatchType(kw),
                                monthly_searches: kw.avg_monthly_searches,
                                competition:  kw.competition,
                                cpc_range:    (kw.low_cpc && kw.high_cpc) ? `$${kw.low_cpc}–$${kw.high_cpc}` : (kw.high_cpc ? `~$${kw.high_cpc}` : "N/A"),
                                est_monthly_clicks: estimateMonthlyClicks(kw),
                                est_monthly_spend:  "$" + estimateMonthlyCost(kw).toFixed(2),
                            }));
                            const totalClicks = planned.reduce((s, k) => s + k.est_monthly_clicks, 0);
                            const totalSpend  = planned.reduce((s, k) => s + estimateMonthlyCost(metrics.find(m => m.keyword === k.keyword) || {}), 0);
                            return {
                                ad_group: theme.charAt(0).toUpperCase() + theme.slice(1),
                                keyword_count: planned.length,
                                total_monthly_volume: kws.reduce((s, k) => s + k.avg_monthly_searches, 0),
                                est_monthly_clicks: totalClicks,
                                est_monthly_spend: "$" + totalSpend.toFixed(2),
                                keywords: planned,
                            };
                        }).sort((a, b) => b.total_monthly_volume - a.total_monthly_volume);

                        // Overall totals
                        const totalMonthlySpend = adGroups.reduce((s, g) => s + parseFloat(g.est_monthly_spend.replace("$", "")), 0);
                        const totalMonthlyClicks = adGroups.reduce((s, g) => s + g.est_monthly_clicks, 0);
                        const suggestedNegatives = inferNegatives(metrics);

                        // Budget analysis
                        let budgetNote = null;
                        if (dailyBudget) {
                            const monthlyBudget = dailyBudget * 30.4;
                            const coverage = Math.round((monthlyBudget / totalMonthlySpend) * 100);
                            budgetNote = {
                                daily_budget: "$" + dailyBudget.toFixed(2),
                                monthly_budget: "$" + monthlyBudget.toFixed(2),
                                estimated_full_spend: "$" + totalMonthlySpend.toFixed(2),
                                budget_coverage: coverage + "% of estimated full spend",
                                note: coverage >= 100 ? "Budget likely sufficient to capture most traffic."
                                    : coverage >= 60  ? "Budget will capture ~" + coverage + "% of available traffic."
                                    : "Budget is tight — consider focusing on highest-intent ad groups first.",
                            };
                        }

                        result = {
                            campaign_name: campName,
                            account: info.name,
                            summary: {
                                ad_group_count: adGroups.length,
                                total_keywords: metrics.length,
                                est_monthly_clicks: totalMonthlyClicks,
                                est_monthly_spend: "$" + totalMonthlySpend.toFixed(2),
                            },
                            budget_analysis: budgetNote,
                            ad_groups: adGroups,
                            suggested_negatives: suggestedNegatives,
                            next_steps: [
                                "Review ad groups — merge any with fewer than 3 keywords",
                                "Confirm match types — EXACT for proven converters, PHRASE for intent variants",
                                "Write 3+ headlines and 2+ descriptions per ad group",
                                "Add negatives to prevent ad group cross-contamination",
                                "Set up conversion tracking before launch",
                            ],
                        };
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "pause_campaign" || name === "enable_campaign") {
        const campSearch = (args.campaign_name || "").toLowerCase();
        const platform  = args.platform || "google";
        const confirm   = args.confirm === true;
        const newStatus = name === "pause_campaign" ? "PAUSED" : "ENABLED";
        const metaStatus = name === "pause_campaign" ? "PAUSED" : "ACTIVE";

        if (platform === "google") {
            const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, args.account_name, { confirmed: args.confirm === true });
            if (!match) { result = { error: acctErr }; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                        const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                        const camp = campSel.item;
                        if (!camp) {
                            if (campSel.error) {
                                result = { error: campSel.error, candidates: campSel.candidates };
                            } else {
                                result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                            }
                        } else if (!confirm) {
                            result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, campaign: camp.name, current_status: camp.status, new_status: newStatus };
                        } else {
                            await updateGoogleCampaignStatus(token, cid, info.mcc, camp.resource_name, newStatus);
                            result = { success: true, account: info.name, campaign: camp.name, status: newStatus };
                        }
                    } catch (e) { result = { error: e.message }; }
                }
            }
        } else {
            // Meta
            const { match, error: acctErr } = resolveAccount(META_ACCOUNTS, args.account_name, { confirmed: args.confirm === true });
            if (!match) { result = { error: acctErr }; }
            else {
                const [accountId, info] = match;
                try {
                    const campaigns = await getMetaCampaigns(accountId);
                    const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                    const camp = campSel.item;
                    if (!camp) {
                        if (campSel.error) {
                            result = { error: campSel.error, candidates: campSel.candidates };
                        } else {
                            result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                        }
                    } else if (!confirm) {
                        result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, campaign: camp.name, current_status: camp.status, new_status: metaStatus };
                    } else {
                        await metaPost(camp.id, { status: metaStatus });
                        result = { success: true, account: info.name, campaign: camp.name, status: metaStatus };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "pause_ad_group" || name === "enable_ad_group") {
        const search     = (args.account_name || "").toLowerCase();
        const agSearch   = (args.ad_group_name || "").toLowerCase();
        const campSearch = args.campaign_name ? args.campaign_name.toLowerCase() : null;
        const confirm    = args.confirm === true;
        const newStatus  = name === "pause_ad_group" ? "PAUSED" : "ENABLED";

        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) { result = { error: matchErr }; }
        else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const adGroups = await listAdGroupsFull(token, cid, info.mcc, campSearch);
                    const matches = adGroups.filter(ag => ag.name.toLowerCase().includes(agSearch));
                    if (matches.length === 0) {
                        result = {
                            error: `No ad group matching '${args.ad_group_name}'` + (campSearch ? ` in campaigns matching '${args.campaign_name}'` : ""),
                            available: adGroups.map(ag => ({ name: ag.name, campaign: ag.campaign })),
                        };
                    } else if (matches.length > 1) {
                        result = {
                            error: `${matches.length} ad groups match '${args.ad_group_name}' — use a more specific ad_group_name or add campaign_name to disambiguate.`,
                            matches: matches.map(ag => ({ name: ag.name, campaign: ag.campaign, status: ag.status })),
                        };
                    } else {
                        const ag = matches[0];
                        if (!confirm) {
                            result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, campaign: ag.campaign, ad_group: ag.name, current_status: ag.status, new_status: newStatus };
                        } else {
                            await updateGoogleAdGroupStatus(token, cid, info.mcc, ag.ad_group_resource, newStatus);
                            result = { success: true, account: info.name, campaign: ag.campaign, ad_group: ag.name, status: newStatus };
                        }
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "pause_keyword" || name === "enable_keyword") {
        const kwSearch   = (args.keyword_text || "").toLowerCase().trim();
        const campSearch = args.campaign_name ? args.campaign_name.toLowerCase() : null;
        const agSearch   = args.ad_group_name ? args.ad_group_name.toLowerCase() : null;
        const matchType  = args.match_type ? args.match_type.toUpperCase() : null;
        const allMatches = !!args.all_matches;
        const confirm    = args.confirm === true;
        const newStatus  = name === "pause_keyword" ? "PAUSED" : "ENABLED";

        const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, args.account_name, { confirmed: args.confirm === true });
        if (!kwSearch) { result = { error: "keyword_text is required." }; }
        else if (!match) { result = { error: acctErr }; }
        else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const keywords = await listKeywordCriteria(token, cid, info.mcc, campSearch, agSearch);
                    let matches = keywords.filter(k => k.keyword.toLowerCase().includes(kwSearch));
                    const exact = matches.filter(k => k.keyword.toLowerCase() === kwSearch);
                    if (exact.length > 0) matches = exact;
                    if (matchType) matches = matches.filter(k => k.match_type === matchType);
                    // No point pausing already-paused keywords (or enabling enabled ones)
                    const actionable = matches.filter(k => k.status !== newStatus);

                    if (matches.length === 0) {
                        result = {
                            error: `No keyword matching '${args.keyword_text}'` +
                                   (campSearch ? ` in campaigns matching '${args.campaign_name}'` : "") +
                                   (agSearch ? ` in ad groups matching '${args.ad_group_name}'` : "") +
                                   (matchType ? ` with match type ${matchType}` : ""),
                        };
                    } else if (actionable.length === 0) {
                        result = { message: `All ${matches.length} matching keyword(s) are already ${newStatus}.`, matches };
                    } else if (actionable.length > 1 && !allMatches) {
                        result = {
                            error: `${actionable.length} keywords match '${args.keyword_text}' — narrow with campaign_name / ad_group_name / match_type, or set all_matches=true to ${name === "pause_keyword" ? "pause" : "enable"} all of them.`,
                            matches: actionable,
                        };
                    } else if (!confirm) {
                        result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, new_status: newStatus, keywords: actionable };
                    } else {
                        await updateGoogleKeywordStatus(token, cid, info.mcc, actionable.map(k => k.resource_name), newStatus);
                        result = { success: true, account: info.name, status: newStatus, keywords: actionable.map(({ resource_name, ...k }) => ({ ...k, status: newStatus })) };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "pause_ad" || name === "enable_ad") {
        const campSearch = args.campaign_name ? args.campaign_name.toLowerCase() : null;
        const agSearch   = args.ad_group_name ? args.ad_group_name.toLowerCase() : null;
        const hlSearch   = args.headline_contains ? args.headline_contains.toLowerCase().trim() : null;
        const resNames   = Array.isArray(args.ad_resource_names) ? args.ad_resource_names.filter(Boolean) : [];
        const allMatches = !!args.all_matches;
        const confirm    = args.confirm === true;
        const newStatus  = name === "pause_ad" ? "PAUSED" : "ENABLED";

        const { match, error: acctErr } = resolveAccount(GOOGLE_ACCOUNTS, args.account_name, { confirmed: args.confirm === true });
        if (!resNames.length && !hlSearch) { result = { error: "Provide ad_resource_names or headline_contains." }; }
        else if (!match) { result = { error: acctErr }; }
        else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const ads = await listAdGroupAdStatuses(token, cid, info.mcc, campSearch, agSearch);
                    let matches = ads;
                    if (resNames.length) {
                        const wanted = new Set(resNames);
                        matches = matches.filter(a => wanted.has(a.resource_name) || wanted.has(a.ad_resource));
                        const found = new Set(matches.flatMap(a => [a.resource_name, a.ad_resource]));
                        const missing = resNames.filter(r => !found.has(r));
                        if (missing.length) throw new Error(`Ads not found in ${info.name}${campSearch || agSearch ? " (with the given campaign/ad group filters)" : ""}: ${missing.join(", ")}`);
                    }
                    if (hlSearch) matches = matches.filter(a => a.headlines.some(h => h.toLowerCase().includes(hlSearch)));
                    const actionable = matches.filter(a => a.status !== newStatus);
                    const summarize = list => list.map(({ headlines, ...a }) => ({ ...a, first_headlines: headlines.slice(0, 3) }));

                    if (matches.length === 0) {
                        result = {
                            error: `No ads matching` +
                                   (hlSearch ? ` headline '${args.headline_contains}'` : "") +
                                   (campSearch ? ` in campaigns matching '${args.campaign_name}'` : "") +
                                   (agSearch ? ` in ad groups matching '${args.ad_group_name}'` : ""),
                        };
                    } else if (actionable.length === 0) {
                        result = { message: `All ${matches.length} matching ad(s) are already ${newStatus}.`, ads: summarize(matches) };
                    } else if (actionable.length > 1 && !allMatches && resNames.length !== actionable.length) {
                        result = {
                            error: `${actionable.length} ads match — narrow with campaign_name / ad_group_name / headline_contains, or set all_matches=true to ${name === "pause_ad" ? "pause" : "enable"} all of them.`,
                            ads: summarize(actionable),
                        };
                    } else if (!confirm) {
                        result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, new_status: newStatus, ad_count: actionable.length, ads: summarize(actionable) };
                    } else {
                        await updateGoogleAdStatus(token, cid, info.mcc, actionable.map(a => a.resource_name), newStatus);
                        result = { success: true, account: info.name, status: newStatus, ad_count: actionable.length, ads: summarize(actionable).map(a => ({ ...a, status: newStatus })) };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "find_keywords") {
        const search         = (args.account_name || "").toLowerCase();
        const kwSearch       = args.keyword_text ? args.keyword_text.toLowerCase().trim() : null;
        const campSearch     = args.campaign_name ? args.campaign_name.toLowerCase() : null;
        const agSearch       = args.ad_group_name ? args.ad_group_name.toLowerCase() : null;
        const includeRemoved = args.include_removed !== false;
        const matchType      = args.match_type ? args.match_type.toUpperCase() : null;
        const statusFilter   = args.status ? args.status.toUpperCase() : null;

        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) { result = { error: `No Google account matching '${args.account_name}'` }; }
        else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    let keywords = await findKeywordInventory(token, cid, info.mcc);
                    if (!includeRemoved) {
                        keywords = keywords.filter(k =>
                            k.status !== "REMOVED" &&
                            k.ad_group_status !== "REMOVED" &&
                            k.campaign_status !== "REMOVED"
                        );
                    }
                    if (kwSearch)     keywords = keywords.filter(k => k.keyword.toLowerCase().includes(kwSearch));
                    if (campSearch)   keywords = keywords.filter(k => k.campaign.toLowerCase().includes(campSearch));
                    if (agSearch)     keywords = keywords.filter(k => k.ad_group.toLowerCase().includes(agSearch));
                    if (matchType)    keywords = keywords.filter(k => k.match_type === matchType);
                    if (statusFilter) keywords = keywords.filter(k => k.status === statusFilter);

                    result = {
                        account: info.name,
                        query:   args.keyword_text || "(all keywords)",
                        total:   keywords.length,
                        note:    keywords.length === 0
                            ? "Account fully scanned — no keywords match the given criteria. This is a definitive empty result, not a data gap."
                            : undefined,
                        keywords,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "update_budget") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const platform   = args.platform || "google";
        const daily      = args.daily_budget;
        const confirm    = args.confirm === true;

        const dailyBudgetErrors = daily ? validateBudgets({ daily_budget: daily }) : null;
        if (!daily || daily <= 0) {
            result = { error: "daily_budget must be a positive number." };
        } else if (dailyBudgetErrors) {
            result = { error: dailyBudgetErrors.join(" | ") };
        } else if (platform === "google") {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) { result = { error: matchErr }; }
            else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                        const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                        const camp = campSel.item;
                        if (!camp) {
                            if (campSel.error) {
                                result = { error: campSel.error, candidates: campSel.candidates };
                            } else {
                                result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                            }
                        } else if (!confirm) {
                            result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, campaign: camp.name, current_daily_budget: camp.daily_budget, new_daily_budget: "$" + daily.toFixed(2) };
                        } else {
                            const r = await updateGoogleCampaignBudget(token, cid, info.mcc, camp.resource_name, daily);
                            result = { success: true, account: info.name, campaign: camp.name, ...r };
                        }
                    } catch (e) { result = { error: e.message }; }
                }
            }
        } else {
            // Meta
            const { match: match, error: matchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) { result = { error: matchErr }; }
            else {
                const [accountId, info] = match;
                try {
                    const campaigns = await getMetaCampaigns(accountId);
                    const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                    const camp = campSel.item;
                    if (!camp) {
                        if (campSel.error) {
                            result = { error: campSel.error, candidates: campSel.candidates };
                        } else {
                            result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                        }
                    } else if (!confirm) {
                        result = { dry_run: true, message: `DRY RUN — set confirm=true to apply`, account: info.name, campaign: camp.name, current_daily_budget: camp.daily_budget ? "$" + camp.daily_budget : null, new_daily_budget: "$" + daily.toFixed(2) };
                    } else {
                        await metaPost(camp.id, { daily_budget: Math.round(daily * 100) });
                        result = { success: true, account: info.name, campaign: camp.name, new_daily_budget: "$" + daily.toFixed(2) };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_analytics_report") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "THIS_MONTH";
        const breakdown = args.breakdown  || "channel";

        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No account found matching '${args.account_name}'` };
        } else {
            const [, info] = match;
            if (!info.ga4) {
                const withGA4 = Object.values(GOOGLE_ACCOUNTS).filter(a => a.ga4).map(a => a.name);
                result = {
                    error: `No GA4 property configured for ${info.name}.`,
                    accounts_with_ga4: withGA4.length ? withGA4 : ["None configured yet — provide a GA4 Property ID to add one."],
                };
            } else {
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        const effectiveRange = (dateRange === "CUSTOM" && args.start_date && args.end_date) ? "CUSTOM" : dateRange;
                        const report = await fetchGA4Report(token, info.ga4, effectiveRange, breakdown, args.start_date, args.end_date);
                        result = { account: info.name, ga4_property: info.ga4, date_range: dateRange, breakdown, ...report };
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "get_campaign_performance") {
        const search    = (args.account_name || "").toLowerCase();
        const platform  = args.platform || "google";
        const dateRange = args.date_range || "THIS_MONTH";
        const startDate = args.start_date;
        const endDate   = args.end_date;
        const segmentBy = args.segment_by || null;
        const metaPresetMap = {
            THIS_MONTH: "this_month", LAST_MONTH: "last_month",
            LAST_7_DAYS: "last_7d", LAST_14_DAYS: "last_14d",
            LAST_30_DAYS: "last_30d", LAST_90_DAYS: "last_90d",
            YEAR_TO_DATE: "this_year",
        };

        result = { account: args.account_name, date_range: dateRange };
        if (startDate) result.start_date = startDate;
        if (endDate)   result.end_date = endDate;

        if (platform === "google" || platform === "both") {
            const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) {
                result.google_error = `No Google account matching '${args.account_name}'`;
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result.google_error = `Auth: ${authErr}`; }
                else {
                    try {
                        result.google = { account: info.name, campaigns: await fetchGoogleCampaignPerf(token, cid, info.mcc, dateRange, startDate, endDate, segmentBy) };
                    } catch (e) { result.google_error = e.message; }
                }
            }
        }

        if (platform === "meta" || platform === "both") {
            const match = Object.entries(META_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) {
                result.meta_error = `No Meta account matching '${args.account_name}'`;
            } else {
                const [accountId, info] = match;
                try {
                    const metaDateOpts = resolveMetaDateOpts(dateRange, startDate, endDate, metaPresetMap);
                    result.meta = { account: info.name, campaigns: await fetchMetaCampaignPerf(accountId, metaDateOpts.preset, metaDateOpts.timeRange) };
                } catch (e) { result.meta_error = e.message; }
            }
        }

        if (platform === "stackadapt" || platform === "both") {
            const match = Object.entries(STACKADAPT_ADVERTISERS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) {
                if (platform === "stackadapt") result.stackadapt_error = `No StackAdapt advertiser matching '${args.account_name}'`;
            } else {
                const [advId, info] = match;
                try {
                    const { from, to } = rangeToDates(dateRange, startDate, endDate);
                    result.stackadapt = { account: info.name, campaigns: await fetchStackAdaptCampaignPerf(advId, from, to) };
                } catch (e) { result.stackadapt_error = e.message; }
            }
        }

    } else if (name === "get_recommendations") {
        const search = (args.account_name || "").toLowerCase();
        const match  = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const recs = await fetchGoogleRecommendations(token, cid, info.mcc);
                    result = {
                        account: info.name,
                        total_recommendations: recs.reduce((s, r) => s + r.count, 0),
                        recommendations: recs,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_keyword_performance") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "THIS_MONTH";
        const startDate = args.start_date;
        const endDate   = args.end_date;
        const filter    = args.filter || null;
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));

        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    let keywords = await fetchGoogleKeywordPerf(token, cid, info.mcc, dateRange, startDate, endDate);
                    if (filter === "low_quality_score")   keywords = keywords.filter(k => k.quality_score != null && k.quality_score <= 4);
                    if (filter === "low_impression_share") keywords = keywords.filter(k => k.impression_share != null && parseFloat(k.impression_share) < 0.5);
                    if (filter === "converting")          keywords = keywords.filter(k => k.conversions > 0);
                    if (filter === "non_converting")      keywords = keywords.filter(k => k.conversions === 0 && k.spend > 5);

                    // Summary stats
                    const avgQS = keywords.filter(k => k.quality_score).reduce((s, k, _, a) => s + k.quality_score / a.length, 0);
                    result = {
                        account:      info.name,
                        date_range:   dateRange,
                        filter:       filter || "none",
                        total:        keywords.length,
                        avg_quality_score: avgQS > 0 ? Math.round(avgQS * 10) / 10 : null,
                        keywords,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "compare_periods") {
        const search     = (args.account_name || "").toLowerCase();
        const comparison = args.comparison;
        const platform   = args.platform || "google";

        try {
            const { p1, p2 } = getCompareDateRanges(comparison);
            const count = p => (Date.parse(p.end) - Date.parse(p.start)) / 86400000 + 1;
            if (count(p1) <= 0 || count(p2) <= 0) throw new Error("No complete days in the selected period.");
            const comparable = count(p1) === count(p2);
            result = {
                account: args.account_name, comparison, p1_label: p1.label, p2_label: p2.label,
                periods: [p1, p2].map(p => ({ ...p, days: count(p) })), comparable,
                ...(!comparable && { warnings: ["Unequal day counts. Totals are benchmarks only. Use mtd_vs_prior_mtd for matched months."] }),
            };

            const diff = (cur, pri, isNegGood = false) => {
                if (!comparable) return { current: cur, prior: pri, change: null, trend: null };
                const chg = pctChange(cur, pri);
                const good = isNegGood ? (cur <= pri) : (cur >= pri);
                return { current: cur, prior: pri, change: chg, trend: chg === "—" ? "flat" : good ? "up" : "down" };
            };

            if (platform === "google" || platform === "both") {
                const { match, error: matchError } = resolveAccount(GOOGLE_ACCOUNTS, search);
                if (!match) { result.google_error = matchError; }
                else {
                    const [cid, info] = match;
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) { result.google_error = authErr; }
                    else {
                        const [cur, pri] = await Promise.all([
                            fetchGoogleMetricsForRange(token, cid, info.mcc, p1.start, p1.end),
                            fetchGoogleMetricsForRange(token, cid, info.mcc, p2.start, p2.end),
                        ]);
                        result.google = {
                            account:      info.name,
                            spend:        diff(cur.spend, pri.spend),
                            clicks:       diff(cur.clicks, pri.clicks),
                            impressions:  diff(cur.impressions, pri.impressions),
                            avg_cpc:      diff(parseFloat(cur.avg_cpc?.replace("$","") || 0), parseFloat(pri.avg_cpc?.replace("$","") || 0), true),
                            conversions:  diff(cur.conversions, pri.conversions),
                            cpa:          cur.cpa != null ? diff(cur.cpa, pri.cpa, true) : null,
                            roas:         cur.roas != null ? diff(cur.roas, pri.roas) : null,
                        };
                    }
                }
            }

            if (platform === "meta" || platform === "both") {
                const { match, error: matchError } = resolveAccount(META_ACCOUNTS, search);
                if (!match) { result.meta_error = matchError; }
                else {
                    const [accountId, info] = match;
                    const [cur, pri] = await Promise.all([
                        fetchMetaMetricsForRange(accountId, p1.start, p1.end),
                        fetchMetaMetricsForRange(accountId, p2.start, p2.end),
                    ]);
                    result.meta = {
                        account:     info.name,
                        spend:       diff(cur.spend, pri.spend),
                        clicks:      diff(cur.clicks, pri.clicks),
                        impressions: diff(cur.impressions, pri.impressions),
                        conversions: diff(cur.conversions, pri.conversions),
                        cpa:         cur.cpa != null ? diff(cur.cpa, pri.cpa, true) : null,
                        roas:        cur.roas != null ? diff(cur.roas, pri.roas) : null,
                    };
                }
            }
        } catch (e) { result = { error: e.message }; }

    } else if (name === "get_monthly_trend") {
        const search   = (args.account_name || "").toLowerCase();
        const platform = args.platform || "google";
        const year     = args.year || new Date().getFullYear();
        result = { account: args.account_name, year, platform };

        try {
            if (platform === "google" || platform === "both") {
                const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
                if (!match) { result.google_error = `No Google account matching '${args.account_name}'`; }
                else {
                    const [cid, info] = match;
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) { result.google_error = authErr; }
                    else {
                        result.google = { account: info.name, ...(await fetchGoogleMonthlyTrend(token, cid, info.mcc, year)) };
                    }
                }
            }
            if (platform === "meta" || platform === "both") {
                const match = Object.entries(META_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
                if (!match) { result.meta_error = `No Meta account matching '${args.account_name}'`; }
                else {
                    const [accountId, info] = match;
                    result.meta = { account: info.name, ...(await fetchMetaMonthlyTrend(accountId, year)) };
                }
            }
        } catch (e) { result = { error: e.message }; }

    } else if (name === "manage_meta") {
        const search  = (args.account_name || "").toLowerCase();
        const action  = args.action || "list_adsets";
        const confirm = args.confirm === true;
        const level   = args.level || "adset";

        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, acctInfo] = acctMatch;
            try {
                if (action === "list_campaigns") {
                    const campaigns = await getMetaCampaigns(accountId);
                    result = { account: acctInfo.name, campaigns };

                } else if (action === "list_adsets") {
                    const spendPeriod = metaAdsets.resolveSpendPeriod(args.spend_period);
                    const r = await listMetaAdsetsFiltered(accountId, {
                        target: args.target, campaign: args.campaign, statusFilter: args.status_filter, limit: args.limit,
                    });
                    if (spendPeriod) {
                        const sp = await fetchAdsetSpend(accountId, r.adsets.map(a => a.id), spendPeriod);
                        r.adsets = metaAdsets.attachAdsetSpend(r.adsets, sp.rows, spendPeriod, { spendOk: sp.ok });
                        if (!sp.ok) r.warnings.push(`Ad set spend lookup failed: ${sp.error}`);
                    }
                    result = {
                        account: acctInfo.name,
                        filters: { target: args.target || null, campaign: args.campaign || null, status_filter: r.statuses, limit: args.limit || 50 },
                        ...(r.matched_campaigns ? { matched_campaigns: r.matched_campaigns } : {}),
                        count: r.adsets.length,
                        truncated: r.truncated,
                        ...(r.truncated ? { note: "More ad sets match — raise limit or narrow with campaign/target." } : {}),
                        ...(r.warnings.length ? { warnings: r.warnings } : {}),
                        adsets: r.adsets,
                    };

                } else if (action === "get_adset") {
                    const adsetId = args.adset_id || (/^\d+$/.test(args.target || "") ? args.target : null);
                    if (!adsetId) {
                        result = { error: "get_adset needs adset_id (numeric ad set ID). Run list_adsets to find it." };
                    } else {
                        const spendPeriod = metaAdsets.resolveSpendPeriod(args.spend_period);
                        const r = await getMetaAdsetDetail(adsetId);
                        if (spendPeriod) {
                            const sp = await fetchAdsetSpend(accountId, [r.adset.id], spendPeriod);
                            r.adset = metaAdsets.attachAdsetSpend([r.adset], sp.rows, spendPeriod, { spendOk: sp.ok })[0];
                            if (!sp.ok) r.warnings.push(`Ad set spend lookup failed: ${sp.error}`);
                        }
                        result = { account: acctInfo.name, ...r.adset, ...(r.warnings.length ? { warnings: r.warnings } : {}) };
                    }

                } else if (action === "list_ads") {
                    const target = args.target || null;
                    const filterLevel = args.level || null;
                    let ads;
                    if (!target) {
                        ads = await getMetaAds(accountId, null);
                    } else {
                        const targetLower = target.toLowerCase();
                        // If target looks like a numeric ID, fetch ads under it directly
                        if (/^\d+$/.test(target)) {
                            // Try as ad set ID first, then campaign ID
                            try {
                                const adsetAds = await metaGetAll(`${target}/ads`, {
                                    fields: "id,name,status,effective_status,creative{id,name,thumbnail_url,object_story_id},adset{id,name}",
                                    limit: 200,
                                });
                                ads = adsetAds.map(a => ({
                                    id: a.id, name: a.name, status: a.status, effective_status: a.effective_status,
                                    adset: a.adset?.name || null, creative_id: a.creative?.id || null,
                                    creative_name: a.creative?.name || null, object_story_id: a.creative?.object_story_id || null, level: "ad",
                                }));
                            } catch (_) {
                                ads = await getMetaAds(accountId, null);
                                ads = ads.filter(a => a.id === target);
                            }
                        } else if (filterLevel === "adset") {
                            // Match ad set name, then get ads under matching ad sets
                            const adsets = await getMetaAdsets(accountId);
                            const matching = adsets.filter(s => s.name.toLowerCase().includes(targetLower));
                            ads = [];
                            for (const s of matching) {
                                const adsetAds = await metaGetAll(`${s.id}/ads`, {
                                    fields: "id,name,status,effective_status,creative{id,name,thumbnail_url,object_story_id},adset{id,name}",
                                    limit: 200,
                                });
                                ads.push(...adsetAds.map(a => ({
                                    id: a.id, name: a.name, status: a.status, effective_status: a.effective_status,
                                    adset: a.adset?.name || null, creative_id: a.creative?.id || null,
                                    creative_name: a.creative?.name || null, object_story_id: a.creative?.object_story_id || null, level: "ad",
                                })));
                            }
                        } else {
                            // Default: try campaign name filter (via Graph API filtering), which works well
                            ads = await getMetaAds(accountId, target);
                            // If no results, try matching as ad set name
                            if (ads.length === 0) {
                                const adsets = await getMetaAdsets(accountId);
                                const matching = adsets.filter(s => s.name.toLowerCase().includes(targetLower));
                                for (const s of matching) {
                                    const adsetAds = await metaGetAll(`${s.id}/ads`, {
                                        fields: "id,name,status,effective_status,creative{id,name,thumbnail_url,object_story_id},adset{id,name}",
                                        limit: 200,
                                    });
                                    ads.push(...adsetAds.map(a => ({
                                        id: a.id, name: a.name, status: a.status, effective_status: a.effective_status,
                                        adset: a.adset?.name || null, creative_id: a.creative?.id || null,
                                        creative_name: a.creative?.name || null, level: "ad",
                                    })));
                                }
                            }
                        }
                    }
                    result = { account: acctInfo.name, filter: target, ads };

                } else if (action === "list_creatives") {
                    const creatives = await metaGetAll(`${metaActId(accountId)}/adcreatives`, { fields: "id,name,status", limit: 100 });
                    result = { account: acctInfo.name, creatives: args.target ? creatives.filter(c => (c.name || '').toLowerCase().includes(args.target.toLowerCase())) : creatives };

                } else if (action === "get_creative_details") {
                    if (!args.creative_ids || !Array.isArray(args.creative_ids) || args.creative_ids.length === 0) {
                        result = { error: "creative_ids (array of creative ID strings) is required" };
                    } else {
                        const details = await getMetaCreativeDetails(args.creative_ids);
                        result = { account: acctInfo.name, creatives: details };
                    }

                } else if (action === "duplicate") {
                    const dupLevel  = args.level || "campaign";
                    const dupStatus = (args.status || "PAUSED").toUpperCase();
                    if (dupLevel === "ad") {
                        // Ad level: exact IDs only; ownership of ad_id and
                        // destination_adset_id is verified before dispatch.
                        result = await require('./src/meta-ad-copy').duplicateAd({
                            adId: args.ad_id, destinationAdsetId: args.destination_adset_id,
                            newName: args.new_name, status: dupStatus, confirm, account: acctInfo.name,
                        }, { metaGet, metaPost, metaCopyOne });
                    } else if (!args.target) {
                        result = { error: "'target' is required for duplicate. Run list_campaigns or list_adsets first to find the name." };
                    } else if (dupLevel === "campaign") {
                        // Use the same recursive shallow-copy as duplicate_meta_campaign
                        const targetSearch = args.target.toLowerCase();
                        const all = await getMetaCampaigns(accountId);
                        const itemSel = matchByName(all, i => i.name, targetSearch, { confirmed: args.confirm === true, label: "item" });
                        const item = itemSel.item;
                        if (!item) {
                            if (itemSel.error) {
                                result = { error: itemSel.error, candidates: itemSel.candidates };
                            } else {
                                result = { error: `No campaign matching '${args.target}'`, available: all.map(i => i.name) };
                            }
                        } else {
                            const copyName = args.new_name || `Copy of ${item.name}`;
                            const tree = await metaReadCampaignTree(item.id);
                            const totalAds = tree.adsets.reduce((sum, s) => sum + (s.ads?.length || 0), 0);
                            if (!confirm) {
                                result = {
                                    dry_run: true,
                                    message: "DRY RUN — set confirm=true to duplicate",
                                    account:      acctInfo.name,
                                    source:       { id: item.id, name: item.name, level: dupLevel },
                                    new_name:     copyName,
                                    new_status:   dupStatus,
                                    overrides: {
                                        start_time:      args.start_time || "(inherit from source)",
                                        stop_time:       args.stop_time || "(inherit from source)",
                                        daily_budget:    args.daily_budget != null ? `$${args.daily_budget}` : "(inherit from source)",
                                        lifetime_budget: args.lifetime_budget != null ? `$${args.lifetime_budget}` : "(inherit from source)",
                                    },
                                    objects_to_copy: { campaigns: 1, ad_sets: tree.adsets.length, ads: totalAds },
                                    ad_sets: tree.adsets.map(s => ({ name: s.name, ads: (s.ads || []).map(a => a.name) })),
                                };
                            } else {
                                const res = await metaDuplicateCampaign(item.id, copyName, dupStatus, {
                                    start_time:      args.start_time,
                                    stop_time:       args.stop_time,
                                    daily_budget:    args.daily_budget,
                                    lifetime_budget: args.lifetime_budget,
                                });
                                const hasFailures = res.failures.length > 0;
                                result = {
                                    success:        !hasFailures,
                                    partial:        hasFailures,
                                    account:        acctInfo.name,
                                    source:         { id: item.id, name: item.name },
                                    new_campaign_id: res.new_campaign_id,
                                    new_name:       copyName,
                                    new_status:     dupStatus,
                                    id_map:         res.id_map,
                                    copied:         { ad_sets: res.id_map.adsets.length, ads: res.id_map.ads.length },
                                };
                                if (hasFailures) {
                                    result.failures = res.failures;
                                    result.warning = `${res.failures.length} object(s) failed to copy. The new campaign exists but is incomplete.`;
                                }
                            }
                        }
                    } else {
                        // Ad set level duplicate — single shallow copy is fine
                        const targetSearch = args.target.toLowerCase();
                        const all = await getMetaAdsets(accountId);
                        const itemSel = matchByName(all, i => i.name, targetSearch, { confirmed: args.confirm === true, label: "item" });
                        const item = itemSel.item;
                        if (!item) {
                            if (itemSel.error) {
                                result = { error: itemSel.error, candidates: itemSel.candidates };
                            } else {
                                result = { error: `No adset matching '${args.target}'`, available: all.map(i => i.name) };
                            }
                        } else {
                            const copyName = args.new_name || `Copy of ${item.name}`;
                            if (!confirm) {
                                result = {
                                    dry_run: true,
                                    message: "DRY RUN — set confirm=true to duplicate",
                                    account:      acctInfo.name,
                                    source:       { id: item.id, name: item.name, level: dupLevel },
                                    new_name:     copyName,
                                    new_status:   dupStatus,
                                };
                            } else {
                                const newId = await metaCopyOne(item.id, dupStatus, {});
                                await metaPost(newId, { name: copyName });
                                result = {
                                    success:    true,
                                    account:    acctInfo.name,
                                    source:     { id: item.id, name: item.name },
                                    new_id:     newId,
                                    new_name:   copyName,
                                    new_status: dupStatus,
                                };
                            }
                        }
                    }

                } else {
                    // pause / resume / archive / set_daily_budget — need a target
                    if (!args.target) {
                        result = { error: `'target' is required for action '${action}'. Run list_campaigns, list_adsets, or list_ads first to find the name.` };
                    } else {
                        const targetSearch = args.target.toLowerCase();
                        let items;

                        if (level === "campaign") {
                            const all = await getMetaCampaigns(accountId);
                            items = all.filter(c => c.name.toLowerCase().includes(targetSearch));
                        } else if (level === "ad") {
                            const all = await getMetaAds(accountId);
                            items = all.filter(a => a.name.toLowerCase().includes(targetSearch));
                        } else {
                            const all = await getMetaAdsets(accountId);
                            items = all.filter(s => s.name.toLowerCase().includes(targetSearch));
                        }

                        if (items.length === 0) {
                            const all = level === "campaign" ? await getMetaCampaigns(accountId) : level === "ad" ? await getMetaAds(accountId) : await getMetaAdsets(accountId);
                            result = { error: `No ${level} found matching '${args.target}'`, available: all.map(i => i.name) };
                        } else {
                            // Build preview
                            const changes = items.map(item => {
                                if (action === "pause")   return { id: item.id, name: item.name, level, change: "status → PAUSED",   current_status: item.status };
                                if (action === "resume")  return { id: item.id, name: item.name, level, change: "status → ACTIVE",   current_status: item.status };
                                if (action === "archive") return { id: item.id, name: item.name, level, change: "status → ARCHIVED", current_status: item.status };
                                if (action === "set_daily_budget") {
                                    const bd = args.budget;
                                    return { id: item.id, name: item.name, level, change: `daily_budget → $${bd}`, current_budget: item.daily_budget != null ? `$${item.daily_budget}` : "lifetime" };
                                }
                            });

                            if (!confirm) {
                                result = { dry_run: true, message: "DRY RUN — no changes made. Set confirm=true to apply.", account: acctInfo.name, planned_changes: changes };
                            } else {
                                // Execute
                                const outcomes = [];
                                for (const item of items) {
                                    let body = {};
                                    if (action === "pause")   body = { status: "PAUSED" };
                                    if (action === "resume")  body = { status: "ACTIVE" };
                                    if (action === "archive") body = { status: "ARCHIVED" };
                                    if (action === "set_daily_budget") {
                                        if (!args.budget) throw new Error("budget is required for set_daily_budget");
                                        const bdgErr = validateBudgets({ daily_budget: args.budget });
                                        if (bdgErr) throw new Error(bdgErr.join(" | "));
                                        body = { daily_budget: Math.round(args.budget * 100) };
                                    }
                                    const res = await metaPost(item.id, body);
                                    outcomes.push({ id: item.id, name: item.name, success: !!res.success });
                                }
                                result = { success: true, account: acctInfo.name, action, outcomes };
                            }
                        }
                    }
                }
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "add_negative_keywords") {
        const search    = (args.account_name || "").toLowerCase();
        const keywords  = args.keywords || [];
        const matchType = (args.match_type || "EXACT").toUpperCase();
        const confirm   = args.confirm === true;

        const { match: acctMatch, error: acctMatchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [cid, info] = acctMatch;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth failed: ${authErr}` }; }
            else {
                try {
                    const campaigns = await getCampaigns(token, cid, info.mcc);

                    // No campaign specified — list them
                    if (!args.campaign_name) {
                        result = {
                            account: info.name,
                            message: "Specify a campaign_name to target. Available campaigns:",
                            campaigns: campaigns.map(c => ({ name: c.name, status: c.status })),
                        };
                    } else {
                        const campSearch = args.campaign_name.toLowerCase();
                        const campMatchSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                        const campMatch  = campMatchSel.item;
                        if (!campMatch) {
                            if (campMatchSel.error) {
                                result = { error: campMatchSel.error, candidates: campMatchSel.candidates };
                            } else {
                                result = {
                                    error: `No campaign found matching '${args.campaign_name}'`,
                                    available: campaigns.map(c => c.name),
                                };
                            }
                        } else if (keywords.length === 0) {
                            result = { error: "No keywords provided." };
                        } else {
                            const cleanKws = keywords.map(k => k.replace(/^["']|["']$/g, "").trim()).filter(Boolean);
                            const level    = args.level || "campaign";

                            // level=ad_group targets one ad group inside the campaign
                            let adGroup = null;
                            if (level === "ad_group") {
                                const agSearch = (args.ad_group_name || "").toLowerCase();
                                if (!agSearch) throw new Error("ad_group_name is required when level=ad_group.");
                                const adGroups = await listAdGroupsFull(token, cid, info.mcc, campMatch.name);
                                const adGroupSel = matchByName(adGroups, g => g.name, agSearch, { confirmed: args.confirm === true, label: "ad group" });
                                adGroup = adGroupSel.item;
                                if (!adGroup) {
                                    if (adGroupSel.error) {
                                        result = { error: adGroupSel.error, candidates: adGroupSel.candidates };
                                    } else {
                                        result = { error: `No ad group matching '${args.ad_group_name}' in ${campMatch.name}`, available: adGroups.map(g => g.name) };
                                    }
                                }
                            }

                            if (result) {
                                // ad group lookup already failed above
                            } else if (!confirm) {
                                // Dry run
                                result = {
                                    dry_run: true,
                                    message: "DRY RUN — no changes made. Set confirm=true to apply.",
                                    account: info.name,
                                    campaign: campMatch.name,
                                    ...(adGroup ? { ad_group: adGroup.name } : {}),
                                    level,
                                    match_type: matchType,
                                    keywords_to_add: cleanKws,
                                    count: cleanKws.length,
                                };
                            } else {
                                // Live write
                                const responses = adGroup
                                    ? await mutateAdGroupNegatives(token, cid, info.mcc, adGroup.ad_group_resource, cleanKws, matchType)
                                    : await mutateNegativeKeywords(token, cid, info.mcc, campMatch.resourceName, cleanKws, matchType);
                                result = {
                                    success: true,
                                    account: info.name,
                                    campaign: campMatch.name,
                                    ...(adGroup ? { ad_group: adGroup.name } : {}),
                                    level,
                                    match_type: matchType,
                                    keywords_added: cleanKws,
                                    count: cleanKws.length,
                                    api_results: responses.length,
                                };
                            }
                        }
                    }
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "get_conversion_goals") {
        const { match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase());
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    result = { account: info.name, ...(await fetchConversionGoals(token, cid, info.mcc, args.campaign_name)) };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "set_conversion_goals") {
        const { match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    result = { account: info.name, ...(await copyConversionGoals(token, cid, info.mcc, args.campaign_name, args.copy_from_campaign, args.confirm === true)) };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "update_custom_conversion_goal") {
        const { match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    result = { account: info.name, ...(await updateCustomConversionGoal(token, cid, info.mcc, args.goal_name,
                        args.add_actions || [], args.remove_actions || [], args.confirm === true)) };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "get_conversion_health") {
        const search = (args.account_name || "").toLowerCase();
        const targets = Object.entries(GOOGLE_ACCOUNTS)
            .filter(([, i]) => !search || i.name.toLowerCase().includes(search));
        if (!targets.length) { result = { error: `No Google account matching '${args.account_name}'` }; }
        else {
            const accounts = await mapLimit(targets, 5, async ([cid, info]) => {
                try {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) return { account: info.name, error: `Auth: ${authErr}` };
                    const actions = await fetchConversionHealth(token, cid, info.mcc);
                    const silent   = actions.filter(a => a.health === "GONE_SILENT");
                    const inactive = actions.filter(a => a.health === "INACTIVE_30D");
                    const allSilent = actions.length > 0 && actions.every(a => a.conversions_7d === 0);
                    return {
                        account: info.name,
                        total_actions: actions.length,
                        alert: allSilent ? "⚠️ NO conversion action fired in 7 days — tracking may be broken account-wide"
                             : silent.length ? `${silent.length} action(s) gone silent in the last 7 days`
                             : null,
                        gone_silent: silent,
                        inactive_30d: inactive,
                        healthy: actions.filter(a => a.health === "OK"),
                    };
                } catch (e) { return { account: info.name, error: e.message }; }
            });
            result = { checked: accounts.length, accounts };
        }

    } else if (name === "get_ad_disapprovals") {
        const search = (args.account_name || "").toLowerCase();
        const targets = Object.entries(GOOGLE_ACCOUNTS)
            .filter(([, i]) => !search || i.name.toLowerCase().includes(search));
        if (!targets.length) { result = { error: `No Google account matching '${args.account_name}'` }; }
        else {
            const accounts = await mapLimit(targets, 5, async ([cid, info]) => {
                try {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) return { account: info.name, error: `Auth: ${authErr}` };
                    const issues = await fetchAdDisapprovals(token, cid, info.mcc);
                    if (issues.length) return { account: info.name, issue_count: issues.length, ads: issues };
                    return null;  // No issues for this account
                } catch (e) { return { account: info.name, error: e.message }; }
            });
            // Filter out accounts with no issues, count total issues
            const accountsWithIssues = accounts.filter(a => a != null);
            const totalIssues = accountsWithIssues.reduce((sum, a) => sum + (a.issue_count || 0), 0);
            result = {
                checked: targets.length,
                total_flagged_ads: totalIssues,
                message: totalIssues === 0 ? "✅ All ads in enabled campaigns are fully approved." : `${totalIssues} ad(s) need attention.`,
                accounts: accountsWithIssues,
            };
        }

    } else if (name === "get_call_tracking") {
        const search = (args.account_name || "").toLowerCase();
        const targets = Object.entries(GOOGLE_ACCOUNTS)
            .filter(([, i]) => !search || i.name.toLowerCase().includes(search));
        if (!targets.length) { result = { error: `No Google account matching '${args.account_name}'` }; }
        else {
            const accounts = [];
            for (const [cid, info] of targets) {
                try {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) { accounts.push({ account: info.name, error: `Auth: ${authErr}` }); continue; }
                    const diag = await fetchCallTrackingDiagnostics(token, cid, info.mcc);
                    accounts.push({ account: info.name, ...diag });
                } catch (e) { accounts.push({ account: info.name, error: e.message }); }
            }
            result = { checked: accounts.length, accounts };
        }

    } else if (name === "check_anomalies") {
        const platform = args.platform || "both";
        const start8   = daysAgo(8, yesterday);
        const flags    = [];
        const errors   = [];

        if (platform === "google" || platform === "both") {
            const googleTargets = Object.entries(GOOGLE_ACCOUNTS)
                .filter(([, info]) => !info.flight_end || info.flight_end >= yesterday);
            const googleResults = await mapLimit(googleTargets, 5, async ([cid, info]) => {
                try {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) return { error: `${info.name} (Google): Auth: ${authErr}` };
                    const [byDate, zeroImp] = await Promise.all([
                        fetchGoogleDailySpend(token, cid, info.mcc, start8, yesterday),
                        fetchZeroImpressionCampaigns(token, cid, info.mcc, yesterday),
                    ]);
                    const anomaly = detectSpendAnomaly(byDate, yesterday);
                    const result = { flags: [] };
                    if (anomaly) result.flags.push({ platform: "Google", account: info.name, ...anomaly });
                    if (zeroImp.length) result.flags.push({ platform: "Google", account: info.name, type: "ZERO_IMPRESSIONS_YESTERDAY", campaigns: zeroImp });
                    return result;
                } catch (e) { return { error: `${info.name} (Google): ${e.message}` }; }
            });
            for (const res of googleResults) {
                if (res?.error) errors.push(res.error);
                if (res?.flags) flags.push(...res.flags);
            }
        }

        if (platform === "meta" || platform === "both") {
            const metaTargets = Object.entries(META_ACCOUNTS)
                .filter(([, info]) => !info.flight_end || info.flight_end >= yesterday);
            const metaResults = await mapLimit(metaTargets, 5, async ([accountId, info]) => {
                try {
                    const byDate  = await fetchMetaDailySpend(accountId, start8, yesterday);
                    const anomaly = detectSpendAnomaly(byDate, yesterday);
                    const result = { flags: [] };
                    if (anomaly) result.flags.push({ platform: "Meta", account: info.name, ...anomaly });
                    return result;
                } catch (e) { return { error: `${info.name} (Meta): ${e.message}` }; }
            });
            for (const res of metaResults) {
                if (res?.error) errors.push(res.error);
                if (res?.flags) flags.push(...res.flags);
            }
        }

        if (platform === "stackadapt" || platform === "both") {
            for (const [advId, info] of Object.entries(STACKADAPT_ADVERTISERS)) {
                if (info.flight_end && info.flight_end < yesterday) continue; // flight over — spend stopping is expected
                try {
                    const byDate  = await fetchStackAdaptDailySpend(advId, start8, yesterday);
                    const anomaly = detectSpendAnomaly(byDate, yesterday);
                    if (anomaly) flags.push({ platform: "StackAdapt", account: info.name, ...anomaly });
                } catch (e) { errors.push(`${info.name} (StackAdapt): ${e.message}`); }
            }
        }

        result = {
            date_checked: yesterday,
            anomalies_found: flags.length,
            message: flags.length === 0 ? "✅ No spend anomalies detected." : `${flags.length} anomaly(ies) found — review below.`,
            anomalies: flags,
            ...(errors.length ? { errors } : {}),
        };

    } else if (name === "health_check") {
        const checks = {};
        checks.write_safety = {
            storage: process.env.DATABASE_URL ? "postgres" : "filesystem",
            ready: writeStorageReady,
            tool_timeout_ms: TOOL_TIMEOUT_MS,
            upstream_timeout_ms: UPSTREAM_TIMEOUT_MS,
            ...(writeStorageReady ? {} : { error: "Write-reservation storage has not initialized; confirmed writes fail closed if storage is unavailable." }),
        };

        // Google: token refresh + a trivial query against the default token,
        // then verify each account that uses a separate refresh token.
        const [firstCid, firstInfo] = Object.entries(GOOGLE_ACCOUNTS)[0];
        const { token, error: gErr } = await getGoogleAccessToken(firstCid);
        if (gErr) {
            checks.google = { status: "❌ FAILING", error: gErr };
        } else {
            try {
                const [cid, info] = [firstCid, firstInfo];
                await googleSearch(token, cid, info.mcc, "SELECT customer.id FROM customer LIMIT 1");
                checks.google = { status: "✅ OK", note: "Token refresh and API query both working." };
            } catch (e) {
                checks.google = { status: "⚠️ TOKEN OK, QUERY FAILING", error: e.message };
            }
        }

        // Check accounts with separate refresh tokens (refresh_token_env)
        const altTokenAccounts = Object.entries(GOOGLE_ACCOUNTS).filter(([, info]) => info.refresh_token_env);
        if (altTokenAccounts.length) {
            checks.google_alt_tokens = {};
            for (const [cid, info] of altTokenAccounts) {
                const { token: t, error: tErr } = await getGoogleAccessToken(cid);
                if (tErr) {
                    checks.google_alt_tokens[info.name] = { status: "❌ FAILING", env: info.refresh_token_env, error: tErr };
                } else {
                    try {
                        await googleSearch(t, cid, info.mcc, "SELECT customer.id FROM customer LIMIT 1");
                        checks.google_alt_tokens[info.name] = { status: "✅ OK", env: info.refresh_token_env };
                    } catch (e) {
                        checks.google_alt_tokens[info.name] = { status: "⚠️ TOKEN OK, QUERY FAILING", env: info.refresh_token_env, error: e.message };
                    }
                }
            }
        }

        // Meta: identity + token expiry via debug_token
        try {
            const me = await metaGet("me", { fields: "id,name" });
            let expiry = null;
            try {
                const dbg = await metaGet("debug_token", { input_token: META_ACCESS_TOKEN });
                const exp  = dbg.data?.expires_at;
                const dexp = dbg.data?.data_access_expires_at;
                const days = ts => ts ? Math.floor((ts * 1000 - Date.now()) / 86400000) : null;
                expiry = {
                    token_expires:        exp === 0 ? "never" : exp ? `${days(exp)} days (${new Date(exp * 1000).toISOString().split("T")[0]})` : "unknown",
                    data_access_expires:  dexp ? `${days(dexp)} days (${new Date(dexp * 1000).toISOString().split("T")[0]})` : "unknown",
                };
                const soonest = Math.min(...[exp, dexp].filter(t => t > 0).map(t => days(t)));
                if (isFinite(soonest) && soonest <= 14) expiry.warning = `⚠️ Meta token expires in ${soonest} days — run \`node refresh-meta-token.js\` in ~/kaycomm-mcp to renew it, then update Railway.`;
            } catch (_) { /* debug_token can fail on some token types; identity check already passed */ }
            checks.meta = { status: "✅ OK", authenticated_as: me.name, ...(expiry ? { expiry } : {}) };
        } catch (e) {
            checks.meta = { status: "❌ FAILING", error: e.message };
        }

        // StackAdapt: cheap authenticated GraphQL round-trip
        if (STACKADAPT_API_KEY) {
            try {
                await stackAdaptGQL("{ __typename }");
                checks.stackadapt = { status: "✅ OK", note: "API key accepted." };
            } catch (e) {
                checks.stackadapt = { status: "❌ FAILING", error: e.message };
            }
        } else {
            checks.stackadapt = { status: "⚠️ NOT CONFIGURED", note: "STACKADAPT_API_KEY env var not set." };
        }

        // LinkedIn: test a lightweight API call
        if (LINKEDIN_ACCESS_TOKEN) {
            try {
                await liGet(`/adAccounts/${Object.keys(LINKEDIN_ACCOUNTS)[0] || "0"}?fields=id`);
                checks.linkedin = { status: "✅ OK", note: "Token accepted." };
            } catch (e) {
                checks.linkedin = { status: "❌ FAILING", error: e.message };
            }
        } else {
            checks.linkedin = { status: "⚠️ NOT CONFIGURED", note: "LINKEDIN_ACCESS_TOKEN env var not set." };
        }

        checks.accounts_tracked = {
            google: Object.keys(GOOGLE_ACCOUNTS).length,
            meta: Object.keys(META_ACCOUNTS).length,
            stackadapt: Object.keys(STACKADAPT_ADVERTISERS).length,
            linkedin: Object.keys(LINKEDIN_ACCOUNTS).length,
        };

        // Pinned API version age — providers sunset old versions on a clock,
        // and today that only surfaces as a surprise 4xx. Warn ahead of time.
        checks.api_versions = {};
        for (const [platform, info] of Object.entries(API_VERSION_INFO)) {
            const ageMonths = (Date.now() - new Date(info.released).getTime()) / (1000 * 60 * 60 * 24 * 30.44);
            const entry = { version: info.version, released: info.released, age_months: Math.round(ageMonths * 10) / 10 };
            if (ageMonths >= info.warnAfterMonths) {
                const label = platform === "google" ? "Google Ads" : "Meta";
                entry.warning = `⚠️ pinned ${label} API ${info.version} is ${Math.round(ageMonths)} months old — check deprecation schedule and bump ${platform === "google" ? "GOOGLE_API_VERSION" : "META_API_VERSION"}`;
            }
            checks.api_versions[platform] = entry;
        }

        result = checks;

    } else if (name === "manage_accounts") {
        const action = args.action || "list";
        const synced = accountsSync.enabled && !["list", "context"].includes(action);
        const allowed = synced ? syncedWriteAllowed(args) : { ok: true };
        if (!allowed.ok) {
            result = { error: `This server only manages notes, routine rules and page_id (add_note, remove_note, clear_notes, add_rule, remove_rule, page_id). ` +
                `Change ${allowed.fields.join(", ")} from the Mac (local server) and commit accounts.json to git.` };
        } else if (synced && args.confirm === true) {
            result = await accountsSync.exclusive(async () => {
                const base = await accountsSync.pull();
                applyAccountsText(base.text);
                const r = manageAccounts(args);
                if (!r.success) return r;
                try {
                    const commit = await accountsSync.push(serializeAccounts(), `accounts: ${describeAccountsChange(args)} [via Railway]`);
                    delete r.ephemeral_warning;
                    r.note = `Committed to GitHub (${accountsSync.branch} ${commit.commit.slice(0, 7)}) — persists across deploys. git pull on the Mac before editing accounts.json there.`;
                    r.github_commit = commit.url;
                    return r;
                } catch (error) {
                    applyAccountsText(base.text);
                    return { error: `Not saved: ${error.message}. Nothing changed — retry.`, code: error.code };
                }
            }).catch(error => ({ error: `Not saved: couldn't read accounts.json from GitHub (${error.message}). Nothing changed.`, code: error.code }));
        } else {
            result = manageAccounts(args);
        }

    } else if (name === "sync_accounts") {
        const platform           = args.platform || "both";
        const excludeBizIds      = args.exclude_business_ids || [];
        const checkSpend         = args.check_spend !== false; // default true
        result = {};

        if (platform === "google" || platform === "both") {
            const { token, error: authErr } = await getGoogleAccessToken();
            if (authErr) { result.google_error = `Auth: ${authErr}`; }
            else {
                try {
                    const accessibleIds = await listAccessibleCustomers(token);
                    const discovered = {};

                    for (const cid of accessibleIds) {
                        discovered[cid] = discovered[cid] || { id: cid, name: null, mcc: cid, isMCC: false };
                        const children = await listMCCChildren(token, cid);
                        if (children.length) {
                            discovered[cid].isMCC = true;
                            for (const child of children) {
                                if (!child.manager) {
                                    discovered[child.id] = { id: child.id, name: child.name, mcc: cid, isMCC: false };
                                }
                            }
                        }
                    }

                    const trackedIds  = new Set(Object.keys(GOOGLE_ACCOUNTS));
                    const allAccounts = Object.values(discovered).filter(a => !a.isMCC);
                    const newAccounts = allAccounts.filter(a => !trackedIds.has(a.id));

                    // Resolve names for accounts that came back without one
                    for (const acct of newAccounts) {
                        if (!acct.name || acct.name === "(name not fetched)") {
                            acct.name = await getGoogleAccountName(token, acct.id) || "(unknown)";
                        }
                    }

                    // Check spend in parallel and filter out $0 accounts
                    const withSpend = [];
                    const noSpend   = [];
                    if (checkSpend && newAccounts.length) {
                        const spends = await Promise.all(
                            newAccounts.map(a => getGoogleAccountSpend(token, a.id, a.mcc))
                        );
                        for (let i = 0; i < newAccounts.length; i++) {
                            if (spends[i] > 0) withSpend.push({ ...newAccounts[i], last_30d_spend: "$" + spends[i].toFixed(2) });
                            else noSpend.push(newAccounts[i].name);
                        }
                    } else {
                        withSpend.push(...newAccounts);
                    }

                    result.google = {
                        total_discovered:  allAccounts.length,
                        already_tracked:   trackedIds.size,
                        new_with_spend:    withSpend.length,
                        new_no_spend:      noSpend.length,
                        skipped_no_spend:  noSpend,
                        new: withSpend.map(a => ({
                            id:            a.id,
                            name:          a.name,
                            mcc:           a.mcc,
                            last_30d_spend: a.last_30d_spend,
                            note:          "Tell me to add it with a budget",
                        })),
                    };
                } catch (e) { result.google_error = e.message; }
            }
        }

        if (platform === "meta" || platform === "both") {
            try {
                // Build exclusion set from business manager IDs
                const excludedAccountIds = new Set();
                for (const bizId of excludeBizIds) {
                    const ids = await getMetaBusinessAdAccountIds(bizId);
                    for (const id of ids) excludedAccountIds.add(id);
                }

                const allAccounts  = await listMetaAdAccountsAll();
                const trackedIds   = new Set(Object.keys(META_ACCOUNTS));
                const candidates   = allAccounts.filter(a =>
                    !trackedIds.has(a.id) &&
                    !excludedAccountIds.has(a.id) &&
                    a.status === "ACTIVE"
                );

                // Check spend in batch and filter out $0 accounts
                const withSpend = [];
                const noSpend   = [];
                if (checkSpend && candidates.length) {
                    const spendMap = await batchMetaSpend(candidates.map(a => a.id));
                    for (const acct of candidates) {
                        const spend = spendMap.get(acct.id) || 0;
                        if (spend > 0) withSpend.push({ ...acct, last_30d_spend: "$" + spend.toFixed(2) });
                        else noSpend.push(acct.name);
                    }
                } else {
                    withSpend.push(...candidates);
                }

                result.meta = {
                    total_discovered:  allAccounts.length,
                    excluded_by_biz:   excludedAccountIds.size,
                    already_tracked:   trackedIds.size,
                    new_with_spend:    withSpend.length,
                    new_no_spend:      noSpend.length,
                    skipped_no_spend:  noSpend,
                    new: withSpend.map(a => ({
                        id:             a.id,
                        name:           a.name,
                        last_30d_spend: a.last_30d_spend,
                        note:           "Tell me to add it with a budget",
                    })),
                };
            } catch (e) { result.meta_error = e.message; }
        }

    } else if (name === "create_ad_group") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const confirm    = args.confirm === true;
        const status     = (args.status || "PAUSED").toUpperCase();
        const keywords   = args.keywords   || [];
        const headlines  = args.headlines  || [];
        const descs      = args.descriptions || [];
        const pathErr    = validateRsaPaths(args.path1, args.path2);

        if (!args.ad_group_name) {
            result = { error: "ad_group_name is required." };
        } else if (pathErr) {
            result = { error: pathErr };
        } else {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) {
                result = { error: matchErr };
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                        const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                        const camp = campSel.item;
                        if (!camp) {
                            if (campSel.error) {
                                result = { error: campSel.error, candidates: campSel.candidates };
                            } else {
                                result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                            }
                        } else if (!confirm) {
                            result = {
                                dry_run: true,
                                message: "DRY RUN — set confirm=true to create",
                                account:       info.name,
                                campaign:      camp.name,
                                planned_ad_group: {
                                    name:          args.ad_group_name,
                                    status,
                                    keyword_count: keywords.length,
                                    keywords:      keywords.map(k => `[${k.match_type || "EXACT"}] ${k.text}`),
                                    has_rsa:       headlines.length >= 3 && descs.length >= 2,
                                    headlines:     headlines.map(h => h.text),
                                    descriptions:  descs.map(d => d.text),
                                    path1:         args.path1 || null,
                                    path2:         args.path2 || null,
                                },
                            };
                        } else {
                            const res = await createAdGroupInCampaign(token, cid, info.mcc, camp.resource_name, {
                                name:         args.ad_group_name,
                                status,
                                keywords,
                                headlines,
                                descriptions: descs,
                                final_url:    args.final_url || null,
                                path1:        args.path1,
                                path2:        args.path2,
                            });
                            result = {
                                success:  true,
                                account:  info.name,
                                campaign: camp.name,
                                ad_group: args.ad_group_name,
                                status,
                                ...res,
                            };
                        }
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "populate_ad_group") {
        const search      = (args.account_name || "").toLowerCase();
        const agResource  = args.ad_group_resource || "";
        const keywords    = args.keywords    || [];
        const headlines   = args.headlines   || [];
        const descs       = args.descriptions || [];
        const finalUrl    = args.final_url   || null;
        const confirm     = args.confirm === true;
        const hasRsa      = headlines.length >= 3 && descs.length >= 2 && finalUrl;
        const paths       = { path1: args.path1, path2: args.path2 };
        const pathErr     = validateRsaPaths(args.path1, args.path2);

        if (pathErr) {
            result = { error: pathErr };
        } else if ((args.path1 || args.path2) && !hasRsa) {
            result = { error: "path1/path2 apply to a new RSA; provide headlines + descriptions + final_url (use update_ad_copy to change paths on an existing ad)." };
        } else if (!agResource) {
            result = { error: "ad_group_resource is required (e.g. customers/123/adGroups/456)" };
        } else if (!keywords.length && !hasRsa) {
            result = { error: "Provide keywords, or headlines + descriptions + final_url for an RSA." };
        } else {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) {
                result = { error: matchErr };
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    if (!confirm) {
                        result = {
                            dry_run: true,
                            message: "DRY RUN — set confirm=true to apply",
                            account:          info.name,
                            ad_group_resource: agResource,
                            keywords_to_add:  keywords.map(k => `[${k.match_type || "EXACT"}] ${k.text}`),
                            rsa_to_add:       hasRsa ? { headlines: headlines.map(h => h.text), descriptions: descs.map(d => d.text), final_url: finalUrl, path1: args.path1 || null, path2: args.path2 || null } : null,
                        };
                    } else {
                        try {
                            let kwCount = 0, adResource = null;
                            if (keywords.length) {
                                const kwRes = await addKeywordsToAdGroup(token, cid, info.mcc, agResource, keywords);
                                kwCount = kwRes.length;
                            }
                            if (hasRsa) {
                                adResource = await addRSAToAdGroup(token, cid, info.mcc, agResource, headlines, descs, finalUrl, paths);
                            }
                            result = {
                                success:           true,
                                account:           info.name,
                                ad_group_resource: agResource,
                                keywords_added:    kwCount,
                                rsa_created:       !!adResource,
                                ad_resource:       adResource,
                            };
                        } catch (e) { result = { error: e.message }; }
                    }
                }
            }
        }

    } else if (name === "get_budget_overview") {
        const platform    = args.platform    || "both";
        const acctFilter  = (args.account_name || "").toLowerCase();
        const activeOnly  = !!args.active_only;
        result = { google: [], meta: [] };

        if (platform === "google" || platform === "both") {
            for (const [cid, info] of Object.entries(GOOGLE_ACCOUNTS)) {
                if (acctFilter && !info.name.toLowerCase().includes(acctFilter)) continue;
                try {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) { result.google.push({ account: info.name, error: `Auth: ${authErr}` }); continue; }
                    const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                    const filtered  = activeOnly ? campaigns.filter(c => c.status === "ENABLED" && !c.ended) : campaigns;
                    if (filtered.length) {
                        result.google.push({
                            account: info.name,
                            spend_through: getDateInfo().today,
                            campaigns: filtered.map(c => ({
                                name:         c.name,
                                status:       c.ended ? "ENDED" : c.status,
                                ...(c.ended ? { end_date: c.end_date } : {}),
                                type:         c.type,
                                daily_budget: c.daily_budget || null,
                                mtd_spend_incl_today: c.mtd_spend_incl_today,
                            })),
                        });
                    }
                } catch (e) {
                    result.google.push({ account: info.name, error: e.message });
                }
            }
        }

        if (platform === "meta" || platform === "both") {
            for (const [accountId, info] of Object.entries(META_ACCOUNTS)) {
                if (acctFilter && !info.name.toLowerCase().includes(acctFilter)) continue;
                try {
                    const campaigns = await getMetaCampaigns(accountId);
                    const adsets    = await getMetaAdsets(accountId);
                    const filtCamp  = activeOnly ? campaigns.filter(c => c.delivery === "ACTIVE") : campaigns;
                    const filtAds   = activeOnly ? adsets.filter(s => s.delivery === "ACTIVE") : adsets;
                    result.meta.push({
                        account: info.name,
                        campaigns: filtCamp.map(c => ({
                            name:             c.name,
                            status:           c.status,
                            delivery:         c.delivery,
                            end_time:         c.end_time,
                            budget_type:      c.daily_budget ? "daily" : c.lifetime_budget ? "lifetime" : "none",
                            daily_budget:     c.daily_budget    ? "$" + c.daily_budget.toFixed(2)    : null,
                            lifetime_budget:  c.lifetime_budget ? "$" + c.lifetime_budget.toFixed(2) : null,
                            note:             !c.daily_budget && !c.lifetime_budget ? "Budget set at ad set level" : null,
                        })),
                        adsets: filtAds.map(s => ({
                            name:            s.name,
                            campaign:        s.campaign,
                            status:          s.status,
                            delivery:        s.delivery,
                            end_time:        s.end_time,
                            budget_type:     s.daily_budget ? "daily" : s.lifetime_budget ? "lifetime" : "inherited",
                            daily_budget:    s.daily_budget    ? "$" + s.daily_budget.toFixed(2)    : null,
                            lifetime_budget: s.lifetime_budget ? "$" + s.lifetime_budget.toFixed(2) : null,
                        })),
                    });
                } catch (e) {
                    result.meta.push({ account: info.name, error: e.message });
                }
            }
        }

    } else if (name === "set_bidding_strategy") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const strategy   = (args.strategy || "").toUpperCase();
        const confirm    = args.confirm === true;

        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                    const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                    const camp = campSel.item;
                    if (!camp) {
                        if (campSel.error) {
                            result = { error: campSel.error, candidates: campSel.candidates };
                        } else {
                            result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                        }
                    } else {
                        // Build preview of what the strategy change will do
                        const { campaignFields, updateMask } = buildBiddingUpdateBody(strategy, {
                            target_cpa:      args.target_cpa,
                            target_roas:     args.target_roas,
                            cpc_bid_ceiling: args.cpc_bid_ceiling,
                        });
                        const preview = { strategy, update_mask: updateMask, fields: campaignFields };

                        if (!confirm) {
                            result = { dry_run: true, message: "DRY RUN — set confirm=true to apply", account: info.name, campaign: camp.name, planned_change: preview };
                        } else {
                            await setBiddingStrategy(token, cid, info.mcc, camp.resource_name, strategy, {
                                target_cpa:      args.target_cpa,
                                target_roas:     args.target_roas,
                                cpc_bid_ceiling: args.cpc_bid_ceiling,
                            });
                            // Read back: Google can accept a mutate that changes nothing.
                            const expected = strategy === "MAXIMIZE_CLICKS" ? "TARGET_SPEND" : strategy;
                            const after = (await fetchBiddingStrategies(token, cid, info.mcc, camp.name)).find(c => c.campaign === camp.name);
                            if (after?.bidding_strategy !== expected) {
                                result = { error: `Google accepted the change but ${camp.name} still reads ${after?.bidding_strategy ?? "unknown"} (expected ${expected}).`, account: info.name, campaign: camp.name, attempted: preview };
                            } else {
                                result = { success: true, account: info.name, campaign: camp.name, new_strategy: strategy, change: preview, verified: after };
                            }
                        }
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "create_campaign") {
        const search  = (args.account_name || "").toLowerCase();
        const confirm = args.confirm === true;

        if (!args.campaign_name || !args.daily_budget || !args.ad_groups?.length || (!args.geo_targets?.length && !args.copy_geo_from_campaign)) {
            result = { error: "campaign_name, daily_budget, at least one ad_group, and geo_targets (or copy_geo_from_campaign) are required." };
        } else {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) {
                result = { error: matchErr };
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                let geo = null;
                if (!authErr) {
                    try { geo = await prepareGeoTargetsForCreate(token, cid, info.mcc, args); }
                    catch (e) { result = { error: e.message }; }
                }
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else if (geo) {
                    const config = {
                        campaign_name:    args.campaign_name,
                        daily_budget:     args.daily_budget,
                        campaign_type:    args.campaign_type || "SEARCH",
                        bidding_strategy: args.bidding_strategy || "MANUAL_CPC",
                        geo_targets:      geo.specs,
                        ad_groups:        args.ad_groups,
                        merchant_id:      args.merchant_id,
                        default_cpc_bid:  args.default_cpc_bid,
                    };

                    if (!confirm) {
                        // Dry run — validate the full mutate with Google (validateOnly creates
                        // nothing) so policy and field errors surface before confirm=true.
                        let validation;
                        try {
                            const v = await createGoogleCampaignFull(token, cid, info.mcc, { ...config, validate_only: true });
                            validation = v.policy_exemptions_requested.length
                                ? { status: "PASSES_WITH_POLICY_EXEMPTIONS", note: "These keywords are policy-restricted. confirm=true will submit exception requests for them; they may show 'Under review' / 'Eligible (limited)' until Google approves.", policy_exemptions: v.policy_exemptions_requested }
                                : { status: "PASSES" };
                        } catch (e) {
                            validation = { status: "FAILS", error: e.message };
                        }
                        const totalKw = config.ad_groups.reduce((s, ag) => s + (ag.keywords?.length || 0), 0);
                        result = {
                            validation,
                            dry_run: true,
                            message: "DRY RUN — set confirm=true to create. Campaign will start PAUSED.",
                            account: info.name,
                            planned_campaign: {
                                name:             config.campaign_name,
                                type:             config.campaign_type,
                                daily_budget:     "$" + config.daily_budget.toFixed(2),
                                bidding_strategy: config.bidding_strategy,
                                status:           "PAUSED (default for new campaigns)",
                                language:         config.campaign_type === "SHOPPING" ? "From feed (en)" : "English",
                                geo_targets:      config.geo_targets.map(n => describeGeoSpec(n)),
                                ...(geo.copied_from ? { geo_copied_from: geo.copied_from } : {}),
                                geo_targeting:    "PRESENCE (people in your targeted locations)",
                                search_partners:  "OFF",
                                ...(config.campaign_type === "SHOPPING" ? { merchant_id: config.merchant_id, default_cpc_bid: "$" + (config.default_cpc_bid || 1).toFixed(2), listing_groups: "All products (one root unit per ad group)" } : {}),
                                ad_groups:        config.ad_groups.map(ag => ({
                                    name:          ag.name,
                                    keyword_count: ag.keywords?.length || 0,
                                    keywords:      (ag.keywords || []).map(k => `[${k.match_type || "BROAD"}] ${k.text}`),
                                })),
                                total_keywords: totalKw,
                            },
                        };
                    } else {
                        try {
                            const res = await createGoogleCampaignFull(token, cid, info.mcc, config);
                            result = {
                                success: true,
                                account:           info.name,
                                campaign_name:     config.campaign_name,
                                campaign_resource: res.campaign_resource,
                                budget_resource:   res.budget_resource,
                                total_ops:         res.total_ops,
                                status:            "PAUSED — review in Google Ads before enabling",
                                ...(res.policy_exemptions_requested.length ? { policy_exemptions_requested: res.policy_exemptions_requested } : {}),
                            };
                        } catch (e) { result = { error: e.message }; }
                    }
                }
            }
        }

    } else if (name === "list_account_assets") {
        const search = (args.account_name || "").toLowerCase();
        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const assets = await listAccountAssets(token, cid, info.mcc, args.asset_types || null);
                    result = { account: info.name, total: assets.length, assets };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "create_pmax_campaign") {
        const search  = (args.account_name || "").toLowerCase();
        const confirm = args.confirm === true;

        // Validate minimums
        const hCount  = args.headlines?.length || 0;
        const lhCount = args.long_headlines?.length || 0;
        const dCount  = args.descriptions?.length || 0;
        const miCount = args.marketing_images?.length || 0;
        const siCount = args.square_marketing_images?.length || 0;

        if (hCount < 3)  { result = { error: `Need at least 3 headlines (got ${hCount}). Max 30 chars each.` }; }
        else if (lhCount < 1) { result = { error: `Need at least 1 long headline (got ${lhCount}). Max 90 chars each.` }; }
        else if (dCount < 2)  { result = { error: `Need at least 2 descriptions (got ${dCount}). Max 90 chars each.` }; }
        else if (miCount < 1) { result = { error: `Need at least 1 marketing image — landscape 1.91:1 (got ${miCount}). Use list_account_assets to find existing images.` }; }
        else if (siCount < 1) { result = { error: `Need at least 1 square marketing image — 1:1 (got ${siCount}). Use list_account_assets to find existing images.` }; }
        else if (!args.business_name_asset) { result = { error: "business_name_asset (resource name of text asset) is required." }; }
        else if (!args.logo_asset) { result = { error: "logo_asset (resource name of image asset) is required." }; }
        else if (!args.final_url) { result = { error: "final_url is required." }; }
        else if (!args.geo_targets?.length && !args.copy_geo_from_campaign) { result = { error: "geo_targets (or copy_geo_from_campaign) is required." }; }
        else {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) {
                result = { error: matchErr };
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                let geo = null;
                if (!authErr) {
                    try { geo = await prepareGeoTargetsForCreate(token, cid, info.mcc, args); }
                    catch (e) { result = { error: e.message }; }
                }
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else if (geo) {
                    const config = {
                        campaign_name:          args.campaign_name,
                        daily_budget:           args.daily_budget,
                        bidding_strategy:       args.bidding_strategy || "MAXIMIZE_CONVERSIONS",
                        final_url:              args.final_url,
                        geo_targets:            geo.specs,
                        business_name_asset:    args.business_name_asset,
                        logo_asset:             args.logo_asset,
                        asset_group_name:       args.asset_group_name || args.campaign_name,
                        headlines:              args.headlines,
                        long_headlines:         args.long_headlines,
                        descriptions:           args.descriptions,
                        marketing_images:       args.marketing_images,
                        square_marketing_images: args.square_marketing_images,
                        logo_assets:            args.logo_assets || [],
                        youtube_videos:         args.youtube_videos || [],
                    };

                    if (!confirm) {
                        result = {
                            dry_run: true,
                            message: "DRY RUN — set confirm=true to create. Campaign will start PAUSED.",
                            account: info.name,
                            planned_campaign: {
                                name:             config.campaign_name,
                                type:             "PERFORMANCE_MAX",
                                daily_budget:     "$" + config.daily_budget.toFixed(2),
                                bidding_strategy: config.bidding_strategy,
                                final_url:        config.final_url,
                                language:         "English",
                                geo_targets:      config.geo_targets.map(n => describeGeoSpec(n)),
                                ...(geo.copied_from ? { geo_copied_from: geo.copied_from } : {}),
                                status:           "PAUSED (default for new campaigns)",
                                business_name:    config.business_name_asset,
                                logo:             config.logo_asset,
                                asset_group:      config.asset_group_name,
                                headlines:        config.headlines.map(h => h.text),
                                long_headlines:   config.long_headlines.map(h => h.text),
                                descriptions:     config.descriptions.map(d => d.text),
                                marketing_images: config.marketing_images.length,
                                square_images:    config.square_marketing_images.length,
                                youtube_videos:   config.youtube_videos.length,
                            },
                        };
                    } else {
                        try {
                            const res = await createPmaxCampaignFull(token, cid, info.mcc, config);
                            result = {
                                success: true,
                                account:              info.name,
                                campaign_name:        config.campaign_name,
                                campaign_resource:    res.campaign_resource,
                                budget_resource:      res.budget_resource,
                                asset_group_resource: res.asset_group_resource,
                                total_ops:            res.total_ops,
                                status:               "PAUSED — review in Google Ads before enabling",
                            };
                        } catch (e) { result = { error: e.message }; }
                    }
                }
            }
        }

    } else if (name === "create_video_campaign") {
        const search  = (args.account_name || "").toLowerCase();
        const confirm = args.confirm === true;

        const dateRe = /^\d{4}-\d{2}-\d{2}$/;
        let vidLangResolved = null, vidInputErr = null;
        try { vidLangResolved = resolveVideoLanguage(args.language); } catch (e) { vidInputErr = e.message; }
        if (!vidInputErr && args.daily_budget && args.lifetime_budget) vidInputErr = "Give daily_budget OR lifetime_budget, not both.";
        if (!vidInputErr && args.lifetime_budget && !(args.start_date && args.end_date)) vidInputErr = "lifetime_budget requires start_date and end_date (YYYY-MM-DD).";
        if (!vidInputErr && ((args.start_date && !dateRe.test(args.start_date)) || (args.end_date && !dateRe.test(args.end_date)))) vidInputErr = "start_date/end_date must be YYYY-MM-DD.";
        if (!vidInputErr && args.start_date && args.end_date && args.end_date < args.start_date) vidInputErr = "end_date is before start_date.";
        if (!vidInputErr && args.end_date && args.end_date < new Date().toISOString().slice(0, 10)) vidInputErr = "end_date is in the past.";
        if (vidInputErr) {
            result = { error: vidInputErr };
        } else if (!args.campaign_name || !(args.daily_budget || args.lifetime_budget) || !args.final_url || !args.ad_groups?.length || (!args.geo_targets?.length && !args.copy_geo_from_campaign)) {
            result = { error: "campaign_name, daily_budget or lifetime_budget, final_url, at least one ad_group, and geo_targets (or copy_geo_from_campaign) are required." };
        } else {
            const missingVideo = args.ad_groups.find(ag => !ag.youtube_video && !ag.youtube_videos?.length);
            if (missingVideo) {
                result = { error: `Ad group '${missingVideo.name || "(unnamed)"}' is missing youtube_video or youtube_videos. Provide YouTube URLs, video IDs, or asset resource names.` };
            } else {
                const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
                if (!match) {
                    result = { error: matchErr };
                } else {
                    const [cid, info] = match;
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    let geo = null;
                    if (!authErr) {
                        try { geo = await prepareGeoTargetsForCreate(token, cid, info.mcc, args); }
                        catch (e) { result = { error: e.message }; }
                    }
                    if (authErr) { result = { error: `Auth: ${authErr}` }; }
                    else if (geo) {
                        const config = {
                            campaign_name:    args.campaign_name,
                            daily_budget:     args.daily_budget,
                            lifetime_budget:  args.lifetime_budget,
                            start_date:       args.start_date,
                            end_date:         args.end_date,
                            language:         vidLangResolved.code,
                            bidding_strategy: args.bidding_strategy || "TARGET_CPM",
                            final_url:        args.final_url,
                            geo_targets:      geo.specs,
                            ad_groups:        args.ad_groups,
                        };

                        if (!confirm) {
                            let validation;
                            try { await createVideoCampaignFull(token, cid, info.mcc, { ...JSON.parse(JSON.stringify(config)), validate_only: true }); validation = { status: "PASSES Google validateOnly" }; }
                            catch (e) { validation = { status: "FAILS Google validateOnly", error: e.message }; }
                            result = {
                                dry_run: true,
                                validation,
                                message: "DRY RUN — set confirm=true to create. Campaign will start PAUSED.",
                                account: info.name,
                                planned_campaign: {
                                    name:             config.campaign_name,
                                    type:             "VIDEO (YouTube)",
                                    ad_format:        "Skippable in-stream",
                                    ...(config.lifetime_budget
                                        ? { lifetime_budget: "$" + config.lifetime_budget.toFixed(2) }
                                        : { daily_budget: "$" + config.daily_budget.toFixed(2) }),
                                    start_date:       config.start_date || "immediately when enabled",
                                    end_date:         config.end_date || "none",
                                    bidding_strategy: config.bidding_strategy,
                                    ...(/CPV/.test(String(config.bidding_strategy).toUpperCase()) ? { bidding_warning: "CPV is not supported on create via API (v24): campaign is created with Target CPM. Switch to CPV in the Google Ads UI." } : {}),
                                    final_url:        config.final_url,
                                    language:         vidLangResolved.name,
                                    geo_targets:      config.geo_targets.map(n => describeGeoSpec(n)),
                                    ...(geo.copied_from ? { geo_copied_from: geo.copied_from } : {}),
                                    status:           "PAUSED (default for new campaigns)",
                                    ad_groups:        config.ad_groups.map(ag => ({
                                        name:           ag.name,
                                        videos:         ag.youtube_videos || (ag.youtube_video ? [ag.youtube_video] : []),
                                        ads_per_group:  (ag.youtube_videos || (ag.youtube_video ? [ag.youtube_video] : [])).length,
                                        headline:       ag.headline || config.campaign_name,
                                        call_to_action: ag.call_to_action || "Learn More",
                                    })),
                                },
                            };
                        } else {
                            try {
                                const res = await createVideoCampaignFull(token, cid, info.mcc, config);
                                result = {
                                    success: true,
                                    account:           info.name,
                                    campaign_name:     config.campaign_name,
                                    campaign_resource: res.campaign_resource,
                                    budget_resource:   res.budget_resource,
                                    ad_groups:         res.ad_groups,
                                    ads:               res.ads,
                                    total_ops:         res.total_ops,
                                    status:            "PAUSED — review in Google Ads before enabling",
                                };
                            } catch (e) { result = { error: e.message }; }
                        }
                    }
                }
            }
        }

    } else if (name === "get_ad_copy") {
        const { match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase());
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const ads = await getAdGroupAds(token, cid, info.mcc,
                        (args.campaign_name || "").toLowerCase(),
                        args.ad_group_name ? args.ad_group_name.toLowerCase() : null);
                    const shown = args.running_only === true ? ads.filter(a => a.running) : ads;
                    result = { account: info.name, ad_count: shown.length, running_count: ads.filter(a => a.running).length, ads: shown };
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "update_ad_copy") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const agSearch   = args.ad_group_name ? args.ad_group_name.toLowerCase() : null;
        const adResName  = args.ad_resource_name || null;
        const confirm    = args.confirm === true;
        const headlines  = args.headlines  || null;
        const descs      = args.descriptions || null;
        const hasPaths   = args.path1 !== undefined || args.path2 !== undefined;
        const paths      = { path1: args.path1, path2: args.path2 };

        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const ads = await getAdGroupAds(token, cid, info.mcc, campSearch, agSearch, adResName);
                    // Effective paths after the update (unset args keep the ad's current value)
                    const effPath = (ad, k) => paths[k] !== undefined ? String(paths[k] ?? "").trim() : (ad[k] || "");
                    if (!ads.length) {
                        result = { error: `No responsive search ads found for campaign '${args.campaign_name}'${agSearch ? ` / ad group '${args.ad_group_name}'` : ""}` };
                    } else if (!headlines && !descs && !hasPaths) {
                        // Preview mode — just show current copy
                        result = { account: info.name, message: "Current RSA copy — provide headlines and descriptions to update", ads };
                    } else if (ads.length > 1 && !agSearch && !adResName) {
                        // Multiple ads found — require narrowing down
                        result = {
                            error: `Found ${ads.length} RSAs across multiple ad groups. Specify ad_group_name to target one.`,
                            ads: ads.map(a => ({ resource_name: a.resource_name, campaign: a.campaign, ad_group: a.ad_group })),
                        };
                    } else {
                        const ad = ads[0];
                        const pathErr = hasPaths ? validateRsaPaths(effPath(ad, "path1"), effPath(ad, "path2")) : null;
                        if (ads.length > 1) {
                            result = {
                                error: `Found ${ads.length} RSAs in this ad group. Pass ad_resource_name to target one.`,
                                ads: ads.map(a => ({ resource_name: a.resource_name, campaign: a.campaign, ad_group: a.ad_group, status: a.status })),
                            };
                        } else if (headlines && headlines.length < 3) {
                            result = { error: "At least 3 headlines are required for a responsive search ad." };
                        } else if (descs && descs.length < 2) {
                            result = { error: "At least 2 descriptions are required for a responsive search ad." };
                        } else if (pathErr) {
                            result = { error: pathErr };
                        } else if (!confirm) {
                            result = {
                                dry_run: true,
                                message: "DRY RUN — set confirm=true to apply",
                                account:      info.name,
                                campaign:     ad.campaign,
                                ad_group:     ad.ad_group,
                                resource_name: ad.resource_name,
                                current_headlines:    ad.headlines,
                                current_descriptions: ad.descriptions,
                                new_headlines:    headlines || "(unchanged)",
                                new_descriptions: descs || "(unchanged)",
                                current_paths:    { path1: ad.path1, path2: ad.path2 },
                                new_paths:        hasPaths ? { path1: effPath(ad, "path1") || null, path2: effPath(ad, "path2") || null } : "(unchanged)",
                            };
                        } else {
                            await updateRSA(token, cid, info.mcc, ad.resource_name, headlines, descs, hasPaths ? paths : {});
                            result = {
                                success: true,
                                account:       info.name,
                                campaign:      ad.campaign,
                                ad_group:      ad.ad_group,
                                resource_name: ad.resource_name,
                                headlines_set: headlines ? headlines.length : "(unchanged)",
                                descriptions_set: descs ? descs.length : "(unchanged)",
                                ...(hasPaths ? { paths_set: { path1: effPath(ad, "path1") || null, path2: effPath(ad, "path2") || null } } : {}),
                            };
                        }
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "update_ad_url") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const agSearch   = args.ad_group_name ? args.ad_group_name.toLowerCase() : null;
        const adResName  = args.ad_resource_name || null;
        const confirm    = args.confirm === true;
        const newUrl     = args.final_url || null;

        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const ads = await getAdGroupAds(token, cid, info.mcc, campSearch, agSearch, adResName);
                    if (!ads.length) {
                        result = { error: `No responsive search ads found for campaign '${args.campaign_name}'${agSearch ? ` / ad group '${args.ad_group_name}'` : ""}` };
                    } else if (!newUrl) {
                        result = {
                            account: info.name,
                            message: "Current ad URLs — provide final_url to update",
                            ads: ads.map(a => ({ resource_name: a.resource_name, campaign: a.campaign, ad_group: a.ad_group, final_urls: a.final_urls })),
                        };
                    } else if (!confirm) {
                        result = {
                            dry_run: true,
                            message: "DRY RUN — set confirm=true to apply",
                            account: info.name,
                            ads_to_update: ads.map(a => ({
                                resource_name: a.resource_name,
                                campaign:      a.campaign,
                                ad_group:      a.ad_group,
                                current_urls:  a.final_urls,
                                new_url:       newUrl,
                            })),
                        };
                    } else {
                        let updated = 0;
                        for (const ad of ads) {
                            await updateAdFinalUrl(token, cid, info.mcc, ad.resource_name, newUrl);
                            updated++;
                        }
                        result = {
                            success: true,
                            account:      info.name,
                            ads_updated:  updated,
                            new_url:      newUrl,
                        };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "update_geo_targeting") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const toAdd      = args.add || [];
        const toRemove   = args.remove || [];
        const confirm    = args.confirm === true;

        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                    const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                    const camp = campSel.item;
                    if (!camp) {
                        if (campSel.error) {
                            result = { error: campSel.error, candidates: campSel.candidates };
                        } else {
                            result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                        }
                    } else {
                        const current = await getCampaignGeoTargets(token, cid, info.mcc, camp.resource_name);

                        if (!toAdd.length && !toRemove.length && !args.copy_from_campaign && !args.geo_target_type) {
                            result = {
                                account: info.name,
                                campaign: camp.name,
                                message: "Current geo targets — pass add/remove/copy_from_campaign to change",
                                geo_target_type: current.geo_target_type,
                                geo_targets: current.targets,
                            };
                        } else {
                            const addResolved = await resolveGeoTargetSpecs(token, info.mcc, toAdd);
                            let source = null;
                            if (args.copy_from_campaign) {
                                source = await getGeoTargetsForCampaignName(token, cid, info.mcc, args.copy_from_campaign, { confirmed: confirm, campaigns });
                                if (source.campaign.resource_name === camp.resource_name) throw new Error("copy_from_campaign is the same campaign being updated.");
                            }
                            const plan = planGeoTargetingChange({
                                campaignResource: camp.resource_name,
                                current,
                                add: addResolved,
                                remove: toRemove,
                                source,
                                replaceExisting: args.replace_existing === true,
                                geoTargetType: args.geo_target_type || null,
                            });

                            // Resolve human names for added locations (best-effort)
                            const addGeoIds = [...new Set(plan.adding.map(n => n.geo_target_constant).filter(Boolean))];
                            const addNameMap = {};
                            for (const t of source?.targets || []) if (t.geo_target_constant) addNameMap[t.geo_target_constant] = t.name;
                            const unnamed = addGeoIds.filter(id => !addNameMap[id]);
                            if (unnamed.length) {
                                try {
                                    const nameRows = await googleSearch(token, cid, info.mcc, `
                                        SELECT geo_target_constant.resource_name,
                                               geo_target_constant.canonical_name
                                        FROM geo_target_constant
                                        WHERE geo_target_constant.resource_name IN (${unnamed.map(id => `'${id}'`).join(", ")})`);
                                    for (const r of nameRows) {
                                        addNameMap[r.geoTargetConstant.resourceName] = r.geoTargetConstant.canonicalName;
                                    }
                                } catch (_) { /* name lookup is best-effort */ }
                            }
                            const summary = {
                                account: info.name,
                                campaign: camp.name,
                                ...(source ? { copied_from: source.campaign.name } : {}),
                                removing: plan.removing.map(t => `${t.negative ? "EXCLUDE " : ""}${t.name}`),
                                adding: plan.adding.map(n => describeGeoSpec(n, addNameMap)),
                                ...(plan.skipped.length ? { skipped_already_present: plan.skipped.map(n => describeGeoSpec(n, addNameMap)) } : {}),
                                ...(plan.set_geo_target_type ? { geo_target_type_change: `${current.geo_target_type.positive} → ${plan.set_geo_target_type}` } : {}),
                            };

                            if (!plan.ops.length) {
                                result = { ...summary, message: "Nothing to change — targeting already matches.", geo_targets: current.targets };
                            } else if (!confirm) {
                                // validateOnly: Google checks the ops, nothing is changed
                                let validation;
                                try {
                                    await googleMutateOps(token, cid, info.mcc, plan.ops, { validateOnly: true });
                                    validation = { status: "PASSES" };
                                } catch (e) {
                                    validation = { status: "FAILS", error: e.message };
                                }
                                result = {
                                    validation,
                                    dry_run: true,
                                    message: "DRY RUN — set confirm=true to apply",
                                    ...summary,
                                    current_targets: current.targets.map(t => `${t.negative ? "EXCLUDE " : ""}${t.name}`),
                                    current_geo_target_type: current.geo_target_type,
                                    operations: plan.ops.length,
                                };
                            } else {
                                await googleMutateOps(token, cid, info.mcc, plan.ops);
                                const updated = await getCampaignGeoTargets(token, cid, info.mcc, camp.resource_name);
                                result = {
                                    success: true,
                                    ...summary,
                                    removed: plan.removing.length,
                                    added: plan.adding.length,
                                    geo_target_type: updated.geo_target_type,
                                    new_geo_targets: updated.targets,
                                };
                            }
                        }
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_ad_extensions") {
        const { match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase());
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const ext = await fetchAdExtensions(token, cid, info.mcc);
                    const campSearch = (args.campaign_name || "").toLowerCase();
                    if (campSearch) ext.campaigns = ext.campaigns.filter(c => c.campaign.toLowerCase().includes(campSearch));
                    result = { account: info.name, ...ext };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (["remove_negative_keywords", "remove_ad_extension", "update_ad_schedule", "audit_campaign_settings"].includes(name)) {
        result = await handleCampaignSettingsTool(name, args);

    } else if (name === "add_ad_extension") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = (args.campaign_name || "").toLowerCase();
        const extType    = (args.extension_type || "").toUpperCase();
        const assets     = args.assets || [];
        const confirm    = args.confirm === true;

        const callErrors = extType === "CALL" ? assets.map(normalizeCallAsset).filter(r => r.error).map(r => r.error) : [];
        if (!extType || !assets.length) {
            result = { error: "extension_type and at least one asset are required." };
        } else if (callErrors.length) {
            result = { error: callErrors.join("; ") };
        } else {
            const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!match) {
                result = { error: matchErr };
            } else {
                const [cid, info] = match;
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) { result = { error: `Auth: ${authErr}` }; }
                else {
                    try {
                        const campaigns = await listGoogleCampaignsFull(token, cid, info.mcc);
                        const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                        const camp = campSel.item;
                        if (!camp) {
                            if (campSel.error) {
                                result = { error: campSel.error, candidates: campSel.candidates };
                            } else {
                                result = { error: `No campaign matching '${args.campaign_name}'`, available: campaigns.map(c => c.name) };
                            }
                        } else if (!confirm) {
                            result = {
                                dry_run: true,
                                message: "DRY RUN — set confirm=true to apply",
                                account:        info.name,
                                campaign:       camp.name,
                                extension_type: extType,
                                assets_to_add:  assets,
                                count:          assets.length,
                            };
                        } else {
                            const res = await addCampaignExtensions(token, cid, info.mcc, camp.resource_name, extType, assets);
                            result = {
                                success: true,
                                account:        info.name,
                                campaign:       camp.name,
                                extension_type: extType,
                                ...res,
                            };
                        }
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "duplicate_meta_campaign") {
        const search       = (args.account_name || "").toLowerCase();
        const campSearch   = (args.source_campaign || "").toLowerCase();
        const confirm      = args.confirm === true;
        const dupStatus    = (args.status || "PAUSED").toUpperCase();

        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, acctInfo] = acctMatch;
            try {
                const campaigns = await getMetaCampaigns(accountId);
                const campSel = matchByName(campaigns, c => c.name, campSearch, { confirmed: args.confirm === true, label: "campaign" });
                const camp = campSel.item;
                if (!camp) {
                    if (campSel.error) {
                        result = { error: campSel.error, candidates: campSel.candidates };
                    } else {
                        result = { error: `No campaign matching '${args.source_campaign}'`, available: campaigns.map(c => c.name) };
                    }
                } else {
                    const copyName = args.new_name || `Copy of ${camp.name}`;
                    if (args.objective || args.optimization_goal) {
                        if (!args.objective) throw new Error("optimization_goal override needs objective too (use the source objective to keep it).");
                        const srcTree = await metaReadObjectiveDuplicateTree(camp.id);
                        const plan = metaAdsets.planObjectiveDuplicate(srcTree, {
                            objective: args.objective, optimization_goal: args.optimization_goal, billing_event: args.billing_event,
                            new_name: copyName, status: dupStatus, start_time: args.start_time, stop_time: args.stop_time,
                            daily_budget: args.daily_budget, lifetime_budget: args.lifetime_budget,
                        });
                        const totalAdsObj = plan.adsets.reduce((n, s) => n + s.ads.length, 0);
                        const adsetView = plan.adsets.map(s => ({ name: s.name, optimization_goal: s.optimization_goal, dropped: s.dropped, ads: s.ads.map(a => a.name) }));
                        if (!confirm) {
                            result = {
                                dry_run: true,
                                message: "DRY RUN — set confirm=true to build the new-objective copy",
                                account: acctInfo.name,
                                source:  { id: camp.id, name: camp.name, status: camp.status, objective: plan.campaign.from_objective },
                                mode:    "objective_override (new campaign; ad sets re-created, ads copied)",
                                new_campaign: plan.campaign.body,
                                objects_to_create: { campaigns: 1, ad_sets: plan.adsets.length, ads: totalAdsObj },
                                ad_sets: adsetView,
                                ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
                            };
                        } else {
                            const res = await metaDuplicateCampaignWithObjective(accountId, plan, dupStatus);
                            const hasFailures = res.failures.length > 0;
                            result = {
                                success: !hasFailures, partial: hasFailures,
                                account: acctInfo.name,
                                source:  { id: camp.id, name: camp.name },
                                new_campaign_id: res.new_campaign_id,
                                new_name: copyName, new_status: plan.campaign.body.status,
                                objective: args.objective,
                                id_map: res.id_map,
                                copied: { ad_sets: res.id_map.adsets.length, ads: res.id_map.ads.length },
                                ad_sets: adsetView,
                                ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
                            };
                            if (hasFailures) {
                                result.failures = res.failures;
                                result.warning = `${res.failures.length} object(s) failed. The new campaign exists but is incomplete — review failures and finish manually.`;
                            }
                        }
                    } else {
                    const tree = await metaReadCampaignTree(camp.id);
                    const totalAds = tree.adsets.reduce((sum, s) => sum + (s.ads?.length || 0), 0);

                    if (!confirm) {
                        result = {
                            dry_run:    true,
                            message:    "DRY RUN — set confirm=true to create the copy",
                            account:    acctInfo.name,
                            source:     { id: camp.id, name: camp.name, status: camp.status },
                            new_name:   copyName,
                            new_status: dupStatus,
                            overrides:  {
                                start_time:      args.start_time || "(inherit from source)",
                                stop_time:       args.stop_time || "(inherit from source)",
                                daily_budget:    args.daily_budget != null ? `$${args.daily_budget}` : "(inherit from source)",
                                lifetime_budget: args.lifetime_budget != null ? `$${args.lifetime_budget}` : "(inherit from source)",
                            },
                            objects_to_copy: {
                                campaigns: 1,
                                ad_sets:   tree.adsets.length,
                                ads:       totalAds,
                                total_api_calls: 1 + tree.adsets.length + totalAds,
                            },
                            ad_sets: tree.adsets.map(s => ({
                                name: s.name,
                                ads:  (s.ads || []).map(a => a.name),
                            })),
                        };
                    } else {
                        const res = await metaDuplicateCampaign(camp.id, copyName, dupStatus, {
                            start_time:      args.start_time,
                            stop_time:       args.stop_time,
                            daily_budget:    args.daily_budget,
                            lifetime_budget: args.lifetime_budget,
                        });
                        const hasFailures = res.failures.length > 0;
                        result = {
                            success:        !hasFailures,
                            partial:        hasFailures,
                            account:        acctInfo.name,
                            source:         { id: camp.id, name: camp.name },
                            new_campaign_id: res.new_campaign_id,
                            new_name:       copyName,
                            new_status:     dupStatus,
                            id_map:         res.id_map,
                            copied:         {
                                ad_sets: res.id_map.adsets.length,
                                ads:     res.id_map.ads.length,
                            },
                        };
                        if (hasFailures) {
                            result.failures = res.failures;
                            result.warning = `${res.failures.length} object(s) failed to copy. The new campaign exists but is incomplete — review failures and finish manually.`;
                        }
                    }
                    }
                }
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "list_meta_media") {
        const search    = (args.account_name || "").toLowerCase();
        const mediaType = args.media_type || "both";
        const nameFilter = (args.name_filter || "").toLowerCase();

        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, acctInfo] = acctMatch;
            try {
                const out = { account: acctInfo.name };
                if (mediaType === "image" || mediaType === "both") {
                    const images = await metaGetAll(`${accountId}/adimages`, {
                        fields: "hash,name,url,width,height,created_time",
                    });
                    out.images = nameFilter
                        ? images.filter(i => (i.name || "").toLowerCase().includes(nameFilter))
                        : images;
                }
                if (mediaType === "video" || mediaType === "both") {
                    const videos = await metaGetAll(`${accountId}/advideos`, {
                        fields: "id,title,length,picture,created_time,format{filter,width,height}",
                    });
                    const { videoDimensions } = require('./src/meta-placement-videos');
                    out.videos = (nameFilter
                        ? videos.filter(v => (v.title || "").toLowerCase().includes(nameFilter))
                        : videos
                    ).map(({ format, ...v }) => ({ ...v, ...videoDimensions({ format }) }));
                }
                result = out;
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "upload_meta_media") {
        const search  = (args.account_name || "").toLowerCase();
        const confirm = args.confirm === true;
        const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "bmp", "tiff"]);
        const VIDEO_EXTS = new Set(["mp4", "mov", "avi", "wmv", "flv", "mkv", "webm"]);

        if (!args.files?.length && !args.folder) {
            result = { error: "Provide files (at least one) or a Google Drive folder link." };
        } else {
            const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!acctMatch) {
                result = { error: acctMatchErr };
            } else {
                const [accountId, acctInfo] = acctMatch;
                try {
                    const fileMeta = [];
                    const { entries, errors } = await expandDriveInputs({ folder: args.folder, files: args.files || [], match: args.match, aspects: args.aspects });
                    for (const f of entries) {
                        // Private Drive files (folder listing or file link with Drive auth):
                        // metadata now, bytes downloaded only on confirm.
                        if (f.drive_file) {
                            const d = f.drive_file;
                            if (d.type === "image" && d.size > metaMedia.MAX_IMAGE_BYTES) { errors.push({ source: f.source, error: `Image is ${d.size_label}; Meta's limit is 30 MB` }); continue; }
                            fileMeta.push({
                                source: f.source, name: f.name || d.name, type: d.type, isUrl: false, isBase64: false,
                                drive_id: d.id, drive_file: d, provider: "google_drive", content_type: d.mime_type,
                                width: d.width, height: d.height, aspect: d.fit.aspect, placements: d.fit.meta,
                                size: d.size, sizeLabel: d.size_label || "(unknown)",
                            });
                            continue;
                        }
                        const isBase64 = !!f.base64_data;
                        const isUrl = !isBase64 && f.source && (f.source.startsWith("http://") || f.source.startsWith("https://"));
                        const isLocal = !isBase64 && !isUrl;

                        if (isBase64 && !f.name) {
                            errors.push({ source: "(base64)", error: "name with file extension is required when using base64_data" });
                            continue;
                        }
                        if (!isBase64 && !f.source) {
                            errors.push({ source: "(missing)", error: "Either source or base64_data is required" });
                            continue;
                        }

                        // Google Drive / Dropbox share links: download now so content-type
                        // (and image dimensions) are validated in the dry run too.
                        const share = isUrl ? metaMedia.resolveShareLink(f.source) : null;
                        if (share) {
                            try {
                                const dl = await metaMedia.downloadMedia(share.url, { fetch: fetchFn });
                                const shareName = f.name || dl.filename || `${share.provider}-${share.file_id || "file"}.${metaMedia.extensionFor(dl.contentType)}`;
                                const dims = dl.mediaType === "image" ? await metaMedia.describeImage(dl.buffer) : null;
                                if (dl.mediaType === "image" && dl.buffer.length > metaMedia.MAX_IMAGE_BYTES) throw new Error(`Image is ${dl.buffer.length} bytes; Meta's limit is 30 MB`);
                                fileMeta.push({
                                    source: f.source, name: shareName, type: dl.mediaType, isUrl: false, isBase64: false,
                                    buffer: dl.buffer, provider: share.provider, content_type: dl.contentType,
                                    width: dims?.width ?? null, height: dims?.height ?? null,
                                    size: dl.buffer.length, sizeLabel: dl.buffer.length > 1048576 ? `${(dl.buffer.length / 1048576).toFixed(1)} MB` : `${(dl.buffer.length / 1024).toFixed(0)} KB`,
                                });
                            } catch (e) {
                                errors.push({ source: f.source, error: `${share.provider}: ${e.message}` });
                            }
                            continue;
                        }

                        const nameSource = isBase64 ? f.name : f.source;
                        const ext = path.extname(nameSource).replace(".", "").toLowerCase();
                        const displayName = f.name || path.basename(f.source);
                        const mediaType = IMAGE_EXTS.has(ext) ? "image" : VIDEO_EXTS.has(ext) ? "video" : null;

                        if (!mediaType) {
                            errors.push({ source: nameSource, error: `Unsupported format '.${ext}'. Images: ${[...IMAGE_EXTS].join(", ")}. Videos: ${[...VIDEO_EXTS].join(", ")}.` });
                            continue;
                        }

                        let size = null;
                        if (isBase64) {
                            size = Math.round(f.base64_data.length * 3 / 4);
                        } else if (isLocal) {
                            const resolved = path.isAbsolute(f.source) ? f.source : path.resolve(f.source);
                            if (!fs.existsSync(resolved)) {
                                errors.push({ source: f.source, error: "File not found" });
                                continue;
                            }
                            const stat = fs.statSync(resolved);
                            size = stat.size;
                        }

                        let dims = null;
                        if (mediaType === "image" && !isUrl) {
                            try {
                                const bytes = isBase64 ? Buffer.from(f.base64_data, "base64")
                                    : fs.readFileSync(path.isAbsolute(f.source) ? f.source : path.resolve(f.source));
                                dims = await metaMedia.describeImage(bytes);
                            } catch (e) {
                                errors.push({ source: nameSource, error: `Not a readable image: ${e.message}` });
                                continue;
                            }
                        }

                        fileMeta.push({
                            source: f.source || "(base64)",
                            name: displayName,
                            type: mediaType,
                            isUrl,
                            isBase64,
                            base64_data: isBase64 ? f.base64_data : null,
                            width: dims?.width ?? null,
                            height: dims?.height ?? null,
                            size,
                            sizeLabel: size ? (size > 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${(size / 1024).toFixed(0)} KB`) : "(URL)",
                        });
                    }

                    if (errors.length && fileMeta.length === 0) {
                        result = { error: "All files failed validation", details: errors };
                    } else if (!confirm) {
                        result = {
                            dry_run: true,
                            account: acctInfo.name,
                            files: fileMeta.map(f => ({
                                name: f.name, source: f.source, type: f.type, size: f.sizeLabel,
                                ...(f.type === "image" ? { width: f.width, height: f.height } : {}),
                                ...(f.provider ? { provider: f.provider, content_type: f.content_type } : {}),
                                ...(f.aspect ? { aspect: f.aspect, placements: f.placements } : {}),
                                status: "ready",
                            })),
                            message: `${fileMeta.length} file(s) ready to upload. Set confirm=true to proceed.`,
                        };
                        if (errors.length) result.errors = errors;
                    } else {
                        const uploaded = [];
                        const failed = [];

                        // Helper: get a Buffer from base64, local path, or null (for URL uploads)
                        function getFileBuffer(f) {
                            if (f.buffer) return f.buffer;
                            if (f.isBase64) return Buffer.from(f.base64_data, "base64");
                            if (!f.isUrl) {
                                const resolved = path.isAbsolute(f.source) ? f.source : path.resolve(f.source);
                                return fs.readFileSync(resolved);
                            }
                            return null;
                        }

                        for (const f of fileMeta) {
                            try {
                                if (f.drive_id && !f.buffer) f.buffer = (await driveClient.download(f.drive_id, { known: f.drive_file, maxBytes: f.type === "image" ? metaMedia.MAX_IMAGE_BYTES : undefined })).buffer;
                                if (f.type === "image") {
                                    if (f.isUrl) {
                                        const res = await metaPost(`${accountId}/adimages`, { url: f.source });
                                        const imgData = res.images ? Object.values(res.images)[0] : res;
                                        let dims = { width: null, height: null };
                                        try { dims = await metaImageDimensions(accountId, imgData.hash); } catch (_) { /* hash is what matters */ }
                                        uploaded.push({ name: f.name, type: "image", image_hash: imgData.hash, width: dims.width, height: dims.height, status: "ready" });
                                    } else {
                                        const { hash } = await metaUploadImageBuffer(accountId, getFileBuffer(f), f.name);
                                        uploaded.push({ name: f.name, type: "image", image_hash: hash, width: f.width, height: f.height, status: "ready" });
                                    }
                                } else {
                                    let videoId;
                                    if (f.isUrl) {
                                        const res = await metaPost(`${accountId}/advideos`, { file_url: f.source, title: f.name });
                                        videoId = res.id;
                                    } else {
                                        const fileBuffer = getFileBuffer(f);
                                        const blob = new Blob([fileBuffer]);
                                        const formData = new FormData();
                                        formData.append("access_token", META_ACCESS_TOKEN);
                                        formData.append("title", f.name);
                                        formData.append("source", blob, f.name);
                                        const resp = await fetchFn(
                                            `https://graph.facebook.com/${META_API_VERSION}/${accountId}/advideos`,
                                            { method: "POST", body: formData }
                                        );
                                        const data = await resp.json();
                                        if (data.error) throw new Error(data.error.message);
                                        videoId = data.id;
                                    }
                                    // Poll for video processing status
                                    let videoStatus = "processing";
                                    const deadline = Date.now() + 120000;
                                    while (videoStatus === "processing" && Date.now() < deadline) {
                                        await new Promise(r => setTimeout(r, 3000));
                                        const statusRes = await metaGet(videoId, { fields: "status" });
                                        videoStatus = statusRes.status?.video_status || "processing";
                                    }
                                    uploaded.push({
                                        name: f.name, type: "video", video_id: videoId, status: videoStatus,
                                        ...(videoStatus === "processing" ? { note: "Still processing — will be available shortly in Ads Manager." } : {}),
                                        ...(videoStatus === "error" ? { note: "Processing failed. Check Ads Manager or retry." } : {}),
                                    });
                                }
                            } catch (e) {
                                failed.push({ name: f.name, source: f.source, error: e.message });
                            }
                        }

                        result = {
                            success: failed.length === 0,
                            account: acctInfo.name,
                            uploaded,
                            summary: `${uploaded.length} file(s) uploaded. Use image_hash / video_id values in create_meta_campaign.`,
                        };
                        if (failed.length) result.failed = failed;
                        if (errors.length) result.validation_errors = errors;
                    }
                } catch (e) {
                    result = { error: e.message };
                }
            }
        }

    } else if (name === "upload_meta_media_chunk") {
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, acctInfo] = acctMatch;
            try {
                let staged;
                if (args.data != null) {
                    if (args.chunk_index == null || args.total_chunks == null) throw new Error("chunk_index and total_chunks are required with data.");
                    staged = metaChunkUploads.put({ upload_id: args.upload_id, account_id: accountId, chunk_index: args.chunk_index, total_chunks: args.total_chunks, data: args.data, name: args.name });
                } else {
                    staged = metaChunkUploads.status(args.upload_id, accountId);
                    if (!staged) throw new Error(`No staged upload '${args.upload_id}' for ${acctInfo.name} (uploads expire 30 min after the first chunk).`);
                }
                if (!staged.complete) {
                    result = { account: acctInfo.name, ...staged, status: "staged", message: `${staged.received}/${staged.total_chunks} chunks received.` };
                } else {
                    const { buffer, name: stagedName } = metaChunkUploads.assemble(args.upload_id, accountId);
                    let dims;
                    try { dims = await metaMedia.describeImage(buffer); }
                    catch (e) { metaChunkUploads.discard(args.upload_id); throw new Error(`Reassembled data is not a readable image (${e.message}); upload discarded — resend all chunks.`); }
                    const fileName = stagedName || `${args.upload_id}.${dims.format === "jpeg" ? "jpg" : dims.format}`;
                    const size = buffer.length > 1048576 ? `${(buffer.length / 1048576).toFixed(1)} MB` : `${(buffer.length / 1024).toFixed(0)} KB`;
                    if (args.confirm !== true) {
                        result = {
                            dry_run: true, account: acctInfo.name, upload_id: args.upload_id,
                            file: { name: fileName, type: "image", format: dims.format, width: dims.width, height: dims.height, size },
                            expires_at: staged.expires_at,
                            message: "All chunks received. Call again with upload_id + confirm=true (no data) to upload.",
                        };
                    } else {
                        const { hash } = await metaUploadImageBuffer(accountId, buffer, fileName);
                        metaChunkUploads.discard(args.upload_id);
                        result = {
                            success: true, account: acctInfo.name,
                            uploaded: [{ name: fileName, type: "image", image_hash: hash, width: dims.width, height: dims.height, size, status: "ready" }],
                            summary: "Uploaded. Use image_hash in create_meta_campaign.",
                        };
                    }
                }
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "list_drive_creative") {
        try {
            let folderId, folderLabel;
            if (args.folder) {
                const link = driveCreative.parseDriveLink(args.folder);
                if (!link || link.kind === "file") throw new Error("folder must be a Google Drive folder link or folder ID");
                folderId = link.id; folderLabel = args.folder;
            } else if (args.account_name) {
                const root = process.env.CREATIVE_DRIVE_ROOT_ID;
                if (!root) throw new Error("CREATIVE_DRIVE_ROOT_ID is not set — pass a folder link instead, or set it to the Drive ID of the Creative root folder.");
                const q = args.account_name.toLowerCase();
                const acct = [...Object.values(META_ACCOUNTS), ...Object.values(GOOGLE_ACCOUNTS)].find(i => i.name?.toLowerCase().includes(q));
                const clientName = acct?.name || args.account_name;
                let { folder, candidates } = await driveClient.findChildFolder(root, clientName);
                if (!folder && acct) ({ folder, candidates } = await driveClient.findChildFolder(root, args.account_name));
                if (!folder) throw new Error(`No single client folder matching '${clientName}' in the creative root. Folders: ${(candidates || []).slice(0, 40).join(", ") || "(none)"}`);
                folderId = folder.id; folderLabel = `Creative/${folder.name}`;
                if (args.subfolder) {
                    const sub = await driveClient.findChildFolder(folder.id, args.subfolder);
                    if (!sub.folder) throw new Error(`No single subfolder matching '${args.subfolder}' in ${folderLabel}. Subfolders: ${(sub.candidates || []).join(", ") || "(none)"}`);
                    folderId = sub.folder.id; folderLabel += `/${sub.folder.name}`;
                }
            } else {
                throw new Error("Provide folder (Drive link/ID) or account_name.");
            }
            const listed = await driveClient.listMedia(folderId, { recursive: args.recursive !== false });
            const files = args.match ? listed.files.filter(f => `${f.folder}/${f.name}`.toLowerCase().includes(args.match.toLowerCase())) : listed.files;
            const byAspect = {};
            for (const f of files) byAspect[f.fit.aspect || "unknown"] = (byAspect[f.fit.aspect || "unknown"] || 0) + 1;
            result = {
                folder: folderLabel, folder_id: folderId,
                total_files: files.length, by_aspect: byAspect,
                subfolders: listed.subfolders,
                concepts: driveCreative.groupByConcept(files).map(g => ({
                    concept: g.concept, aspects: g.aspects,
                    ...(g.missing_meta.length ? { missing_meta_sizes: g.missing_meta } : {}),
                    files: g.files.map(f => ({ name: f.name, type: f.type, width: f.width, height: f.height, size: f.size_label,
                        ...(f.duration_sec ? { duration_sec: f.duration_sec } : {}),
                        aspect: f.fit.aspect, meta: f.fit.meta, google: f.fit.google,
                        ...(f.fit.display_banner ? { display_banner: f.fit.display_banner } : {}),
                        ...(f.fit.warning ? { warning: f.fit.warning } : {}), ...(f.fit.google_note ? { google_note: f.fit.google_note } : {}),
                        drive_id: f.id, modified: f.modified })),
                })),
                ...(listed.skipped_non_media ? { skipped_non_media: listed.skipped_non_media } : {}),
                next: `Upload with upload_meta_media / upload_google_image_assets: folder="${folderId}" (add match/aspects to narrow).`,
            };
        } catch (e) {
            result = { error: e.message };
        }

    } else if (name === "upload_google_image_assets") {
        const confirm = args.confirm === true;
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(GOOGLE_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: confirm });
        if (!args.files?.length && !args.folder) {
            result = { error: "Provide files (at least one) or a Google Drive folder link." };
        } else if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [cid, info] = acctMatch;
            try {
                const { entries, errors } = await expandDriveInputs({ folder: args.folder, files: args.files || [], match: args.match, aspects: args.aspects });
                const items = [];
                for (const f of entries) {
                    try {
                        let item;
                        if (f.drive_file) {
                            const d = f.drive_file;
                            if (d.type !== "image") throw new Error("Not an image (Google video assets must be YouTube)");
                            item = { source: f.source, name: f.name || d.name, drive_id: d.id, drive_file: d, width: d.width, height: d.height, size: d.size, size_label: d.size_label };
                        } else {
                            let buffer, fname = f.name;
                            if (f.base64_data) {
                                if (!f.name) throw new Error("name is required with base64_data");
                                buffer = Buffer.from(f.base64_data, "base64");
                            } else if (/^https?:\/\//.test(f.source || "")) {
                                const dl = await metaMedia.downloadMedia(metaMedia.resolveShareLink(f.source)?.url || f.source, { fetch: fetchFn, maxBytes: driveCreative.GOOGLE_MAX_IMAGE_BYTES * 4 });
                                if (dl.mediaType !== "image") throw new Error("Not an image");
                                buffer = dl.buffer; fname = fname || dl.filename || path.basename(new URL(f.source).pathname);
                            } else if (f.source) {
                                const resolved = path.isAbsolute(f.source) ? f.source : path.resolve(f.source);
                                if (!fs.existsSync(resolved)) throw new Error("File not found");
                                buffer = fs.readFileSync(resolved); fname = fname || path.basename(resolved);
                            } else throw new Error("source or base64_data is required");
                            const dims = await metaMedia.describeImage(buffer);
                            item = { source: f.source || "(base64)", name: fname, buffer, width: dims.width, height: dims.height, size: buffer.length,
                                size_label: buffer.length > 1048576 ? `${(buffer.length / 1048576).toFixed(1)} MB` : `${Math.round(buffer.length / 1024)} KB` };
                        }
                        const fit = driveCreative.placementFit({ width: item.width, height: item.height, mediaType: "image", size: item.size });
                        if (!fit.google.length) throw new Error(`${item.width}x${item.height} (${fit.aspect}) fits no Google image spec`);
                        if (item.size > driveCreative.GOOGLE_MAX_IMAGE_BYTES) throw new Error(`${item.size_label} is over Google's 5 MB image limit`);
                        items.push({ ...item, aspect: fit.aspect, fields: fit.google });
                    } catch (e) {
                        errors.push({ source: f.source || f.name || "(base64)", error: e.message });
                    }
                }
                const view = i => ({ name: i.name, source: i.source, width: i.width, height: i.height, size: i.size_label, aspect: i.aspect, fits: i.fields });
                if (!items.length) {
                    result = { error: "No uploadable images", details: errors };
                } else if (!confirm) {
                    result = { dry_run: true, account: info.name, images: items.map(view),
                        message: `${items.length} image(s) ready. Set confirm=true to create the assets.`, ...(errors.length ? { skipped: errors } : {}) };
                } else {
                    const { token, error: authErr } = await getGoogleAccessToken(cid);
                    if (authErr) throw new Error(`Auth: ${authErr}`);
                    const uploaded = [], failed = [];
                    for (const i of items) {
                        try {
                            const buffer = i.buffer || (await driveClient.download(i.drive_id, { known: i.drive_file, maxBytes: driveCreative.GOOGLE_MAX_IMAGE_BYTES })).buffer;
                            const res = await googleMutateOps(token, cid, info.mcc, [{
                                assetOperation: { create: { name: i.name, type: "IMAGE", imageAsset: { data: buffer.toString("base64") } } },
                            }]);
                            uploaded.push({ ...view(i), resource_name: res[0]?.assetResult?.resourceName || null });
                        } catch (e) {
                            failed.push({ name: i.name, source: i.source, error: e.message });
                        }
                    }
                    result = {
                        success: failed.length === 0, account: info.name, uploaded,
                        summary: `${uploaded.length} image asset(s) created. MARKETING_IMAGE → marketing_images, SQUARE_MARKETING_IMAGE → square_marketing_images, LOGO → logo_assets in create_pmax_campaign.`,
                        ...(failed.length ? { failed } : {}), ...(errors.length ? { skipped: errors } : {}),
                    };
                }
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "search_meta_interests") {
        if (!args.query) {
            result = { error: "query is required" };
        } else {
            try {
                result = { interests: await metaSearchInterests(args.query) };
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "list_meta_audiences") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, acctInfo] = acctMatch;
            try {
                const audiences = await metaGetAll(`${accountId}/customaudiences`, {
                    fields: "id,name,subtype,description",
                });
                result = {
                    account: acctInfo.name,
                    audiences: audiences.map(a => ({
                        id: a.id, name: a.name,
                        subtype: a.subtype,
                        description: a.description,
                    })),
                };
            } catch (e) {
                result = { error: e.message };
            }
        }

    } else if (name === "create_meta_campaign") {
        const search  = (args.account_name || "").toLowerCase();
        const confirm = args.confirm === true;
        const cbo     = args.cbo !== false;

        // Support "existing:<campaign_id>" in campaign_name to add ads to an existing campaign
        const existingCampaignId = args.existing_campaign_id || (args.campaign_name?.startsWith("existing:") ? args.campaign_name.split(":")[1] : null);
        const isExisting = !!existingCampaignId;
        const needsCampaignBudget = cbo && !isExisting;
        if (!isExisting && (!args.campaign_name || !args.objective || (needsCampaignBudget && !args.daily_budget && !args.lifetime_budget))) {
            result = { error: "campaign_name, objective, daily_budget or lifetime_budget are required (or pass existing_campaign_id to add to an existing campaign). When cbo=false, budget is set per ad set instead." };
        } else if (!args.ad_sets?.length) {
            result = { error: "At least one ad_set is required." };
        } else if (needsCampaignBudget && args.daily_budget < 1) {
            result = { error: "daily_budget must be at least $1.00 (Meta minimum)." };
        } else {
            const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
            if (!acctMatch) {
                result = { error: acctMatchErr };
            } else {
                const [accountId, acctInfo] = acctMatch;
                const allAdsUseCreativeId = (args.ad_sets || []).every(s => (s.ads || []).every(a => a.creative_id));
                const warnings = [];
                let pageId = acctInfo.page_id || null;
                let pageSource = pageId ? "accounts.json" : null;
                let pageError = null;
                if (args.page_id || !allAdsUseCreativeId) {
                    const page = await metaBuild.resolveMetaPageId({
                        accountId, accountName: acctInfo.name, explicit: args.page_id, configured: acctInfo.page_id, metaGet,
                    });
                    if (page.error) pageError = page;
                    else { pageId = page.page_id; pageSource = page.source; warnings.push(...page.warnings); }
                }
                if (pageError) {
                    result = { error: pageError.error, ...(pageError.pages ? { available_pages: pageError.pages } : {}) };
                } else {
                    try {
                        const restricted = (args.special_ad_categories || []).some(c => metaBuild.RESTRICTED_CATEGORIES.has(c));
                        const sacCountry = args.special_ad_category_country || (args.special_ad_categories?.length ? ["US"] : undefined);

                        // Resolve targeting and validate once — the dry run and the build share this plan.
                        const plan = [];
                        const validationErrors = [];
                        for (const [i, adSetDef] of args.ad_sets.entries()) {
                            const where = `ad_sets[${i}] '${adSetDef.name}'`;
                            const creativeCheck = metaBuild.validateAdSetCreatives(adSetDef, i);
                            validationErrors.push(...creativeCheck.errors);
                            warnings.push(...creativeCheck.warnings);
                            for (const [j, ad] of (adSetDef.ads || []).entries()) {
                                if (!ad.placement_videos?.length || !ad.video_id) continue;
                                const placementVideos = require('./src/meta-placement-videos');
                                const adWhere = `${where} ads[${j}] '${ad.name}'`;
                                const checked = await placementVideos.inspectVideos([ad.video_id, ...ad.placement_videos.map(v => v.video_id)], { accountId: metaActId(accountId), get: metaGet, getAll: metaGetAll });
                                validationErrors.push(...checked.errors.map(e => `${adWhere}: ${e}`));
                                warnings.push(...checked.warnings.map(w => `${adWhere}: ${w}`));
                                warnings.push(...placementVideos.aspectWarnings(ad.placement_videos, checked.videos).map(w => `${adWhere}: ${w}`));
                            }
                            if (adSetDef.existing_adset_id || adSetDef.name?.startsWith("existing:")) {
                                plan.push({ spec: null, geo_resolution: null, sac: null });
                                continue;
                            }
                            const built = await buildMetaTargetingSpec(adSetDef.targeting || {}, adSetDef.targeting_raw);
                            warnings.push(...built.warnings.map(w => `${where}: ${w}`));
                            validationErrors.push(...built.errors.map(e => `${where}: ${e}`));
                            const sac = restricted ? await metaBuild.reviewSpecialAdCategoryTargeting({
                                categories: args.special_ad_categories, targeting: adSetDef.targeting || {}, spec: built.spec,
                                getAudience: id => metaGet(id, { fields: "id,name,subtype" }),
                            }) : null;
                            if (sac) warnings.push(...sac.issues.map(x => `${where} [${sac.categories.join("/")}]: ${x.message}`));
                            plan.push({ spec: built.spec, geo_resolution: built.geo_resolution, sac });
                        }

                        if (validationErrors.length) {
                            result = {
                                error: `Validation failed — nothing was ${confirm ? "created" : "planned"}. Fix validation_errors and retry.`,
                                validation_errors: validationErrors,
                                ...(warnings.length ? { warnings } : {}),
                            };
                        } else if (!confirm) {
                            const adSetPreviews = args.ad_sets.map((adSetDef, i) => {
                                const { spec: targetingSpec, geo_resolution: geoResolution, sac } = plan[i];
                                const ads = (adSetDef.ads || []).map(ad => {
                                    if (ad.placement_videos?.length) {
                                        const placementVideos = require('./src/meta-placement-videos');
                                        const { variants } = placementVideos.validateVideoVariants(ad.placement_videos);
                                        const thumb = (videoId, hash) => ({ thumbnail_hash: hash || `<auto thumbnail of ${videoId}>` });
                                        return {
                                            name: ad.name,
                                            creative_type: "placement_video",
                                            asset_feed_spec: placementVideos.buildPlacementVideoFeedSpec({
                                                defaultVideo: { video_id: ad.video_id, ...thumb(ad.video_id, ad.image_hash) },
                                                variants: variants.map(v => ({ ...v, ...thumb(v.video_id, v.image_hash) })),
                                                copy: { body: ad.primary_text, title: ad.headline, description: ad.description || "", link: ad.url, cta: ad.cta || "LEARN_MORE" },
                                            }),
                                            url_tags: ad.url_tags || adSetDef.url_tags || DEFAULT_META_URL_TAGS,
                                        };
                                    }
                                    if (ad.asset_feed_spec) {
                                        return {
                                            name: ad.name,
                                            creative_type: adSetDef.is_dynamic_creative ? "dynamic_creative" : "flexible_format",
                                            asset_feed_spec: metaBuild.buildAssetFeedSpec(ad, { dynamicCreative: !!adSetDef.is_dynamic_creative }),
                                            url_tags: ad.url_tags || adSetDef.url_tags || DEFAULT_META_URL_TAGS,
                                        };
                                    }
                                    if (ad.creative_id) return metaAdsets.existingCreativePreview(ad);
                                    return {
                                        name: ad.name,
                                        headline: ad.headline,
                                        cta: ad.cta || "LEARN_MORE",
                                        creative_type: ad.video_id ? "video" : "image",
                                        image_hash: ad.image_hash || null,
                                        video_id: ad.video_id || null,
                                    };
                                });
                                if (!targetingSpec) return { name: adSetDef.name, existing_adset_id: adSetDef.existing_adset_id || adSetDef.name.split(":")[1], ads };

                                const targetingSummary = [];
                                if (geoResolution?.length) {
                                    targetingSummary.push(geoResolution.map(r => `${r.name}${r.region ? `, ${r.region}` : ""} (${r.type} ${r.key}${r.radius ? ` +${r.radius}mi` : ""})`).join("; "));
                                } else if (targetingSpec.geo_locations?.countries?.length) {
                                    targetingSummary.push(`countries: ${targetingSpec.geo_locations.countries.join(", ")}`);
                                } else if (targetingSpec.geo_locations?.cities?.length) {
                                    const c = targetingSpec.geo_locations.cities[0];
                                    targetingSummary.push(`${adSetDef.targeting?.geo || `city key ${c.key}`} +${c.radius}mi`);
                                }
                                if (targetingSpec.age_min || targetingSpec.age_max) {
                                    targetingSummary.push(`ages ${targetingSpec.age_min || 18}-${targetingSpec.age_max || 65}`);
                                }
                                const flexInterests = (targetingSpec.flexible_spec || []).flatMap(g => g.interests || []);
                                const flexBehaviors = (targetingSpec.flexible_spec || []).flatMap(g => g.behaviors || []);
                                if (flexInterests.length) targetingSummary.push(`interests: ${flexInterests.map(i => i.name || i.id).join(", ")}`);
                                if (flexBehaviors.length) targetingSummary.push(`behaviors: ${flexBehaviors.map(b => b.name || b.id).join(", ")}`);
                                targetingSummary.push(...metaAdsets.audienceLine(targetingSpec));
                                // Derived from the final merged spec, so targeting_raw placements show up.
                                targetingSummary.push(`placements: ${metaAdsets.placementSummary(targetingSpec)}`);

                                return {
                                    name: adSetDef.name,
                                    optimization_goal: adSetDef.optimization_goal || "LINK_CLICKS",
                                    daily_budget: !cbo && adSetDef.daily_budget ? `$${adSetDef.daily_budget.toFixed(2)}` : "(CBO)",
                                    lifetime_budget: !cbo && adSetDef.lifetime_budget ? `$${adSetDef.lifetime_budget.toFixed(2)}` : undefined,
                                    bid_strategy: metaBuild.resolveAdSetBidStrategy(adSetDef, { cbo }) || "(campaign default)",
                                    bid_amount: adSetDef.bid_amount ? `$${adSetDef.bid_amount.toFixed(2)}` : null,
                                    roas_control: adSetDef.roas_control || null,
                                    is_dynamic_creative: !!adSetDef.is_dynamic_creative,
                                    targeting_summary: targetingSummary.join(". ") + ".",
                                    ...(geoResolution ? { geo_resolution: geoResolution } : {}),
                                    targeting_spec: targetingSpec,
                                    ...(sac ? { special_ad_category_review: sac } : {}),
                                    start_time: adSetDef.start_time || null,
                                    end_time: adSetDef.end_time || null,
                                    ads,
                                };
                            });

                            result = {
                                dry_run: true,
                                message: "DRY RUN. Set confirm=true to create. All objects will be PAUSED.",
                                account: acctInfo.name,
                                page_id: pageId,
                                page_source: pageSource,
                                planned: {
                                    campaign: existingCampaignId
                                        ? { existing_id: existingCampaignId, note: "Adding ads to existing campaign" }
                                        : {
                                            name: args.campaign_name,
                                            objective: args.objective,
                                            special_ad_categories: args.special_ad_categories || [],
                                            ...(sacCountry ? { special_ad_category_country: sacCountry } : {}),
                                            daily_budget: args.daily_budget ? `$${args.daily_budget.toFixed(2)}` : undefined,
                                            lifetime_budget: args.lifetime_budget ? `$${args.lifetime_budget.toFixed(2)}` : undefined,
                                            cbo,
                                            bid_strategy: cbo ? (args.campaign_bid_strategy || "LOWEST_COST_WITHOUT_CAP") : undefined,
                                        },
                                    ad_sets: adSetPreviews,
                                },
                            };
                            // Into an existing campaign, ask Meta to validate each new ad set
                            // (execution_options validate_only creates nothing), so a rejected
                            // promoted_object or destination_type shows up here, not mid-build.
                            if (existingCampaignId) {
                                for (const [i, adSetDef] of args.ad_sets.entries()) {
                                    if (!plan[i].spec) continue;
                                    const body = metaBuild.buildAdSetBody(adSetDef, { campaignId: existingCampaignId, cbo, targetingSpec: plan[i].spec });
                                    if (!body.promoted_object && body.optimization_goal === "OFFSITE_CONVERSIONS") {
                                        adSetPreviews[i].meta_validation = { status: "SKIPPED", reason: "No promoted_object; the build picks the account's pixel." };
                                        continue;
                                    }
                                    try {
                                        await metaPost(`${accountId}/adsets`, { ...body, execution_options: ["validate_only"] });
                                        adSetPreviews[i].meta_validation = { status: "PASSES" };
                                    } catch (e) {
                                        adSetPreviews[i].meta_validation = { status: "FAILS", error: e.message.split(" | Request body:")[0] };
                                    }
                                }
                                if (adSetPreviews.some(p => p.meta_validation?.status === "FAILS")) {
                                    warnings.push("Meta rejected at least one ad set in validate_only — see meta_validation. A confirmed build would fail there.");
                                }
                            }
                            if (warnings.length) result.warnings = warnings;
                        } else {
                            // Confirmed — create everything
                            const config = {
                                existing_campaign_id: existingCampaignId,
                                campaign_name: args.campaign_name,
                                objective: args.objective,
                                special_ad_categories: args.special_ad_categories || [],
                                special_ad_category_country: sacCountry,
                                daily_budget: args.daily_budget,
                                lifetime_budget: args.lifetime_budget,
                                campaign_bid_strategy: args.campaign_bid_strategy,
                                cbo,
                                ad_sets: args.ad_sets,
                                targeting_specs: plan.map(p => p.spec),
                            };
                            const res = await createMetaCampaignFull(accountId, pageId, config, acctInfo.instagram_account_id);
                            const totalAds = res.ad_sets.reduce((s, as) => s + as.ads.length, 0);
                            result = {
                                success: true,
                                account: acctInfo.name,
                                page_id: pageId,
                                page_source: pageSource,
                                campaign_id: res.campaign.id,
                                campaign_name: res.campaign.name,
                                ad_sets_created: res.ad_sets.length,
                                ads_created: totalAds,
                                status: "All objects PAUSED. Review in Ads Manager before enabling.",
                                details: res.ad_sets,
                            };
                            if (warnings.length) result.warnings = warnings;
                        }
                    } catch (e) {
                        result = { error: e.message };
                    }
                }
            }
        }

    } else if (name === "get_change_history") {
        const search       = (args.account_name || "").toLowerCase();
        const days         = args.days || 14;
        const resourceType = args.resource_type || null;

        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const events = await fetchChangeHistory(token, cid, info.mcc, days, resourceType);
                    const summary = {};
                    for (const e of events) {
                        const key = `${e.resource_type}:${e.operation}`;
                        summary[key] = (summary[key] || 0) + 1;
                    }
                    result = {
                        account:       info.name,
                        days_back:     days,
                        resource_type: resourceType || "all",
                        total_changes: events.length,
                        summary,
                        changes:       events,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_archived_changes") {
        if (!process.env.DATABASE_URL) {
            result = { error: "DATABASE_URL not configured — the change event archive requires Postgres." };
        } else {
            const search       = (args.account_name || "").toLowerCase();
            const days         = args.days || 90;
            const resourceType = args.resource_type || null;
            const searchText   = args.search ? args.search.toLowerCase() : null;

            const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
            if (!match) {
                result = { error: `No Google account matching '${args.account_name}'` };
            } else {
                const [cid, info] = match;
                try {
                    const { getPool, ensureSchema } = require("./src/archive/db");
                    await ensureSchema();
                    const db = getPool();
                    const params = [cid, `${Math.floor(Math.abs(days))} days`];
                    let where = `account_id = $1 AND change_date_time >= NOW() - $2::interval`;
                    if (resourceType) {
                        params.push(resourceType);
                        where += ` AND resource_type = $${params.length}`;
                    }
                    if (searchText) {
                        params.push(`%${searchText}%`);
                        where += ` AND (LOWER(change_resource_name) LIKE $${params.length} OR LOWER(changed_fields) LIKE $${params.length})`;
                    }
                    const { rows } = await db.query(
                        `SELECT change_date_time, resource_type, change_resource_name,
                                resource_change_operation, changed_fields, user_email,
                                campaign_name, ad_group_name, old_value, new_value
                         FROM change_events
                         WHERE ${where}
                         ORDER BY change_date_time DESC
                         LIMIT 500`,
                        params
                    );
                    const summary = {};
                    for (const r of rows) {
                        const key = `${r.resource_type}:${r.resource_change_operation}`;
                        summary[key] = (summary[key] || 0) + 1;
                    }
                    result = {
                        account:       info.name,
                        source:        "archive (Postgres)",
                        days_back:     days,
                        resource_type: resourceType || "all",
                        search:        searchText || "none",
                        total_changes: rows.length,
                        summary,
                        changes: rows.map(r => ({
                            timestamp:      r.change_date_time,
                            resource_type:  r.resource_type,
                            resource_name:  r.change_resource_name,
                            operation:      r.resource_change_operation,
                            changed_fields: r.changed_fields,
                            user_email:     r.user_email,
                            campaign:       r.campaign_name,
                            ad_group:       r.ad_group_name,
                            old_value:      r.old_value,
                            new_value:      r.new_value,
                        })),
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_bidding_strategy") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = args.campaign_name ? args.campaign_name.toLowerCase() : null;

        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const campaigns = await fetchBiddingStrategies(token, cid, info.mcc, campSearch);
                    result = {
                        account:        info.name,
                        campaign_count: campaigns.length,
                        campaigns,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "list_ad_groups") {
        const search     = (args.account_name || "").toLowerCase();
        const campSearch = args.campaign_name ? args.campaign_name.toLowerCase() : null;

        const match = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const adGroups = await listAdGroupsFull(token, cid, info.mcc, campSearch);
                    result = {
                        account:       info.name,
                        campaign_filter: campSearch || "all",
                        ad_group_count: adGroups.length,
                        ad_groups:     adGroups,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "run_health_check") {
        const weekly = !!args.weekly;
        const structural = !!args.structural;
        const accountFilter = args.account ? args.account.toLowerCase() : null;
        const platformFilter = args.platform || "both";

        const findings = [];
        const errors = [];
        let accountsChecked = 0;

        const pacingChecks = [];
        const checksRun = ["forecast_risk", "pacing_drift", "conversion_dry_spell", "cpa_roas_breach", "spend_anomaly", "zero_impressions", "budget_exhaustion", "campaign_delivery"];
        if (weekly) checksRun.push("impression_share_decay", "ctr_degradation", "meta_frequency", "quality_score");
        if (structural) checksRun.push("zero_spend_7d", "ad_disapprovals", "negative_keyword_conflicts");

        const addFinding = (severity, check, account, platform, message, data) =>
            findings.push({ severity, check, account, platform, message, data });

        // Reuse exactly the same scoped periods, phase budgets and forecasts as get_full_pacing.
        async function checkPacing(info, platform, read) {
            try {
                const row = await read();
                for (const error of [row.error, row.forecast_error, row.pacing_error, row.daily_budget_error?.error, row.campaign_budgets_error])
                    if (error) errors.push(info.name + " (" + platform + ") pacing: " + error);
                for (const f of forecastInputs.findings(row))
                    addFinding(f.severity, "forecast_risk", info.name, platform, f.message, f.data);
                if (row.flight || row.projected_month_end == null || row.pct_expected == null) return;
                const deviation = Math.round((row.pct_expected - 100) * 10) / 10;
                if (Math.abs(deviation) >= getHealthConfig(info).pacing_tolerance_pct) {
                    const projected = row.projected_month_end;
                    addFinding(Math.abs(deviation) > 25 ? "critical" : "warning", "pacing_drift", info.name, platform,
                        "Historical pace " + deviation + "% vs plan", { projected, budget: row.budget, deviation_pct: deviation });
                }
            } catch (error) { errors.push(info.name + " pacing: " + error.message); }
        }

        // Health thresholds live in accounts.json: per-account `health` overrides
        // merged over health_defaults. Every tracked account is checked unless it
        // sets health: false or is marked inactive (skipped, like get_full_pacing)
        // — so new clients are monitored the day they're added.
        const excludedSet = new Set();
        const pickAccounts = store => Object.entries(store).filter(([, info]) => {
            if (accountFilter && !info.name.toLowerCase().includes(accountFilter)) return false;
            if (getHealthConfig(info) === null || info.inactive) { excludedSet.add(info.name); return false; }
            return true;
        });

        // ── Google checks ────────────────────────────────────────────────
        if (platformFilter === "google" || platformFilter === "both") {
            for (const [cid, gAcct] of pickAccounts(GOOGLE_ACCOUNTS)) {
                const { token, error: authErr } = await getGoogleAccessToken(cid);
                if (authErr) {
                    errors.push(`${gAcct.name} (Google): Auth: ${authErr}`);
                    continue;
                }
                const hc = getHealthConfig(gAcct);
                const { budget: monthlyBudget } = getEffectiveBudget(gAcct, today);
                accountsChecked++;

                try {
                    // Single batch query: campaign-level daily metrics for all daily checks
                    const lookback = weekly ? daysAgo(30, yesterday) : daysAgo(8, yesterday);
                    const batchRows = await googleSearch(token, cid, gAcct.mcc, `
                        SELECT segments.date, campaign.name, campaign.status, campaign.advertising_channel_type,
                               metrics.cost_micros, metrics.impressions, metrics.clicks,
                               metrics.conversions, metrics.conversions_value,
                               metrics.ctr, metrics.search_impression_share,
                               metrics.search_budget_lost_impression_share
                        FROM campaign
                        WHERE segments.date BETWEEN '${lookback}' AND '${yesterday}'
                          AND campaign.status = 'ENABLED'`);

                    // Aggregate by date for account-level metrics
                    const dailySpend = {}, dailyConversions = {}, dailyConvValue = {};
                    const dailyClicks = {}, dailyImpressions = {};
                    // Campaign-level data for yesterday
                    const campYesterday = [];
                    // Campaign-level CTR: 7d and 30d windows
                    const campCtr7d = {}, campCtr30d = {};
                    // IS tracking per date
                    const dailyIS = {};

                    for (const row of batchRows) {
                        const dt = row.segments.date;
                        const spend = parseInt(row.metrics?.costMicros || 0) / 1_000_000;
                        const imps = parseInt(row.metrics?.impressions || 0);
                        const clicks = parseInt(row.metrics?.clicks || 0);
                        const convs = parseFloat(row.metrics?.conversions || 0);
                        const convVal = parseFloat(row.metrics?.conversionsValue || 0);

                        dailySpend[dt] = (dailySpend[dt] || 0) + spend;
                        dailyConversions[dt] = (dailyConversions[dt] || 0) + convs;
                        dailyConvValue[dt] = (dailyConvValue[dt] || 0) + convVal;
                        dailyClicks[dt] = (dailyClicks[dt] || 0) + clicks;
                        dailyImpressions[dt] = (dailyImpressions[dt] || 0) + imps;

                        if (dt === yesterday) {
                            campYesterday.push({
                                name: row.campaign.name,
                                type: row.campaign.advertisingChannelType,
                                spend, imps, clicks, convs, convVal,
                                budgetLostIS: row.metrics?.searchBudgetLostImpressionShare ? parseFloat(row.metrics.searchBudgetLostImpressionShare) : null,
                                searchIS: row.metrics?.searchImpressionShare ? parseFloat(row.metrics.searchImpressionShare) : null,
                            });
                        }

                        // IS tracking
                        if (row.metrics?.searchImpressionShare != null) {
                            if (!dailyIS[dt]) dailyIS[dt] = { totalIS: 0, count: 0 };
                            dailyIS[dt].totalIS += parseFloat(row.metrics.searchImpressionShare);
                            dailyIS[dt].count++;
                        }

                        // CTR by campaign (Search only)
                        if (row.campaign.advertisingChannelType === "SEARCH") {
                            const cName = row.campaign.name;
                            const dtObj = new Date(dt + "T00:00:00Z");
                            const ydObj = new Date(yesterday + "T00:00:00Z");
                            const diffDays = Math.round((ydObj - dtObj) / 86400000);
                            if (diffDays < 7) {
                                if (!campCtr7d[cName]) campCtr7d[cName] = { clicks: 0, imps: 0 };
                                campCtr7d[cName].clicks += clicks;
                                campCtr7d[cName].imps += imps;
                            }
                            if (!campCtr30d[cName]) campCtr30d[cName] = { clicks: 0, imps: 0 };
                            campCtr30d[cName].clicks += clicks;
                            campCtr30d[cName].imps += imps;
                        }
                    }

                    if (monthlyBudget > 0)
                        pacingChecks.push(() => checkPacing(gAcct, "google", () => buildGoogleRow(token, pace_dom, dim, today, month_start, yesterday, cid, gAcct)));

                    // ── Check 2: Conversion dry spell ──
                    if (monthlyBudget > 0 || gAcct.health?.conversion_dry_spell_hours != null) {
                        const dryThreshold = hc.conversion_dry_spell_hours;
                        // Find most recent date with conversions
                        const sortedDates = Object.keys(dailyConversions).sort().reverse();
                        let lastConvDate = null;
                        for (const dt of sortedDates) {
                            if (dailyConversions[dt] > 0) { lastConvDate = dt; break; }
                        }
                        if (lastConvDate) {
                            const hoursSince = Math.round((new Date(yesterday + "T23:59:59Z") - new Date(lastConvDate + "T23:59:59Z")) / 3600000);
                            if (hoursSince > dryThreshold) {
                                addFinding("critical", "conversion_dry_spell", gAcct.name, "google",
                                    `No conversions in ${hoursSince} hours (threshold: ${dryThreshold}h)`,
                                    { last_conversion_date: lastConvDate, hours_since: hoursSince, threshold_hours: dryThreshold });
                            }
                        } else if (monthlyBudget > 0) {
                            addFinding("critical", "conversion_dry_spell", gAcct.name, "google",
                                `No conversions in trailing 7+ days`,
                                { last_conversion_date: null, threshold_hours: dryThreshold });
                        }
                    }

                    // ── Check 3: CPA/ROAS threshold breach ──
                    {
                        let spend7d = 0, convs7d = 0, convVal7d = 0;
                        for (let i = 0; i < 7; i++) {
                            const dt = daysAgo(i, yesterday);
                            spend7d += dailySpend[dt] || 0;
                            convs7d += dailyConversions[dt] || 0;
                            convVal7d += dailyConvValue[dt] || 0;
                        }
                        if (hc.cpa_target && convs7d > 0) {
                            const cpa7d = Math.round((spend7d / convs7d) * 100) / 100;
                            const tolerance = hc.cpa_tolerance_pct;
                            const breachPct = Math.round(((cpa7d - hc.cpa_target) / hc.cpa_target) * 100);
                            if (breachPct > tolerance) {
                                addFinding("warning", "cpa_roas_breach", gAcct.name, "google",
                                    `7-day CPA $${cpa7d} exceeds target $${hc.cpa_target} (+${breachPct}%)`,
                                    { metric: "cpa", actual: cpa7d, target: hc.cpa_target, breach_pct: breachPct });
                            }
                        }
                        if (hc.roas_target && spend7d > 0) {
                            const roas7d = Math.round((convVal7d / spend7d) * 100) / 100;
                            const tolerance = hc.roas_tolerance_pct;
                            const breachPct = Math.round(((hc.roas_target - roas7d) / hc.roas_target) * 100);
                            if (breachPct > tolerance) {
                                addFinding("warning", "cpa_roas_breach", gAcct.name, "google",
                                    `7-day ROAS ${roas7d}x below target ${hc.roas_target}x (-${breachPct}%)`,
                                    { metric: "roas", actual: roas7d, target: hc.roas_target, breach_pct: breachPct });
                            }
                        }
                    }

                    // ── Check 4: Spend spikes and drops ──
                    {
                        const anomaly = detectSpendAnomaly(dailySpend, yesterday);
                        if (anomaly) {
                            const sev = anomaly.type === "SPEND_SPIKE" && parseInt(anomaly.change) > 100 ? "critical" : "warning";
                            addFinding(sev, "spend_anomaly", gAcct.name, "google",
                                `${anomaly.type}: yesterday $${Math.round(anomaly.yesterday * 100) / 100} vs 7d avg $${anomaly.trailing_7d_avg} (${anomaly.change})`,
                                anomaly);
                        }
                    }

                    // ── Check 5: Zero-impression enabled campaigns ──
                    {
                        const zeroCamps = campYesterday.filter(c => c.imps === 0).map(c => c.name);
                        if (zeroCamps.length) {
                            addFinding("info", "zero_impressions", gAcct.name, "google",
                                `${zeroCamps.length} enabled campaign(s) with 0 impressions yesterday`,
                                { campaigns: zeroCamps });
                        }
                    }

                    // ── Check 6: Budget exhaustion ──
                    {
                        const exhausted = campYesterday.filter(c =>
                            c.budgetLostIS != null && c.budgetLostIS > (hc.budget_exhaustion_is_lost_pct || 20) / 100
                        );
                        if (exhausted.length) {
                            addFinding("warning", "budget_exhaustion", gAcct.name, "google",
                                `${exhausted.length} campaign(s) lost >20% impression share to budget yesterday`,
                                { campaigns: exhausted.map(c => ({ campaign: c.name, budget_lost_is: Math.round(c.budgetLostIS * 10000) / 100 + "%" })) });
                        }
                    }

                    // ── Check 6b: Campaign delivery collapse / throttled bid target ──
                    // Account-level spend can stay on pace while one campaign quietly stops
                    // serving (other campaigns absorb the budget), e.g. a tCPA set far below
                    // what the campaign's conversion goal actually costs. Spend isn't subject
                    // to conversion lag, so the last 7 days are safe to judge.
                    try {
                        const start = daysAgo(27, yesterday), recentStart = daysAgo(6, yesterday);
                        const rows = await googleSearch(token, cid, gAcct.mcc, `
                            SELECT segments.date, campaign.name, campaign.bidding_strategy_type,
                                   campaign.maximize_conversions.target_cpa_micros,
                                   campaign.target_cpa.target_cpa_micros,
                                   campaign.maximize_conversion_value.target_roas,
                                   campaign.target_roas.target_roas,
                                   campaign_budget.amount_micros,
                                   metrics.cost_micros, metrics.conversions
                            FROM campaign
                            WHERE segments.date BETWEEN '${start}' AND '${yesterday}'
                              AND campaign.status = 'ENABLED'`);
                        const camps = {};
                        for (const row of rows) {
                            const c = camps[row.campaign.name] ||= {
                                strategy: row.campaign.biddingStrategyType,
                                target_cpa: parseInt(row.campaign.maximizeConversions?.targetCpaMicros || row.campaign.targetCpa?.targetCpaMicros || 0) / 1_000_000 || null,
                                target_roas: parseFloat(row.campaign.maximizeConversionValue?.targetRoas || row.campaign.targetRoas?.targetRoas || 0) || null,
                                daily_budget: parseInt(row.campaignBudget?.amountMicros || 0) / 1_000_000,
                                recent: 0, prior: 0, prior_convs: 0,
                            };
                            const spend = parseInt(row.metrics?.costMicros || 0) / 1_000_000;
                            if (row.segments.date >= recentStart) c.recent += spend;
                            else { c.prior += spend; c.prior_convs += parseFloat(row.metrics?.conversions || 0); }
                        }
                        const r2 = n => Math.round(n * 100) / 100;
                        for (const [name, c] of Object.entries(camps)) {
                            if (c.daily_budget < 5) continue;
                            const recentAvg = c.recent / 7, priorAvg = c.prior / 21;
                            const budgetPct = Math.round((recentAvg / c.daily_budget) * 100);
                            const dropPct = priorAvg > 0 ? Math.round(((recentAvg - priorAvg) / priorAvg) * 100) : null;
                            const hasTarget = !!(c.target_cpa || c.target_roas);
                            const collapsed = priorAvg >= 5 && dropPct != null && dropPct <= hc.campaign_delivery_drop_pct;
                            const throttled = hasTarget && budgetPct < hc.campaign_underdelivery_pct;
                            if (!collapsed && !throttled) continue;
                            const target = c.target_cpa ? `tCPA $${c.target_cpa}` : c.target_roas ? `tROAS ${Math.round(c.target_roas * 100)}%` : null;
                            const priorCpa = c.prior_convs > 0 ? r2(c.prior / c.prior_convs) : null;
                            const why = [
                                collapsed ? `7d avg $${r2(recentAvg)}/day vs $${r2(priorAvg)}/day prior 21d (${dropPct}%)` : `7d avg $${r2(recentAvg)}/day`,
                                `${budgetPct}% of $${c.daily_budget}/day budget`,
                                target ? `${target}${c.target_cpa && priorCpa ? ` vs $${priorCpa} prior CPA` : ""} may be throttling bids — check target and conversion goal` : null,
                            ].filter(Boolean).join("; ");
                            addFinding(budgetPct < 10 ? "critical" : "warning", "campaign_delivery", gAcct.name, "google",
                                `"${name}" under-delivering: ${why}`,
                                { campaign: name, strategy: c.strategy, target_cpa: c.target_cpa, target_roas: c.target_roas,
                                  daily_budget: c.daily_budget, recent_7d_avg: r2(recentAvg), prior_21d_avg: r2(priorAvg),
                                  drop_pct: dropPct, budget_utilization_pct: budgetPct, prior_21d_cpa: priorCpa });
                        }
                    } catch (e) { errors.push(`${gAcct.name} campaign delivery check: ${e.message}`); }

                    // ── Weekly checks ──
                    if (weekly) {
                        // Check 7: Impression share decay
                        if (hc.impression_share_floor != null) {
                            const thisWeekDates = [], lastWeekDates = [];
                            for (let i = 0; i < 7; i++) thisWeekDates.push(daysAgo(i, yesterday));
                            for (let i = 7; i < 14; i++) lastWeekDates.push(daysAgo(i, yesterday));

                            const avgIS = (dates) => {
                                let total = 0, cnt = 0;
                                for (const dt of dates) {
                                    if (dailyIS[dt]) { total += dailyIS[dt].totalIS / dailyIS[dt].count; cnt++; }
                                }
                                return cnt > 0 ? Math.round((total / cnt) * 10000) / 100 : null;
                            };
                            const thisWeekIS = avgIS(thisWeekDates);
                            const lastWeekIS = avgIS(lastWeekDates);

                            if (thisWeekIS != null) {
                                const floor = hc.impression_share_floor;
                                if (thisWeekIS < floor) {
                                    addFinding("warning", "impression_share_decay", gAcct.name, "google",
                                        `Search IS ${thisWeekIS}% below floor of ${floor}%`,
                                        { current_is: thisWeekIS, floor, prior_week_is: lastWeekIS });
                                } else if (lastWeekIS != null && (lastWeekIS - thisWeekIS) >= 10) {
                                    addFinding("warning", "impression_share_decay", gAcct.name, "google",
                                        `Search IS dropped ${Math.round(lastWeekIS - thisWeekIS)} points WoW (${lastWeekIS}% → ${thisWeekIS}%)`,
                                        { current_is: thisWeekIS, prior_week_is: lastWeekIS, drop: Math.round(lastWeekIS - thisWeekIS) });
                                }
                            }
                        }

                        // Check 8: CTR degradation (Search campaigns)
                        for (const [cName, d7] of Object.entries(campCtr7d)) {
                            const d30 = campCtr30d[cName];
                            if (!d30 || d30.imps < 100 || d7.imps < 50) continue;
                            const ctr7 = d7.clicks / d7.imps;
                            const ctr30 = d30.clicks / d30.imps;
                            if (ctr30 <= 0) continue;
                            const pctChange = Math.round(((ctr7 - ctr30) / ctr30) * 100);
                            const threshold = hc.ctr_degradation_pct || -20;
                            if (pctChange < threshold) {
                                addFinding("info", "ctr_degradation", gAcct.name, "google",
                                    `${cName}: 7d CTR ${(ctr7 * 100).toFixed(2)}% vs 30d ${(ctr30 * 100).toFixed(2)}% (${pctChange}%)`,
                                    { campaign: cName, ctr_7d: (ctr7 * 100).toFixed(2) + "%", ctr_30d: (ctr30 * 100).toFixed(2) + "%", change_pct: pctChange });
                            }
                        }

                        // Check 10: Quality Score watch
                        try {
                            const kwRows = await googleSearch(token, cid, gAcct.mcc, `
                                SELECT campaign.name, ad_group.name,
                                       ad_group_criterion.keyword.text,
                                       ad_group_criterion.keyword.match_type,
                                       ad_group_criterion.quality_info.quality_score,
                                       ad_group_criterion.status,
                                       metrics.cost_micros
                                FROM keyword_view
                                WHERE segments.date BETWEEN '${daysAgo(30, yesterday)}' AND '${yesterday}'
                                  AND metrics.impressions > 0
                                  AND campaign.status = 'ENABLED'
                                  AND ad_group_criterion.status = 'ENABLED'`);
                            const qsFloor = hc.quality_score_floor || 5;
                            // Aggregate spend per keyword
                            const kwSpend = {};
                            for (const r of kwRows) {
                                const kw = r.adGroupCriterion?.keyword?.text;
                                const qs = r.adGroupCriterion?.qualityInfo?.qualityScore;
                                const spend = parseInt(r.metrics?.costMicros || 0) / 1_000_000;
                                if (!kw || qs == null) continue;
                                if (!kwSpend[kw]) kwSpend[kw] = { qs, spend: 0, campaign: r.campaign.name, ad_group: r.adGroup.name };
                                kwSpend[kw].spend += spend;
                            }
                            const lowQS = Object.entries(kwSpend)
                                .filter(([, d]) => d.qs < qsFloor && d.spend >= 10)
                                .map(([kw, d]) => ({ keyword: kw, quality_score: d.qs, spend_30d: Math.round(d.spend * 100) / 100, campaign: d.campaign }));
                            if (lowQS.length) {
                                addFinding("info", "quality_score", gAcct.name, "google",
                                    `${lowQS.length} keyword(s) with QS < ${qsFloor} and >$10 spend in 30d`,
                                    { floor: qsFloor, keywords: lowQS.slice(0, 20) });
                            }
                        } catch (e) { errors.push(`${gAcct.name} QS check: ${e.message}`); }
                    }

                    // ── Structural checks ──
                    if (structural) {
                        // Check 11: Zero-spend enabled campaigns (7-day window)
                        {
                            const campSpend7d = {};
                            for (const row of batchRows) {
                                const dt = row.segments.date;
                                const dtObj = new Date(dt + "T00:00:00Z");
                                const ydObj = new Date(yesterday + "T00:00:00Z");
                                if (Math.round((ydObj - dtObj) / 86400000) < 7) {
                                    const cName = row.campaign.name;
                                    campSpend7d[cName] = (campSpend7d[cName] || 0) + parseInt(row.metrics?.costMicros || 0) / 1_000_000;
                                }
                            }
                            // Also find enabled campaigns with NO rows at all in the last 7 days
                            const allEnabledCamps = new Set();
                            for (const row of batchRows) allEnabledCamps.add(row.campaign.name);
                            const dormant = [...allEnabledCamps].filter(c => (campSpend7d[c] || 0) === 0);
                            if (dormant.length) {
                                addFinding("info", "zero_spend_7d", gAcct.name, "google",
                                    `${dormant.length} enabled campaign(s) with $0 spend in last 7 days`,
                                    { campaigns: dormant });
                            }
                        }

                        // Check 12: Ad disapproval scan
                        try {
                            const ads = await fetchAdDisapprovals(token, cid, gAcct.mcc);
                            if (ads.length) {
                                const disapproved = ads.filter(a => a.approval_status === "DISAPPROVED");
                                const limited = ads.filter(a => a.approval_status !== "DISAPPROVED");
                                if (disapproved.length) {
                                    addFinding("critical", "ad_disapprovals", gAcct.name, "google",
                                        `${disapproved.length} ad(s) DISAPPROVED`,
                                        { ads: disapproved.slice(0, 10) });
                                }
                                if (limited.length) {
                                    addFinding("warning", "ad_disapprovals", gAcct.name, "google",
                                        `${limited.length} ad(s) with limited serving`,
                                        { ads: limited.slice(0, 10) });
                                }
                            }
                        } catch (e) { errors.push(`${gAcct.name} ad disapprovals: ${e.message}`); }

                        // Check 13: Negative keyword conflict detection
                        try {
                            // Pull active negative keywords (campaign-level)
                            const negRows = await googleSearch(token, cid, gAcct.mcc, `
                                SELECT campaign.name, campaign_criterion.keyword.text,
                                       campaign_criterion.keyword.match_type, campaign_criterion.negative
                                FROM campaign_criterion
                                WHERE campaign.status = 'ENABLED'
                                  AND campaign_criterion.negative = TRUE
                                  AND campaign_criterion.type = 'KEYWORD'`);
                            // Pull active positive keywords
                            const posRows = await googleSearch(token, cid, gAcct.mcc, `
                                SELECT campaign.name, ad_group_criterion.keyword.text,
                                       ad_group_criterion.keyword.match_type
                                FROM keyword_view
                                WHERE campaign.status = 'ENABLED'
                                  AND ad_group_criterion.status = 'ENABLED'`);

                            const conflicts = [];
                            for (const neg of negRows) {
                                const negText = (neg.campaignCriterion?.keyword?.text || "").toLowerCase();
                                const negMatch = neg.campaignCriterion?.keyword?.matchType;
                                const negCamp = neg.campaign.name;
                                if (!negText) continue;

                                for (const pos of posRows) {
                                    if (pos.campaign.name !== negCamp) continue;
                                    const posText = (pos.adGroupCriterion?.keyword?.text || "").toLowerCase();
                                    if (!posText) continue;

                                    let blocked = false;
                                    if (negMatch === "EXACT" && posText === negText) blocked = true;
                                    else if ((negMatch === "PHRASE" || negMatch === "BROAD") && posText.includes(negText)) blocked = true;

                                    if (blocked) {
                                        conflicts.push({
                                            campaign: negCamp,
                                            negative_keyword: negText,
                                            negative_match: negMatch,
                                            blocked_positive: posText,
                                        });
                                    }
                                }
                            }
                            if (conflicts.length) {
                                addFinding("critical", "negative_keyword_conflicts", gAcct.name, "google",
                                    `${conflicts.length} negative keyword(s) blocking positive keywords`,
                                    { conflicts: conflicts.slice(0, 20) });
                            }
                        } catch (e) { errors.push(`${gAcct.name} neg keyword check: ${e.message}`); }
                    }

                } catch (e) {
                    errors.push(`${gAcct.name} (Google): ${e.message}`);
                }
            }
        }

        // ── Meta checks ──────────────────────────────────────────────────
        if (platformFilter === "meta" || platformFilter === "both") {
            for (const [metaId, mAcct] of pickAccounts(META_ACCOUNTS)) {
                const hc = getHealthConfig(mAcct);
                const { budget: metaBudget } = getEffectiveBudget(mAcct, today);
                accountsChecked++;

                try {
                    if (metaBudget > 0)
                        pacingChecks.push(() => checkPacing(mAcct, "meta", () => buildMetaRow(pace_dom, dim, today, month_start, yesterday, metaId, mAcct)));

                    // Spend anomaly (Meta)
                    const start8 = daysAgo(8, yesterday);
                    const metaDaily = await fetchMetaDailySpend(metaId, start8, yesterday);
                    const metaAnomaly = detectSpendAnomaly(metaDaily, yesterday);
                    if (metaAnomaly) {
                        const sev = metaAnomaly.type === "SPEND_SPIKE" && parseInt(metaAnomaly.change) > 100 ? "critical" : "warning";
                        addFinding(sev, "spend_anomaly", mAcct.name, "meta",
                            `${metaAnomaly.type}: yesterday $${Math.round(metaAnomaly.yesterday * 100) / 100} vs 7d avg $${metaAnomaly.trailing_7d_avg} (${metaAnomaly.change})`,
                            metaAnomaly);
                    }

                    // Weekly: Meta frequency creep (Check 9)
                    if (weekly && hc.frequency_cap) {
                        try {
                            const params = new URLSearchParams({
                                access_token: META_ACCESS_TOKEN,
                                fields: "campaign_name,frequency",
                                time_range: JSON.stringify({ since: daysAgo(7, yesterday), until: yesterday }),
                                level: "campaign",
                                limit: 100,
                            });
                            const resp = await fetchFn(`https://graph.facebook.com/${META_API_VERSION}/${metaId}/insights?${params}`);
                            const data = await resp.json();
                            if (!data.error && data.data) {
                                const highFreq = data.data
                                    .filter(r => parseFloat(r.frequency || 0) > hc.frequency_cap)
                                    .map(r => ({ campaign: r.campaign_name, frequency: parseFloat(r.frequency).toFixed(2) }));
                                if (highFreq.length) {
                                    addFinding("warning", "meta_frequency", mAcct.name, "meta",
                                        `${highFreq.length} campaign(s) above frequency cap of ${hc.frequency_cap}`,
                                        { cap: hc.frequency_cap, campaigns: highFreq });
                                }
                            }
                        } catch (e) { errors.push(`${mAcct.name} Meta frequency: ${e.message}`); }
                    }
                } catch (e) {
                    errors.push(`${mAcct.name} (Meta): ${e.message}`);
                }
            }
        }

        await mapLimit(pacingChecks, 4, check => check());

        // Sort findings by severity
        const sevOrder = { critical: 0, warning: 1, info: 2 };
        findings.sort((a, b) => (sevOrder[a.severity] ?? 3) - (sevOrder[b.severity] ?? 3));

        const summary = { critical: 0, warning: 0, info: 0, ok: 0 };
        for (const f of findings) summary[f.severity] = (summary[f.severity] || 0) + 1;
        // ok = accounts checked * checks run minus findings
        summary.ok = Math.max(0, accountsChecked * checksRun.length - findings.length);

        result = {
            run_at: new Date().toISOString(),
            mode: structural ? "structural" : weekly ? "weekly" : "daily",
            checks_run: checksRun,
            summary,
            findings,
            accounts_checked: accountsChecked,
            accounts_excluded: [...excludedSet],
            ...(errors.length ? { errors } : {}),
        };

    } else if (name === "get_write_log") {
        result = {
            entries: readWriteLog({
                days:         args.days || 30,
                account_name: args.account_name,
                tool:         args.tool,
                limit:        args.limit || 50,
            }),
            note: "Newest first. Railway's log resets on deploy — the local Mac holds the full history.",
        };

    } else if (name === "get_pmax_asset_groups") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "THIS_MONTH";
        const topN      = clampTopN(args.top_n, 50);
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const dateClause = resolveGaqlDateClause(dateRange, args.start_date, args.end_date);
                    const groups = await fetchPmaxAssetGroups(token, cid, info.mcc, dateClause);
                    result = {
                        account:     info.name,
                        date_range:  dateRange,
                        total:       groups.length,
                        asset_groups: groups.slice(0, topN),
                        truncated:   groups.length > topN,
                    };
                    if (!groups.length) result.note = "No PMax asset groups with data in this range — the account may not run Performance Max.";
                    if (args.include_assets && groups.length) {
                        const assets = await fetchPmaxAssetPerformance(token, cid, info.mcc);
                        const limited = assets.filter(a => a.primary_status && a.primary_status !== "ELIGIBLE");
                        result.assets = {
                            total: assets.length,
                            note: "Google removed asset-level performance labels (BEST/GOOD/LOW) for PMax asset groups; " +
                                  `they are not available in Google Ads API ${GOOGLE_API_VERSION}. ` +
                                  "Serving status is returned instead — use 'needs_attention' to find assets that are not running.",
                            needs_attention: limited,
                            all: assets.slice(0, topN),
                            truncated: assets.length > topN,
                        };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_pmax_channel_performance") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "LAST_90_DAYS";
        const apiVersion = parseInt(GOOGLE_API_VERSION.replace(/^v/, ""), 10);
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else if (apiVersion < PMAX_CHANNEL_MIN_API_VERSION) {
            result = { error: `PMax channel reporting needs Google Ads API v${PMAX_CHANNEL_MIN_API_VERSION}+; this server is pinned to ${GOOGLE_API_VERSION}, which reports PMax as MIXED. Bump GOOGLE_API_VERSION.` };
        } else if (dateRange === "CUSTOM" && !(args.start_date && args.end_date)) {
            result = { error: "date_range CUSTOM requires both start_date and end_date (YYYY-MM-DD)." };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const dateClause = resolveGaqlDateClause(dateRange, args.start_date, args.end_date);
                    const { vtcError, unattributed_only, ...report } =
                        await fetchPmaxChannelPerformance(token, cid, info.mcc, dateClause, args.campaign_name);
                    if (unattributed_only && report.account_rollup.totals.spend > 0) {
                        result = { error: `Google Ads API ${GOOGLE_API_VERSION} returned only MIXED/unknown networks for PMax in '${info.name}' — channel-level breakdown is not available for this account/period.` };
                    } else {
                        const warnings = [];
                        if (vtcError) warnings.push(`View-through conversions unavailable: ${vtcError}`);
                        if (report.reconciliation.flagged) {
                            warnings.push(`$${report.reconciliation.total_unattributed_spend} (${report.reconciliation.unattributed_share}) of PMax spend could not be attributed to a channel.`);
                        }
                        result = {
                            account:    info.name,
                            date_range: dateRange,
                            date_clause: dateClause,
                            ...(args.campaign_name ? { campaign_filter: args.campaign_name } : {}),
                            display_summary: report.display_summary,
                            account_rollup:  report.account_rollup,
                            campaigns:       report.campaigns,
                            reconciliation: {
                                ...report.reconciliation,
                                networks_seen: report.networks_seen,
                                note: "campaign_spend is the unsegmented PMax campaign total (ties to get_campaign_performance). " +
                                      "total_unattributed_spend = MIXED/UNKNOWN network rows + any spend the channel-segmented query did not return. " +
                                      "Flagged when it exceeds $1 or 0.5% of campaign spend.",
                            },
                            channel_mapping: "Channel comes from segments.ad_network_type (CONTENT = Display). Shopping = SEARCH rows with ad_using_product_data; " +
                                             "product ads on Display/YouTube/Gmail/etc. stay on that channel and appear in format_split.product_ads. " +
                                             "Search view-through conversions include Shopping (the API cannot split them).",
                            ...(warnings.length ? { warnings } : {}),
                        };
                        if (!report.campaigns.length) result.note = "No PMax campaigns with data in this range" + (args.campaign_name ? ` matching '${args.campaign_name}'.` : ".");
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "manage_content_targeting") {
        result = await handleContentTargetingTool(args);

    } else if (name === "manage_placements") {
        result = await handlePlacementsTool(args);

    } else if (name === "get_placements") {
        result = await require("./src/google-placements-tool").handleGetPlacements(args, {
            googleAccounts: GOOGLE_ACCOUNTS,
            getGoogleAccessToken,
            resolveGaqlDateClause,
            fetchPlacementPerformance,
            clampTopN,
            placementViews: PLACEMENT_VIEWS,
        });

    } else if (name === "get_shopping_performance") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "LAST_30_DAYS";
        const groupBy   = args.group_by || "item_id";
        const topN      = clampTopN(args.top_n, 50);
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else if (!SHOPPING_GROUP_DIMENSIONS[groupBy]) {
            result = { error: `Unknown group_by '${groupBy}'. Valid: ${Object.keys(SHOPPING_GROUP_DIMENSIONS).join(", ")}.` };
        } else if (dateRange === "CUSTOM" && !(args.start_date && args.end_date)) {
            result = { error: "date_range CUSTOM requires both start_date and end_date (YYYY-MM-DD)." };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const dateClause = resolveGaqlDateClause(dateRange, args.start_date, args.end_date);
                    const report = await fetchShoppingPerformance(token, cid, info.mcc, dateClause, groupBy, topN);
                    result = {
                        account:    info.name,
                        date_range: dateRange,
                        ...(args.start_date ? { start_date: args.start_date } : {}),
                        ...(args.end_date   ? { end_date:   args.end_date   } : {}),
                        group_by:   groupBy,
                        top_n:      topN,
                        ...report,
                    };

                    // Reconcile against campaign-level spend so the caller can see
                    // whether the product report accounts for the money.
                    try {
                        const camp  = await fetchProductServingCampaignSpend(token, cid, info.mcc, dateClause);
                        const viewSpend = report.totals.spend;
                        const diff  = Math.round((camp.spend - viewSpend) * 100) / 100;
                        result.reconciliation = {
                            product_serving_campaign_spend: Math.round(camp.spend * 100) / 100,
                            shopping_view_spend:            viewSpend,
                            difference:                     diff,
                            difference_pct: camp.spend > 0 ? ((diff / camp.spend) * 100).toFixed(1) + "%" : "0.0%",
                            campaigns: camp.campaigns,
                            note: "Compare against get_campaign_performance for the same period: 'product_serving_campaign_spend' is the sum of SHOPPING + PERFORMANCE_MAX campaigns there. " +
                                  "A positive difference is normal for PMax — asset groups without a product feed serve non-product ads that never appear in shopping_performance_view. " +
                                  "Impressions and clicks are counted differently in this view (per product shown, not per ad) and are not expected to tie out.",
                        };
                    } catch (e) {
                        result.reconciliation = { error: `Could not pull campaign spend to reconcile: ${e.message}` };
                    }

                    if (!report.rows.length) {
                        result.note = "No product rows returned. The account may have no Shopping or Performance Max retail campaigns serving in this period, or no Merchant Center feed linked.";
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_pmax_listing_groups") {
        const search    = (args.account_name || "").toLowerCase();
        const dateRange = args.date_range || "LAST_30_DAYS";
        const topN      = clampTopN(args.top_n, 50);
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else if (dateRange === "CUSTOM" && !(args.start_date && args.end_date)) {
            result = { error: "date_range CUSTOM requires both start_date and end_date (YYYY-MM-DD)." };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const dateClause = resolveGaqlDateClause(dateRange, args.start_date, args.end_date);
                    result = {
                        account:    info.name,
                        date_range: dateRange,
                        ...(args.start_date ? { start_date: args.start_date } : {}),
                        ...(args.end_date   ? { end_date:   args.end_date   } : {}),
                        top_n:      topN,
                        ...(await fetchPmaxListingGroups(token, cid, info.mcc, dateClause, topN)),
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "manage_shopping_listing_groups") {
        result = await handleShoppingListingGroups(args);

    } else if (name === "get_performance_breakdown") {
        const search    = (args.account_name || "").toLowerCase();
        const segment   = args.segment;
        const dateRange = args.date_range || "THIS_MONTH";
        const match     = Object.entries(GOOGLE_ACCOUNTS).find(([, i]) => i.name.toLowerCase().includes(search));
        if (!match) {
            result = { error: `No Google account found matching '${args.account_name}'` };
        } else if (segment !== "geo" && segment !== "geo_city" && !BREAKDOWN_SEGMENTS[segment]) {
            result = { error: `Unknown segment '${segment}'. Valid: geo, geo_city, device, hour, day_of_week, date.` };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    const dateClause = resolveGaqlDateClause(dateRange, args.start_date, args.end_date);
                    const rows = await fetchPerformanceBreakdown(token, cid, info.mcc, segment, dateClause, args.campaign_name);
                    result = { account: info.name, segment, date_range: dateRange, rows };
                    if (!rows.length && (segment === "geo" || segment === "geo_city")) {
                        result.note = "No geographic rows — PMax and some Display campaigns don't report into geographic_view. Try device/hour/day_of_week instead.";
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "manage_negative_lists") {
        const search  = (args.account_name || "").toLowerCase();
        const action  = args.action || "list";
        const confirm = args.confirm === true;
        const { match: match, error: matchErr } = resolveAccount(GOOGLE_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!match) {
            result = { error: matchErr };
        } else {
            const [cid, info] = match;
            const { token, error: authErr } = await getGoogleAccessToken(cid);
            if (authErr) { result = { error: `Auth: ${authErr}` }; }
            else {
                try {
                    if (action === "list") {
                        const lists = await listSharedNegativeLists(token, cid, info.mcc);
                        result = { account: info.name, total: lists.length, lists };

                    } else if (action === "campaign_negatives") {
                        const campaigns = await listCampaignNegatives(token, cid, info.mcc, args.campaign_names || []);
                        const total = campaigns.reduce((n, c) => n + c.campaign_negatives.length + c.ad_group_negatives.length, 0);
                        result = { account: info.name, total_negatives: total, campaigns };

                    } else if (action === "create") {
                        if (!args.list_name) { result = { error: "list_name is required for create." }; }
                        else if (!confirm) {
                            result = { dry_run: true, message: "DRY RUN — set confirm=true to create", account: info.name, list_name: args.list_name };
                        } else {
                            const res = await googleMutateOps(token, cid, info.mcc, [{
                                sharedSetOperation: { create: { name: args.list_name, type: "NEGATIVE_KEYWORDS" } },
                            }]);
                            result = { success: true, account: info.name, list_name: args.list_name, resource_name: res[0]?.sharedSetResult?.resourceName };
                        }

                    } else {
                        // view / add_keywords / attach need an existing list
                        const lists = await listSharedNegativeLists(token, cid, info.mcc);
                        const listSearch = (args.list_name || "").toLowerCase();
                        const listSel = matchByName(lists, l => l.name, listSearch, { confirmed: args.confirm === true, label: "list" });
                        const list = listSel.item;
                        if (!list) {
                            if (listSel.error) {
                                result = { error: listSel.error, candidates: listSel.candidates };
                            } else {
                                result = { error: `No shared negative list matching '${args.list_name}'`, available: lists.map(l => l.name) };
                            }
                        } else if (action === "view") {
                            const keywords = await viewSharedNegativeList(token, cid, info.mcc, list.resource_name);
                            result = { account: info.name, list: list.name, attached_campaigns: list.attached_campaigns, total: keywords.length, keywords };

                        } else if (action === "add_keywords") {
                            const keywords  = args.keywords || [];
                            const matchType = (args.match_type || "PHRASE").toUpperCase();
                            if (!keywords.length) { result = { error: "keywords is required for add_keywords." }; }
                            else if (!confirm) {
                                result = { dry_run: true, message: "DRY RUN — set confirm=true to apply", account: info.name, list: list.name, match_type: matchType, keywords };
                            } else {
                                const res = await googleMutateOps(token, cid, info.mcc, keywords.map(kw => ({
                                    sharedCriterionOperation: {
                                        create: {
                                            sharedSet: list.resource_name,
                                            keyword:   { text: kw.replace(/^["']|["']$/g, ""), matchType },
                                        },
                                    },
                                })));
                                result = { success: true, account: info.name, list: list.name, keywords_added: res.length, match_type: matchType };
                            }

                        } else if (action === "attach") {
                            const wanted = (args.campaign_names || []).map(c => c.toLowerCase());
                            if (!wanted.length) { result = { error: "campaign_names is required for attach." }; }
                            else {
                                const campaigns = await listGoogleCampaignsAll(token, cid, info.mcc);
                                const targets = campaigns.filter(c => wanted.some(w => c.name.toLowerCase().includes(w)));
                                const already = new Set(list.attached_campaigns);
                                const toAttach = targets.filter(c => !already.has(c.name));
                                if (!targets.length) {
                                    result = { error: "No campaigns matched campaign_names.", available: campaigns.map(c => c.name) };
                                } else if (!confirm) {
                                    result = { dry_run: true, message: "DRY RUN — set confirm=true to apply", account: info.name, list: list.name,
                                        attaching: toAttach.map(c => c.name), already_attached: targets.filter(c => already.has(c.name)).map(c => c.name) };
                                } else if (!toAttach.length) {
                                    result = { success: true, account: info.name, list: list.name, note: "All matched campaigns were already attached." };
                                } else {
                                    const res = await googleMutateOps(token, cid, info.mcc, toAttach.map(c => ({
                                        campaignSharedSetOperation: { create: { campaign: c.resource_name, sharedSet: list.resource_name } },
                                    })));
                                    result = { success: true, account: info.name, list: list.name, campaigns_attached: res.length, campaigns: toAttach.map(c => c.name) };
                                }
                            }
                        } else {
                            result = { error: `Unknown action '${action}'. Valid: list, view, create, add_keywords, attach, campaign_negatives.` };
                        }
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "prepare_meta_placement_images") {
        const { match, error } = resolveAccount(META_ACCOUNTS, args.account_name.toLowerCase(), { confirmed: args.confirm === true });
        if (!match) result = { error };
        else {
            const [accountId, info] = match;
            const { preparePlacementImages } = require('./src/meta-placement-images');
            result = { account: info.name, ...await preparePlacementImages(args, { accountId: metaActId(accountId), get: metaGet, post: metaPost, fetch: fetchFn }) };
        }

    } else if (name === "prepare_meta_placement_videos") {
        const { match, error } = resolveAccount(META_ACCOUNTS, args.account_name.toLowerCase(), { confirmed: args.confirm === true });
        if (!match) result = { error };
        else {
            const [accountId, info] = match;
            const { preparePlacementVideos } = require('./src/meta-placement-videos');
            result = { account: info.name, ...await preparePlacementVideos(args, {
                accountId: metaActId(accountId), get: metaGet, getAll: metaGetAll, post: metaPost,
                uploadThumbnail: videoId => uploadMetaVideoThumbnail(accountId, videoId),
            }) };
        }

    } else if (name === "prepare_meta_image_enhancements") {
        const { match, error } = resolveAccount(META_ACCOUNTS, args.account_name.toLowerCase(), { confirmed: args.confirm === true });
        if (!match) result = { error };
        else {
            const [accountId, info] = match;
            const source = await metaGet(args.creative_id, { fields: "id,name,object_story_id,object_story_spec,asset_feed_spec,url_tags,degrees_of_freedom_spec,image_crops,authorization_category,applink_treatment,link_deep_link_url,object_type,product_set_id" });
            const { buildImageEnhancementCreative, verifyImageEnhancements } = require('./src/meta-image-enhancements');
            const creative = buildImageEnhancementCreative(source, args.enhancements);
            if (!args.confirm) result = { dry_run: true, account: info.name, source_creative_id: source.id, creative, live_ads_changed: false };
            else {
                const created = await metaPost(`${metaActId(accountId)}/adcreatives`, creative);
                if (!created.id) throw new Error("Meta did not return a creative ID; reconcile before retrying.");
                result = { account: info.name, source_creative_id: source.id, creative_id: created.id, live_ads_changed: false };
                try {
                    const [readback] = await getMetaCreativeDetails([created.id]);
                    result.creative = readback;
                    result.verification = verifyImageEnhancements(readback, args.enhancements);
                } catch (_) {
                    result.verification = { verified: false, message: "Creative created, but readback failed. Inspect this creative_id before attaching or retrying." };
                }
            }
        }

    } else if (name === "retag_meta_ad") {
        const { match, error } = resolveAccount(META_ACCOUNTS, (args.account_name || "").toLowerCase(), { confirmed: args.confirm === true });
        if (!match) result = { error };
        else {
            const [accountId, info] = match;
            const {
                buildRetaggedCreative, paramConflicts, verifyRetag, CREATIVE_READ_FIELDS,
            } = require('./src/meta-url-tags');
            const ad = await metaGet(args.ad_id, { fields: "id,name,status,effective_status,creative{id}" });
            const sourceCreativeId = ad.creative?.id;
            if (!sourceCreativeId) {
                result = { error: "This ad has no creative to retag." };
            } else {
                const source = await metaGet(sourceCreativeId, { fields: CREATIVE_READ_FIELDS });
                const creative = buildRetaggedCreative(source, args.url_tags);
                const conflicts = paramConflicts(source, creative.url_tags);
                const base = {
                    account: info.name,
                    ad: { id: ad.id, name: ad.name, status: ad.status, effective_status: ad.effective_status },
                    source_creative_id: sourceCreativeId,
                    current_url_tags: source.url_tags ?? null,
                    new_url_tags: creative.url_tags,
                    ...(conflicts.length ? { duplicate_param_warning: conflicts } : {}),
                };
                if (conflicts.length && args.allow_duplicate_params !== true) {
                    result = {
                        ...base, live_ads_changed: false,
                        error: "The destination URL already sets parameter(s) that url_tags also sets. Meta appends url_tags to the URL instead of merging, so each would appear twice in one click URL. Remove the inline parameters from the creative's URL, or pass allow_duplicate_params=true to proceed anyway.",
                        code: "DUPLICATE_URL_PARAMS",
                    };
                } else if (!args.confirm) {
                    result = {
                        ...base, dry_run: true, live_ads_changed: false, creative,
                        message: "DRY RUN — set confirm=true to apply",
                        note: "Confirming creates a new creative and repoints this ad at it. The ad ID, ad set, targeting and delivery history are unchanged. The old creative is left in place, unattached.",
                    };
                } else {
                    const created = await metaPost(`${metaActId(accountId)}/adcreatives`, creative);
                    if (!created.id) throw new Error("Meta did not return a creative ID; reconcile this ad before retrying.");
                    result = { ...base, creative_id: created.id, live_ads_changed: false };
                    try {
                        await metaPost(args.ad_id, { creative: { creative_id: created.id } });
                        result.live_ads_changed = true;
                    } catch (e) {
                        result.error = `Creative ${created.id} was created with the new tracking, but attaching it to the ad failed: ${e.message}. The ad still serves its original creative; attach the new creative or discard it before retrying.`;
                        result.code = "ATTACH_FAILED";
                    }
                    if (result.live_ads_changed) {
                        try {
                            const readback = await metaGet(created.id, { fields: "id,url_tags" });
                            result.verification = verifyRetag(readback, creative.url_tags, created.id);
                        } catch (_) {
                            result.verification = { verified: false, message: "Creative created and attached, but readback failed. Confirm the tracking on this creative_id before relying on it." };
                        }
                    }
                }
            }
        }

    } else if (name === "preview_meta_ad") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId] = acctMatch;
            const adFormat = args.ad_format || "DESKTOP_FEED_STANDARD";
            try {
                if (args.ad_id) {
                    const [data, ad] = await Promise.all([
                        metaGet(`${args.ad_id}/previews`, { ad_format: adFormat }),
                        metaGet(args.ad_id, { fields: "preview_shareable_link" }).catch(() => ({})),
                    ]);
                    // Shareable link (fb.me) works for clients without Ads Manager access.
                    result = { ad_id: args.ad_id, ad_format: adFormat, shareable_link: ad.preview_shareable_link || null, previews: data.data || [] };
                } else if (args.creative_id) {
                    const data = await metaGet(`${metaActId(accountId)}/generatepreviews`, {
                        creative: JSON.stringify({ creative_id: args.creative_id }),
                        ad_format: adFormat,
                    });
                    result = { creative_id: args.creative_id, ad_format: adFormat, previews: data.data || [] };
                } else {
                    result = { error: "Provide ad_id or creative_id to preview." };
                }
            } catch (e) { result = { error: e.message }; }
        }

    } else if (name === "subscribe_meta_webhooks") {
        if (!META_APP_ID || !META_APP_SECRET) {
            result = { error: "META_APP_ID and META_APP_SECRET env vars are required for webhook subscriptions." };
        } else {
            const allFields = ["effective_status", "subscriptions", "creative_fatigue", "ad_recommendations", "in_process_ad_objects", "with_issues_ad_objects"];
            const fields = args.fields && args.fields.length ? args.fields : allFields;
            const confirm = args.confirm === true;
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: "DRY RUN — set confirm=true to subscribe",
                    app_id: META_APP_ID,
                    callback_url: args.callback_url,
                    fields,
                    note: "This will POST to graph.facebook.com/<APP_ID>/subscriptions with object=ad_account. Meta will send a GET verification request to your callback_url.",
                };
            } else {
                try {
                    const appToken = `${META_APP_ID}|${META_APP_SECRET}`;
                    const url = `https://graph.facebook.com/${META_API_VERSION}/${META_APP_ID}/subscriptions`;
                    const resp = await fetchFn(url, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            object: "ad_account",
                            callback_url: args.callback_url,
                            fields: fields.join(","),
                            verify_token: args.verify_token,
                            access_token: appToken,
                        }),
                    });
                    const data = await resp.json();
                    if (data.error) throw new Error(data.error.message);
                    result = { success: true, app_id: META_APP_ID, fields, callback_url: args.callback_url, response: data };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "connect_meta_webhooks") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const confirm = args.confirm === true;
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: "DRY RUN — set confirm=true to connect",
                    account: info.name,
                    account_id: accountId,
                    note: "This will POST to graph.facebook.com/act_<ID>/subscribed_apps to start delivering webhook events for this account.",
                };
            } else {
                try {
                    const data = await metaPost(`${metaActId(accountId)}/subscribed_apps`);
                    result = { success: true, account: info.name, account_id: accountId, response: data };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "list_meta_subscriptions") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, info] = acctMatch;
            try {
                const data = await metaGetAll(`${metaActId(accountId)}/subscriptions`);
                result = { account: info.name, subscriptions: data };
            } catch (e) { result = { error: e.message }; }
        }

    } else if (name === "create_meta_subscription") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const confirm = args.confirm === true;
            const body = { event_type: args.event_type, filters: args.filters };
            if (args.field)    body.field    = args.field;
            if (args.value)    body.value    = args.value;
            if (args.operator) body.operator = args.operator;
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: "DRY RUN — set confirm=true to create",
                    account: info.name,
                    subscription: body,
                };
            } else {
                try {
                    const data = await metaPost(`${metaActId(accountId)}/subscriptions`, body);
                    result = { success: true, account: info.name, subscription_id: data.subscription_id, subscription: body };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "update_meta_subscription") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const confirm = args.confirm === true;
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: "DRY RUN — set confirm=true to update",
                    account: info.name,
                    subscription_id: args.subscription_id,
                    new_status: args.status,
                };
            } else {
                try {
                    const data = await metaPatch(`${metaActId(accountId)}/subscriptions/${args.subscription_id}`, { status: args.status });
                    result = { success: true, account: info.name, subscription_id: args.subscription_id, status: args.status, response: data };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "delete_meta_subscription") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const confirm = args.confirm === true;
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: "DRY RUN — set confirm=true to delete",
                    account: info.name,
                    subscription_id: args.subscription_id,
                    warning: "This permanently deletes the subscription.",
                };
            } else {
                try {
                    const data = await metaDelete(`${metaActId(accountId)}/subscriptions/${args.subscription_id}`);
                    result = { success: true, account: info.name, subscription_id: args.subscription_id, response: data };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "create_meta_audience") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const confirm = args.confirm === true;
            try {
                if (args.type === "custom") {
                    const body = {
                        name: args.name,
                        subtype: "CUSTOM",
                        description: args.description || "",
                        customer_file_source: args.customer_file_source || "USER_PROVIDED_ONLY",
                    };
                    if (!confirm) {
                        result = { dry_run: true, message: "DRY RUN — set confirm=true to create", account: info.name, audience: body };
                    } else {
                        const data = await metaPost(`${metaActId(accountId)}/customaudiences`, body);
                        result = { success: true, account: info.name, audience_id: data.id, name: args.name };
                    }
                } else if (args.type === "lookalike") {
                    const lookalikeSpec = {};
                    if (args.seed_audience_id) lookalikeSpec.origin_audience_id = args.seed_audience_id;
                    if (args.campaign_id) {
                        lookalikeSpec.origin_ids = [args.campaign_id];
                        lookalikeSpec.conversion_type = "campaign_conversions";
                    }
                    if (args.page_id) {
                        lookalikeSpec.page_id = args.page_id;
                        lookalikeSpec.conversion_type = "page_like";
                    }
                    if (args.ratio) lookalikeSpec.ratio = args.ratio;
                    else if (args.lookalike_type === "similarity") lookalikeSpec.type = "similarity";
                    else if (args.lookalike_type === "reach") lookalikeSpec.type = "reach";
                    else lookalikeSpec.ratio = 0.01;
                    if (args.starting_ratio) lookalikeSpec.starting_ratio = args.starting_ratio;
                    if (args.countries?.length) {
                        lookalikeSpec.location_spec = { geo_locations: { countries: args.countries } };
                    } else {
                        lookalikeSpec.country = args.country || "US";
                    }
                    const body = {
                        name: args.name,
                        subtype: "LOOKALIKE",
                        lookalike_spec: JSON.stringify(lookalikeSpec),
                    };
                    if (args.seed_audience_id) body.origin_audience_id = args.seed_audience_id;
                    if (!confirm) {
                        result = { dry_run: true, message: "DRY RUN — set confirm=true to create", account: info.name, audience: body, lookalike_spec: lookalikeSpec };
                    } else {
                        const data = await metaPost(`${metaActId(accountId)}/customaudiences`, body);
                        result = { success: true, account: info.name, audience_id: data.id, name: args.name, note: "Lookalike audience takes 1-6 hours to populate." };
                    }
                } else if (metaAudienceRules.RULE_TYPES.includes(args.type)) {
                    let ruleArgs = args;
                    let resolvedVideos;
                    if (args.type === "video" && args.campaign_id) {
                        const ads = await metaGetAll(`${args.campaign_id}/ads`, {
                            fields: "id,creative{video_id,object_story_spec{video_data{video_id}},asset_feed_spec{videos{video_id}}}",
                            limit: 200,
                        });
                        resolvedVideos = metaAudienceRules.videoIdsFromAds(ads);
                        if (!resolvedVideos.length && !(args.video_ids || []).length) throw new Error(`No videos found in the ads of campaign ${args.campaign_id}`);
                        ruleArgs = { ...args, video_ids: [...(args.video_ids || []), ...resolvedVideos] };
                    }
                    const built = metaAudienceRules.buildAudienceBody(args.type, ruleArgs);
                    if (!confirm) {
                        result = {
                            dry_run: true, message: "DRY RUN — set confirm=true to create", account: info.name,
                            type: args.type, summary: built.summary, retention_days: built.retention_days,
                            audience: built.body, rule: built.rule,
                            ...(resolvedVideos ? { videos_from_campaign: resolvedVideos } : {}),
                        };
                    } else {
                        let data, format = "rule";
                        try {
                            data = await metaPost(`${metaActId(accountId)}/customaudiences`, built.body);
                        } catch (e) {
                            // Video only: fall back to Meta's documented array rule form.
                            if (args.type !== "video" || !/rule/i.test(e.message)) throw e;
                            const ids = built.rule.inclusions.rules[0].event_sources.map(x => x.id);
                            data = await metaPost(`${metaActId(accountId)}/customaudiences`,
                                metaAudienceRules.videoLegacyBody(args, ids, built.retention_days));
                            format = "legacy_video_array";
                        }
                        result = {
                            success: true, account: info.name, audience_id: data.id, name: args.name, type: args.type,
                            summary: built.summary, rule_format: format,
                            note: "Rule-based audiences prefill from past activity; size shows in Ads Manager within a few hours.",
                        };
                    }
                } else {
                    result = { error: "type must be one of: custom, lookalike, " + metaAudienceRules.RULE_TYPES.join(", ") };
                }
            } catch (e) { result = { error: e.message }; }
        }

    } else if (name === "manage_meta_audience_users") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [, info] = acctMatch;
            const confirm = args.confirm === true;
            const schemaFields = args.schema || [];
            const dataRows = args.data || [];
            const noHashFields = new Set(["MADID", "EXTERN_ID"]);
            const hashIfNeeded = (val, field) => {
                if (noHashFields.has(field)) return val;
                if (/^[a-f0-9]{64}$/.test(val)) return val;
                const { createHash } = require("crypto");
                const normalized = val.trim().toLowerCase();
                return createHash("sha256").update(normalized).digest("hex");
            };
            const hashedData = dataRows.map(row =>
                row.map((val, i) => hashIfNeeded(String(val), schemaFields[i]))
            );
            if (!confirm) {
                result = {
                    dry_run: true,
                    message: `DRY RUN — set confirm=true to ${args.action} ${dataRows.length} user(s)`,
                    account: info.name,
                    audience_id: args.audience_id,
                    action: args.action,
                    schema: schemaFields,
                    user_count: dataRows.length,
                    sample_hashed: hashedData.slice(0, 2),
                };
            } else {
                try {
                    const sessionId = Date.now();
                    const payload = { schema: schemaFields, data: hashedData };
                    const session = { session_id: sessionId, batch_seq: 1, last_batch_flag: true, estimated_num_total: hashedData.length };
                    const endpoint = args.action === "remove"
                        ? `${args.audience_id}/users`
                        : args.action === "replace"
                        ? `${args.audience_id}/usersreplace`
                        : `${args.audience_id}/users`;
                    const method = args.action === "remove" ? "DELETE" : "POST";
                    const body = { payload: JSON.stringify(payload), session: JSON.stringify(session) };
                    let data;
                    if (method === "DELETE") {
                        const url = `https://graph.facebook.com/${META_API_VERSION}/${endpoint}`;
                        const resp = await fetchFn(url, {
                            method: "DELETE",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ access_token: META_ACCESS_TOKEN, ...body }),
                        });
                        data = await resp.json();
                        if (data.error) throw new Error(data.error.message);
                    } else {
                        data = await metaPost(endpoint, body);
                    }
                    result = {
                        success: true, account: info.name, audience_id: args.audience_id,
                        action: args.action, num_received: data.num_received, num_invalid: data.num_invalid_entries,
                        invalid_samples: data.invalid_entry_samples,
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "get_meta_reach_estimate") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else if (!args.geos?.length && !args.countries?.length) {
            result = { error: "Provide geos (cities/ZIPs/counties/DMAs) or countries." };
        } else {
            const [accountId, info] = acctMatch;
            try {
                const warnings = [];
                const targetingSpec = {};
                let geoResolution = null;
                if (args.geos?.length) {
                    if (args.countries?.length) warnings.push("geos is set, so countries is ignored.");
                    const geo = await metaBuild.resolveMetaGeos(args.geos, { searchGeo: metaSearchGeoTyped });
                    warnings.push(...geo.warnings);
                    if (geo.errors.length) throw Object.assign(new Error("geo resolution failed"), { geoErrors: geo.errors });
                    geoResolution = geo.resolved;
                    targetingSpec.geo_locations = geo.geo_locations;
                } else {
                    targetingSpec.geo_locations = { countries: args.countries };
                }
                if (args.age_min) targetingSpec.age_min = args.age_min;
                if (args.age_max) targetingSpec.age_max = args.age_max;
                if (args.genders?.length) targetingSpec.genders = args.genders;
                if (args.interests?.length || args.behaviors?.length) {
                    const flexSpec = {};
                    if (args.interests?.length) {
                        const resolved = [];
                        for (const name of args.interests) {
                            const results = await metaSearchInterests(name);
                            if (results.length) resolved.push({ id: results[0].id, name: results[0].name });
                            else warnings.push(`Interest '${name}' not found — skipped.`);
                        }
                        if (resolved.length) flexSpec.interests = resolved;
                    }
                    if (args.behaviors?.length) {
                        const resolved = [];
                        for (const name of args.behaviors) {
                            const results = await metaSearchBehaviors(name);
                            if (results.length) resolved.push({ id: results[0].id, name: results[0].name });
                            else warnings.push(`Behavior '${name}' not found — skipped.`);
                        }
                        if (resolved.length) flexSpec.behaviors = resolved;
                    }
                    if (Object.keys(flexSpec).length) targetingSpec.flexible_spec = [flexSpec];
                }
                if (args.custom_audiences?.length) targetingSpec.custom_audiences = args.custom_audiences.map(id => ({ id }));
                if (args.excluded_audiences?.length) targetingSpec.excluded_custom_audiences = args.excluded_audiences.map(id => ({ id }));
                if (args.publisher_platforms?.length) targetingSpec.publisher_platforms = args.publisher_platforms;

                const goal = String(args.optimization_goal || args.optimize_for || "LEAD_GENERATION").toUpperCase();
                const actId = metaActId(accountId);
                const tsJson = JSON.stringify(targetingSpec);
                const [reachRaw, deliveryRaw] = await Promise.all([
                    metaGet(`${actId}/reachestimate`, { targeting_spec: tsJson }),
                    metaGet(`${actId}/delivery_estimate`, { targeting_spec: tsJson, optimization_goal: goal })
                        .catch(e => { warnings.push(`delivery_estimate failed: ${e.message}`); return null; }),
                ]);
                const reach = metaForecast.parseReachEstimate(reachRaw);
                const delivery = deliveryRaw ? metaForecast.parseDeliveryEstimate(deliveryRaw) : null;
                const lower = reach.lower ?? delivery?.lower ?? null;
                const upper = reach.upper ?? delivery?.upper ?? null;
                const audienceMid = lower != null && upper != null ? (lower + upper) / 2 : (lower ?? upper);

                result = {
                    account: info.name,
                    optimization_goal: goal,
                    targeting_spec: targetingSpec,
                    geo_resolution: geoResolution,
                    audience: { lower_bound: lower, upper_bound: upper, midpoint: audienceMid != null ? Math.round(audienceMid) : null, estimate_ready: reach.estimate_ready },
                    estimated_users: audienceMid != null ? Math.round(audienceMid) : null,
                    meta_curve: delivery?.curve
                        ? { available: true, daily_outcomes_curve: delivery.curve, estimate_dau: delivery.dau }
                        : { available: false, note: "Meta's delivery_estimate returned an empty daily_outcomes_curve (all zeros); any forecast here is modeled from our benchmarks." },
                };

                if (args.forecast !== false) {
                    const family = metaForecast.goalFamily(goal, args.benchmark_objective);
                    const resultType = args.result_action_type || family.result;
                    const days = Math.min(Math.max(Math.round(args.benchmark_days || 90), 30), 365);
                    const benchAccts = args.benchmark_accounts?.length
                        ? Object.entries(META_ACCOUNTS).filter(([, a]) => args.benchmark_accounts.some(n => a.name.toLowerCase().includes(String(n).toLowerCase())))
                        : Object.entries(META_ACCOUNTS);
                    if (!benchAccts.length) warnings.push(`benchmark_accounts matched no Meta accounts.`);
                    const rows = await fetchMetaBenchmarkRows(benchAccts, days, warnings);
                    const filtered = rows.filter(r => r.objective === family.objective);
                    const minSpend = args.min_sample_spend ?? 50;
                    const benchmarks = metaForecast.buildBenchmarks(filtered, { resultType, minSpend });
                    // Too little same-objective history: borrow delivery metrics
                    // (CPM / CTR / frequency) from every objective. CVR is never borrowed.
                    let deliveryFallback = false;
                    if (benchmarks.samples < 3) {
                        const all = metaForecast.buildBenchmarks(rows, { resultType, minSpend });
                        if (all.samples > benchmarks.samples) {
                            deliveryFallback = true;
                            Object.assign(benchmarks, { cpm: all.cpm, ctr: all.ctr, frequency_30d: all.frequency_30d });
                            warnings.push(`Only ${benchmarks.samples} ${family.objective} sample(s) — CPM/CTR/frequency use all ${all.samples} campaign-months across objectives.`);
                        }
                    }
                    const inputs = metaForecast.resolveInputs(benchmarks, {
                        cpm: args.cpm, ctr: args.ctr, cvr: args.cvr, cost_per_result: args.cost_per_result, frequency_floor: args.frequency_floor,
                    });
                    const reachableShare = args.reachable_share > 0 && args.reachable_share <= 1 ? args.reachable_share : metaForecast.DEFAULT_REACHABLE_SHARE;
                    const dailyBudgets = [
                        ...(args.daily_budgets || []),
                        ...(args.monthly_budgets || []).map(m => Math.round(m / metaForecast.DAYS_PER_MONTH * 100) / 100),
                    ];
                    const curve = metaForecast.forecastCurve({ audience: audienceMid, dailyBudgets, inputs, resultType, reachableShare });
                    warnings.push(...curve.warnings);
                    if (!deliveryFallback && benchmarks.samples < 5 && args.cpm == null) warnings.push(`Only ${benchmarks.samples} benchmark sample(s) for ${family.objective} — treat the forecast as directional, or pass cpm/ctr/cvr overrides.`);
                    const modelsResults = !["reach", "link_clicks"].includes(resultType) && args.cvr == null && args.cost_per_result == null;
                    if (modelsResults && benchmarks.samples_with_results > 0 && benchmarks.samples_with_results < 5) warnings.push(`Conversion rate is based on only ${benchmarks.samples_with_results} campaign-month(s) with tracked ${resultType} — results range is wide; consider a cvr override.`);
                    const top = benchmarks.top_result_account;
                    if (modelsResults && top && top.share > 0.6 && benchmarks.samples_with_results > 1) warnings.push(`${Math.round(top.share * 100)}% of benchmark ${resultType} come from ${top.account} — conversion rate leans on one client's offer.`);

                    const r2 = v => v == null ? null : Math.round(v * 100) / 100;
                    const range = x => x && { low: r2(x.low), mid: r2(x.mid), high: r2(x.high), source: x.source };
                    result.forecast = {
                        result_type: resultType,
                        max_efficient_daily_budget: curve.max_efficient_daily_budget,
                        curve: curve.points,
                        inputs: {
                            cpm: range(inputs.cpm),
                            ctr: inputs.ctr && { low: r2(inputs.ctr.low * 100), mid: r2(inputs.ctr.mid * 100), high: r2(inputs.ctr.high * 100), unit: "%", source: inputs.ctr.source },
                            cvr: inputs.cvr && { low: r2(inputs.cvr.low * 100), mid: r2(inputs.cvr.mid * 100), high: r2(inputs.cvr.high * 100), unit: "%", source: inputs.cvr.source },
                            cost_per_result: range(inputs.cost_per_result),
                            frequency_floor_30d: r2(inputs.frequency_floor),
                            reachable_share: reachableShare,
                        },
                        benchmarks: {
                            objective: family.objective, lookback_days: days,
                            samples: benchmarks.samples, samples_with_results: benchmarks.samples_with_results,
                            delivery_metrics_from_all_objectives: deliveryFallback,
                            total_spend: benchmarks.total_spend, accounts: benchmarks.accounts, campaigns: benchmarks.campaigns,
                        },
                        assumptions: [
                            "Modeled, not Meta's forecast. CPM / CTR / click→result rate = median (mid) and p25/p75 (range) of our campaign-month samples with the same objective; results = clicks × rate.",
                            "Campaign-months with zero tracked results are excluded from the conversion rate (treated as untracked, not 0%).",
                            "Benchmarks are from other geos/offers — local CPM and conversion rates can differ materially.",
                            "Frequency never drops below the benchmark median 30-day frequency; once impressions saturate the audience, results scale with reach rather than spend (conservative).",
                            `Reachable audience = ${Math.round(reachableShare * 100)}% of the midpoint of Meta's monthly active audience range.`,
                        ],
                    };
                }
                if (warnings.length) result.warnings = warnings;
            } catch (e) {
                result = e.geoErrors ? { error: "Could not resolve geos.", geo_errors: e.geoErrors } : { error: e.message };
            }
        }

    } else if (name === "manage_meta_ad_rules") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [accountId, info] = acctMatch;
            const action = args.action || "list";
            const confirm = args.confirm === true;
            try {
                if (action === "list") {
                    const rules = await metaGetAll(`${metaActId(accountId)}/adrules_library`, {
                        fields: "id,name,status,evaluation_spec,execution_spec,schedule_spec",
                    });
                    result = { account: info.name, total: rules.length, rules: rules.map(r => ({
                        id: r.id, name: r.name, status: r.status,
                        evaluation_type: r.evaluation_spec?.evaluation_type,
                        execution_type: r.execution_spec?.execution_type,
                    })) };

                } else if (action === "read") {
                    if (!args.rule_id) { result = { error: "rule_id is required for read." }; }
                    else {
                        const rule = await metaGet(args.rule_id, { fields: "id,name,status,evaluation_spec,execution_spec,schedule_spec,created_time,updated_time" });
                        result = { account: info.name, rule };
                    }

                } else if (action === "create") {
                    if (!args.name || !args.evaluation_spec || !args.execution_spec) {
                        result = { error: "name, evaluation_spec, and execution_spec are required for create." };
                    } else {
                        const body = {
                            name: args.name,
                            evaluation_spec: JSON.stringify(args.evaluation_spec),
                            execution_spec: JSON.stringify(args.execution_spec),
                        };
                        if (args.schedule_spec) body.schedule_spec = JSON.stringify(args.schedule_spec);
                        if (args.status) body.status = args.status;
                        if (!confirm) {
                            result = { dry_run: true, message: "DRY RUN — set confirm=true to create", account: info.name, rule: { name: args.name, ...body } };
                        } else {
                            const data = await metaPost(`${metaActId(accountId)}/adrules_library`, body);
                            result = { success: true, account: info.name, rule_id: data.id, name: args.name };
                        }
                    }

                } else if (action === "update") {
                    if (!args.rule_id) { result = { error: "rule_id is required for update." }; }
                    else {
                        const body = {};
                        if (args.name) body.name = args.name;
                        if (args.evaluation_spec) body.evaluation_spec = JSON.stringify(args.evaluation_spec);
                        if (args.execution_spec) body.execution_spec = JSON.stringify(args.execution_spec);
                        if (args.schedule_spec) body.schedule_spec = JSON.stringify(args.schedule_spec);
                        if (args.status) body.status = args.status;
                        if (!confirm) {
                            result = { dry_run: true, message: "DRY RUN — set confirm=true to update", account: info.name, rule_id: args.rule_id, updates: body };
                        } else {
                            await metaPost(args.rule_id, body);
                            result = { success: true, account: info.name, rule_id: args.rule_id, updated_fields: Object.keys(body) };
                        }
                    }

                } else if (action === "delete") {
                    if (!args.rule_id) { result = { error: "rule_id is required for delete." }; }
                    else if (!confirm) {
                        result = { dry_run: true, message: "DRY RUN — set confirm=true to delete", account: info.name, rule_id: args.rule_id, warning: "This permanently deletes the rule." };
                    } else {
                        await metaDelete(args.rule_id);
                        result = { success: true, account: info.name, rule_id: args.rule_id, deleted: true };
                    }

                } else if (action === "preview") {
                    if (!args.rule_id) { result = { error: "rule_id is required for preview." }; }
                    else {
                        const data = await metaPost(`${args.rule_id}/preview`, {});
                        result = { account: info.name, rule_id: args.rule_id, preview: data };
                    }

                } else if (action === "execute") {
                    if (!args.rule_id) { result = { error: "rule_id is required for execute." }; }
                    else if (!confirm) {
                        result = { dry_run: true, message: "DRY RUN — set confirm=true to execute", account: info.name, rule_id: args.rule_id, warning: "This will run the rule immediately." };
                    } else {
                        const data = await metaPost(`${args.rule_id}/execute`, {});
                        result = { success: true, account: info.name, rule_id: args.rule_id, execution: data };
                    }

                } else if (action === "history") {
                    if (!args.rule_id) { result = { error: "rule_id is required for history." }; }
                    else {
                        const history = await metaGetAll(`${args.rule_id}/history`, {});
                        result = { account: info.name, rule_id: args.rule_id, total: history.length, entries: history.slice(0, 50) };
                    }
                } else {
                    result = { error: `Unknown action '${action}'. Valid: list, read, create, update, delete, preview, execute, history.` };
                }
            } catch (e) { result = { error: e.message }; }
        }

    } else if (name === "get_meta_pixel_health") {
        const resolved = resolveAccount(META_ACCOUNTS, args.account_name);
        if (resolved.error) {
            result = { error: `${resolved.error}. Available Meta accounts: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, info] = resolved.match;
            try {
                const all = await metaGetAll(`${metaActId(accountId)}/adspixels`, {
                    fields: "id,name,last_fired_time,is_unavailable,creation_time", limit: 50,
                });
                const pixels = args.pixel_id ? all.filter(p => String(p.id) === args.pixel_id) : all;
                if (args.pixel_id && !pixels.length) {
                    result = { error: `Pixel ${args.pixel_id} is not shared with ${info.name}. Pixels on this account: ${all.map(p => `${p.name} (${p.id})`).join(", ") || "none"}` };
                } else {
                    const nowMs = Date.now();
                    const win = metaPixel.statsWindow(nowMs, args.days);
                    const out = [];
                    for (const p of pixels) {
                        const row = { id: p.id, name: p.name, ...metaPixel.pixelStatus(p, nowMs) };
                        try {
                            const stats = await metaGetAll(`${p.id}/stats`, {
                                aggregation: "event", start_time: win.start_unix, end_time: win.end_unix,
                            });
                            Object.assign(row, metaPixel.summarizeStats(stats, { nowMs, days: win.days }));
                        } catch (e) {
                            row.stats_error = `Event counts unavailable: ${e.message}`;
                        }
                        out.push(row);
                    }
                    const firing = out.filter(p => p.status === "ACTIVE").length;
                    const silentEvents = out.flatMap(p => (p.events || []).filter(e => e.status === "GONE_SILENT").map(e => `${p.name}: ${e.event}`));
                    result = {
                        account: info.name,
                        account_id: metaActId(accountId),
                        pixel_count: out.length,
                        pixels: out,
                        message: !out.length ? "No pixels are shared with this ad account."
                            : `${firing}/${out.length} pixel(s) fired in the last 24h.` +
                              (silentEvents.length ? ` Gone silent (no fires in ${metaPixel.GONE_SILENT_HOURS}h): ${silentEvents.join("; ")}.` : ""),
                    };
                }
            } catch (e) {
                result = { account: info.name, error: e.message };
            }
        }

    } else if (name === "get_meta_ad_issues") {
        const search = (args.account_name || "").toLowerCase();
        const targets = Object.entries(META_ACCOUNTS).filter(([, info]) => !search || info.name.toLowerCase().includes(search));
        if (!targets.length) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const accounts = [];
            let totalIssues = 0;
            let errorCount = 0;
            for (const [accountId, info] of targets) {
                try {
                    const ads = await metaGetAll(`${metaActId(accountId)}/ads`, {
                        fields: "id,name,status,effective_status,ad_review_feedback,issues_info,campaign{name},adset{effective_status}",
                        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["DISAPPROVED", "PENDING_REVIEW", "WITH_ISSUES"] }]),
                    });
                    const activeAds = ads.filter(a => a.adset?.effective_status === "ACTIVE");
                    if (activeAds.length) {
                        totalIssues += activeAds.length;
                        accounts.push({
                            account: info.name,
                            issue_count: activeAds.length,
                            ads: activeAds.map(a => {
                                // issues_info carries the delivery error (code + summary);
                                // ad_review_feedback carries policy rejections. They are
                                // distinct, and an ad can be flagged with neither — report
                                // absence explicitly so a silent field is not read as "fine".
                                const issues = (a.issues_info || []).map(i => ({
                                    level: i.level, error_code: i.error_code,
                                    summary: i.error_summary, message: i.error_message,
                                    type: i.error_type,
                                }));
                                return {
                                    id: a.id, name: a.name, status: a.status,
                                    effective_status: a.effective_status,
                                    campaign: a.campaign?.name,
                                    review_feedback: a.ad_review_feedback ?? null,
                                    issues: issues.length ? issues : null,
                                    ...(issues.length || a.ad_review_feedback ? {} : {
                                        diagnosis: "Meta reported neither a delivery error nor policy feedback for this ad. That usually points at the ad set or campaign (conversion event, audience size, schedule or budget) rather than the ad itself.",
                                    }),
                                };
                            }),
                        });
                    }
                } catch (e) { errorCount++; accounts.push({ account: info.name, error: e.message }); }
            }
            const message = errorCount > 0
                ? `${errorCount} account(s) failed to check — results are incomplete.`
                : totalIssues === 0 ? "All Meta ads are approved and delivering." : `${totalIssues} ad(s) have issues.`;
            result = {
                checked: targets.length,
                errors: errorCount,
                total_issues: totalIssues,
                message,
                accounts,
            };
        }

    } else if (name === "get_meta_insights") {
        const search = (args.account_name || "").toLowerCase();
        const matches = Object.entries(META_ACCOUNTS).filter(([, info]) => info.name.toLowerCase().includes(search));
        const exact = matches.filter(([, info]) => info.name.toLowerCase() === search);
        const acctMatch = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
        if (!acctMatch && matches.length) {
            result = { error: "Ambiguous Meta account. Use an exact account name." };
        } else if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, info] = acctMatch;
            try {
                const level = args.level || "account";
                // Meta rejects platform_position alone (with action fields); it must be paired with publisher_platform.
                const breakdowns = args.breakdown === "platform_position" ? "publisher_platform,platform_position" : args.breakdown;
                if (args.include_ad_id && level !== "ad") throw new Error("Ad ID requires ad level");
                const nameFields = level === "ad" ? ",campaign_name,adset_name,ad_name"
                    : level === "adset" ? ",campaign_name,adset_name"
                    : level === "campaign" ? ",campaign_name" : "";
                const params = {
                    fields: "spend,impressions,clicks,ctr,cpc,cpm,actions,cost_per_action_type,reach,frequency" + nameFields
                        + (args.include_ad_id ? ",ad_id" : "") + (args.include_conversions ? ",conversions" : ""),
                    ...(breakdowns === "none" ? {} : { breakdowns }),
                };
                const datePreset = args.date_preset || (args.start_date ? undefined : "last_30d");
                if (datePreset) params.date_preset = datePreset;
                if (args.start_date && args.end_date) {
                    params.time_range = JSON.stringify({ since: args.start_date, until: args.end_date });
                }
                const endpoint = `${metaActId(accountId)}/insights`;
                const filters = [];
                if (args.campaign_name) filters.push({ field: "campaign.name", operator: "CONTAIN", value: args.campaign_name });
                if (args.adset_name) filters.push({ field: "adset.name", operator: "CONTAIN", value: args.adset_name });
                if (filters.length) params.filtering = JSON.stringify(filters);
                params.level = level;
                params.limit = 200;
                // Insights defaults to 7d_click + 1d_view regardless of the ad set's setting, so view-through
                // conversions inflate retargeting/cheap-impression placements. Let callers pick the window.
                const ATTRIBUTION_WINDOWS = { click_7d: ["7d_click"], click_1d: ["1d_click"], view_1d: ["1d_view"], click_7d_view_1d: ["7d_click", "1d_view"] };
                const attribution = args.attribution || "default";
                if (ATTRIBUTION_WINDOWS[attribution]) params.action_attribution_windows = JSON.stringify(ATTRIBUTION_WINDOWS[attribution]);
                else if (attribution === "ad_set_setting") params.use_unified_attribution_setting = true;

                const rows = await metaGetAll(endpoint, params);
                const formatted = rows.map(r => {
                    const row = {
                        ...(args.breakdown === "platform_position" ? { publisher_platform: r.publisher_platform } : {}),
                        ...(args.breakdown === "none" ? {} : { [args.breakdown]: r[args.breakdown] }),
                        spend: parseFloat(r.spend || 0),
                        impressions: parseInt(r.impressions || 0),
                        clicks: parseInt(r.clicks || 0),
                        ctr: parseFloat(r.ctr || 0),
                        cpc: parseFloat(r.cpc || 0),
                        cpm: parseFloat(r.cpm || 0),
                        reach: parseInt(r.reach || 0),
                    };
                    // With action_attribution_windows, each action carries per-window keys (e.g. "7d_click");
                    // `value` stays on Meta's default window, so sum the requested windows instead.
                    const windows = ATTRIBUTION_WINDOWS[attribution];
                    const windowValue = a => windows
                        ? windows.reduce((s, w) => s + parseFloat(a[w] || 0), 0)
                        : parseFloat(a.value);
                    if (args.include_ad_id) {
                        if (typeof r.ad_id !== "string" || !/^\d+$/.test(r.ad_id)) throw new Error("Missing Meta ad ID");
                        row.ad_id = r.ad_id;
                    }
                    if (args.include_conversions) {
                        if (r.conversions !== undefined && !Array.isArray(r.conversions)) throw new Error("Invalid conversions");
                        for (const event of r.conversions || []) {
                            const count = windowValue(event);
                            const key = "conversions_" + event.action_type;
                            if (!event.action_type || !Number.isFinite(count) || Object.hasOwn(row, key)) throw new Error("Invalid conversion event");
                            row[key] = count;
                        }
                    }
                    if (r.actions) {
                        for (const a of r.actions) {
                            const n = windowValue(a);
                            row[`actions_${a.action_type}`] = n;
                            if (windows && n > 0) row[`cost_per_${a.action_type}`] = row.spend / n;
                        }
                    }
                    if (r.cost_per_action_type && !windows) {
                        for (const a of r.cost_per_action_type) {
                            row[`cost_per_${a.action_type}`] = parseFloat(a.value);
                        }
                    }
                    if (level !== "account") {
                        row.campaign_name = r.campaign_name;
                        if (level === "adset" || level === "ad") row.adset_name = r.adset_name;
                        if (level === "ad") row.ad_name = r.ad_name;
                    }
                    return row;
                });
                const cap = args.include_ad_id || args.include_conversions || args.breakdown === "none" ? 5000 : formatted.length;
                result = { account: info.name, breakdown: args.breakdown, level, date_preset: datePreset, attribution, ...(args.include_conversions ? { conversions_requested: true } : {}),
                    total_rows: formatted.length, rows: formatted.slice(0, cap),
                    ...(formatted.length > cap ? { truncated: true } : {}) };
            } catch (e) { result = { error: e.message }; }
        }

    } else if (name === "get_meta_billing") {
        try {
            let accountId = null;
            if (args.account_id) {
                accountId = metaActId(String(args.account_id).trim());
            } else if (args.account_name) {
                const s = args.account_name.toLowerCase().trim();
                const configured = Object.entries(META_ACCOUNTS).filter(([, i]) => i.name.toLowerCase().includes(s));
                if (configured.length === 1) accountId = configured[0][0];
                else if (configured.length > 1) throw new Error(`Ambiguous account '${args.account_name}' matches: ${configured.map(([, i]) => i.name).join(", ")} — use the exact name or account_id`);
                else {
                    // Not in accounts.json (e.g. a finished flight): search everything the token can see.
                    const all = (await listMetaAdAccountsAll()).filter(a => (a.name || "").toLowerCase().includes(s));
                    if (all.length === 1) accountId = all[0].id;
                    else if (all.length > 1) throw new Error(`Ambiguous account '${args.account_name}' matches: ${all.map(a => `${a.name} (${a.id})`).join(", ")} — pass account_id`);
                    else throw new Error(`No Meta ad account matching '${args.account_name}' is accessible to this token. Pass account_id, or get access to the account in Business Manager.`);
                }
            } else {
                throw new Error("account_name or account_id is required");
            }

            const today = new Date().toISOString().slice(0, 10);
            const endDate = args.end_date || today;
            const startDate = args.start_date || new Date(Date.parse(endDate + "T00:00:00Z") - 90 * 86400000).toISOString().slice(0, 10);
            const warnings = [];

            const account = metaBilling.normalizeAccount(await metaGet(accountId, { fields: metaBilling.ACCOUNT_FIELDS }));

            let transactions = [];
            try {
                const rows = await metaGetAll(`${accountId}/transactions`, {
                    fields: metaBilling.TRANSACTION_FIELDS,
                    time_start: metaBilling.dateToUnix(startDate),
                    time_stop: metaBilling.dateToUnix(endDate) + 86400,
                    limit: 200,
                });
                transactions = rows.map(t => metaBilling.normalizeTransaction(t, account.timezone))
                    .filter(t => !t.charged_on || (t.charged_on >= startDate && t.charged_on <= endDate));
            } catch (e) {
                warnings.push(`Transactions unavailable (${e.message}). Needs billing access on the ad account; check Billing & Payments in Ads Manager.`);
            }

            const timeRange = JSON.stringify({ since: startDate, until: endDate });
            const daily = metaBilling.normalizeDailySpend(await metaGetAll(`${accountId}/insights`, {
                fields: "spend", level: "account", time_increment: 1, time_range: timeRange, limit: 500,
            }));
            const campaignRows = await metaGetAll(`${accountId}/insights`, {
                fields: "campaign_name,spend,date_start,date_stop", level: "campaign", time_range: timeRange, limit: 200,
            });
            const campaignsWithSpend = campaignRows
                .map(r => ({ campaign: r.campaign_name, spend: Math.round(parseFloat(r.spend || 0) * 100) / 100 }))
                .filter(r => r.spend > 0)
                .sort((a, b) => b.spend - a.spend);
            let activeCampaigns = [];
            try {
                activeCampaigns = (await metaGetAll(`${accountId}/campaigns`, {
                    fields: "name,effective_status", effective_status: JSON.stringify(["ACTIVE"]), limit: 200,
                })).map(c => c.name);
            } catch (e) {
                warnings.push(`Could not list active campaigns (${e.message})`);
            }

            const analysis = metaBilling.analyzeBilling({ account, transactions, daily, amount: args.amount });
            result = {
                account,
                in_accounts_json: !!META_ACCOUNTS[accountId],
                range: { start_date: startDate, end_date: endDate },
                analysis,
                transactions,
                daily_spend: daily,
                campaigns_with_spend: campaignsWithSpend,
                active_campaigns: activeCampaigns,
            };
            if (warnings.length) result.warnings = warnings;
        } catch (e) {
            result = { error: e.message };
        }

    } else if (name === "get_meta_ad_performance") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = Object.entries(META_ACCOUNTS).find(([, info]) => info.name.toLowerCase().includes(search));
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [accountId, info] = acctMatch;
            const dateRange = args.date_range || "LAST_30_DAYS";
            if (dateRange === "CUSTOM" && (!args.start_date || !args.end_date)) {
                result = { error: "start_date and end_date are required when date_range is CUSTOM." };
            } else {
                const { startDate, endDate } = metaAdPerfDateRange(dateRange, args.start_date, args.end_date);
                try {
                    const params = {
                        fields: "ad_id,ad_name,adset_name,campaign_name,spend,impressions,clicks,ctr,cpc,cpm,reach,actions,cost_per_action_type,action_values",
                        time_range: JSON.stringify({ since: startDate, until: endDate }),
                        level: "ad",
                        limit: 100,
                    };
                    if (args.campaign_name) {
                        params.filtering = JSON.stringify([{ field: "campaign.name", operator: "CONTAIN", value: args.campaign_name }]);
                    }

                    const rows = await metaGetAll(`${metaActId(accountId)}/insights`, params);
                    const actionVal = (arr, type) => parseFloat((arr || []).find(a => a.action_type === type)?.value || 0);

                    // effective_object_story_id lives on the ad object, not the insights
                    // endpoint (Graph API rejects it as an insights field) — fetch it separately.
                    const storyIdByAdId = {};
                    const adIds = [...new Set(rows.map(r => r.ad_id).filter(Boolean))];
                    if (adIds.length) {
                        const adObjects = await metaGetAll(`${metaActId(accountId)}/ads`, {
                            fields: "id,effective_object_story_id",
                            filtering: JSON.stringify([{ field: "id", operator: "IN", value: adIds }]),
                            limit: 100,
                        });
                        for (const a of adObjects) storyIdByAdId[a.id] = a.effective_object_story_id;
                    }

                    const minSpend = args.min_spend || 0;
                    let ads = rows.map(r => {
                        const spend = parseFloat(r.spend || 0);
                        const purchases = actionVal(r.actions, "purchase");
                        const revenue = actionVal(r.action_values, "purchase");
                        const cpa = purchases > 0 ? spend / purchases : null;
                        const roas = spend > 0 ? revenue / spend : null;
                        return {
                            ad_name: r.ad_name,
                            adset_name: r.adset_name,
                            campaign_name: r.campaign_name,
                            effective_object_story_id: storyIdByAdId[r.ad_id] || null,
                            spend: Math.round(spend * 100) / 100,
                            impressions: parseInt(r.impressions || 0),
                            clicks: parseInt(r.clicks || 0),
                            ctr: parseFloat(r.ctr || 0),
                            cpc: parseFloat(r.cpc || 0),
                            cpm: parseFloat(r.cpm || 0),
                            reach: parseInt(r.reach || 0),
                            link_clicks: actionVal(r.actions, "link_click"),
                            landing_page_views: actionVal(r.actions, "landing_page_view"),
                            purchases,
                            post_engagement: actionVal(r.actions, "post_engagement"),
                            revenue: Math.round(revenue * 100) / 100,
                            cpa: cpa !== null ? Math.round(cpa * 100) / 100 : null,
                            roas: roas !== null ? Math.round(roas * 100) / 100 : null,
                        };
                    }).filter(ad => ad.spend >= minSpend);

                    const sortBy = args.sort_by || "spend";
                    const sortKey = sortBy === "purchases" ? "purchases" : sortBy;
                    ads.sort((a, b) => (b[sortKey] ?? -Infinity) - (a[sortKey] ?? -Infinity));

                    const totals = ads.reduce((acc, ad) => {
                        acc.spend += ad.spend;
                        acc.clicks += ad.clicks;
                        acc.impressions += ad.impressions;
                        acc.purchases += ad.purchases;
                        acc.revenue += ad.revenue;
                        return acc;
                    }, { spend: 0, clicks: 0, impressions: 0, purchases: 0, revenue: 0 });

                    result = {
                        account: info.name,
                        date_range: dateRange,
                        start_date: startDate,
                        end_date: endDate,
                        ads,
                        summary: {
                            total_spend: Math.round(totals.spend * 100) / 100,
                            total_clicks: totals.clicks,
                            total_impressions: totals.impressions,
                            total_purchases: totals.purchases,
                            total_revenue: Math.round(totals.revenue * 100) / 100,
                            blended_cpa: totals.purchases > 0 ? Math.round((totals.spend / totals.purchases) * 100) / 100 : null,
                            blended_roas: totals.spend > 0 ? Math.round((totals.revenue / totals.spend) * 100) / 100 : null,
                        },
                    };
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else if (name === "update_meta_object") {
        const search = (args.account_name || "").toLowerCase();
        const { match: acctMatch, error: acctMatchErr } = resolveAccount(META_ACCOUNTS, search, { confirmed: args.confirm === true });
        if (!acctMatch) {
            result = { error: acctMatchErr };
        } else {
            const [, info] = acctMatch;
            const confirm = args.confirm === true;
            const updates = args.updates || {};
            const body = { ...updates };
            const budgetFields = Object.keys(BUDGET_LIMITS);
            const budgetValues = {};
            for (const f of budgetFields) {
                if (body[f] !== undefined) budgetValues[f] = body[f];
            }
            const budgetErrors = validateBudgets(budgetValues);
            if (budgetErrors) {
                result = { error: budgetErrors.join(" | ") };
            } else {
                const budgetLines = budgetConfirmationSummary(budgetValues);
                for (const f of budgetFields) {
                    if (body[f] !== undefined) body[f] = Math.round(body[f] * 100);
                }
                if (body.bid_strategy === "BID_CAP") body.bid_strategy = "LOWEST_COST_WITH_BID_CAP";
                if (body.roas_control) {
                    body.bid_constraints = JSON.stringify({ roas_average_floor: Math.round(body.roas_control * 10000) });
                    delete body.roas_control;
                }
                // Creative swap: show what is being replaced and warn when it
                // resets learning on a delivering ad.
                let creativeSwap = null;
                if (args.level === "ad" && updates.creative?.creative_id) {
                    const ad = await metaGet(args.object_id, { fields: "id,name,status,effective_status,creative{id}" });
                    creativeSwap = { ad_name: ad.name, status: ad.status, effective_status: ad.effective_status, current_creative_id: ad.creative?.id ?? null, new_creative_id: String(updates.creative.creative_id) };
                    if (ad.status === "ACTIVE" || ad.effective_status === "ACTIVE") {
                        creativeSwap.warning = "This ad is ACTIVE. Swapping its creative counts as a significant edit: the ad set re-enters the learning phase and accumulated delivery optimization is reset. Consider pausing first or swapping during a low-stakes window.";
                    }
                }
                // Targeting is replaced wholesale by Meta — show the live spec
                // (also available via manage_meta get_adset) and flag drops.
                let targetingCheck = null;
                if (args.level === "adset" && updates.targeting && !confirm) {
                    try {
                        const live = (await metaGet(args.object_id, { fields: "targeting" })).targeting || {};
                        const dropped = Object.keys(live).filter(k => !(k in updates.targeting));
                        targetingCheck = { current_targeting: live, dropped_keys: dropped };
                    } catch (e) { targetingCheck = { current_targeting_error: e.message }; }
                }
                if (!confirm) {
                    const dryRun = { dry_run: true, message: "DRY RUN — set confirm=true to apply", account: info.name, object_id: args.object_id, level: args.level, updates: body };
                    if (targetingCheck) {
                        dryRun.targeting_check = targetingCheck;
                        if (targetingCheck.dropped_keys?.length) dryRun.warnings = [`Targeting is replaced, not merged. These current keys would be removed: ${targetingCheck.dropped_keys.join(", ")}`];
                    }
                    if (budgetLines.length) dryRun.budget_confirmation = "BUDGET CHANGES (in dollars):\n" + budgetLines.join("\n");
                    if (creativeSwap) {
                        dryRun.creative_swap = creativeSwap;
                        if (creativeSwap.warning) dryRun.warnings = [creativeSwap.warning];
                    }
                    result = dryRun;
                } else if (budgetLines.length && !args.budget_confirmed) {
                    result = { error: "BUDGET CHANGE REQUIRES CONFIRMATION. Set budget_confirmed=true in addition to confirm=true. Do not retry without budget_confirmed=true. Budget changes:\n" + budgetLines.join("\n"), code: "NEEDS_BUDGET_CONFIRMED" };
                } else {
                    try {
                        await metaPost(args.object_id, body);
                        result = { success: true, account: info.name, object_id: args.object_id, level: args.level, updated_fields: Object.keys(updates) };
                        if (budgetLines.length) result.budget_applied = budgetLines.join(", ");
                        if (creativeSwap) result.creative_swap = creativeSwap;
                    } catch (e) { result = { error: e.message }; }
                }
            }
        }

    } else if (name === "manage_meta_leads") {
        const search = (args.account_name || "").toLowerCase();
        const acctMatch = resolveAccount(META_ACCOUNTS, search).match;
        if (!acctMatch) {
            result = { error: `No Meta account found matching '${args.account_name}'. Available: ${Object.values(META_ACCOUNTS).map(a => a.name).join(", ")}` };
        } else {
            const [, info] = acctMatch;
            const pageId = info.page_id;
            if (!pageId && args.action === "list_forms") {
                result = { error: `No page_id configured for '${info.name}'. Add page_id to accounts.json.` };
            } else {
                try {
                    if (args.action === "list_forms") {
                        const forms = await metaGetAll(`${pageId}/leadgen_forms`, {
                            fields: "id,name,status,leads_count,created_time,questions",
                        });
                        result = {
                            account: info.name, page_id: pageId, total: forms.length,
                            forms: forms.map(f => ({
                                id: f.id, name: f.name, status: f.status,
                                leads_count: f.leads_count, created_time: f.created_time,
                                questions: f.questions?.map(q => q.label || q.key),
                            })),
                        };
                    } else if (args.action === "get_leads") {
                        if (!args.form_id) { result = { error: "form_id is required for get_leads." }; }
                        else {
                            const limit = args.limit || 100;
                            const leads = await metaGetAll(`${args.form_id}/leads`, {
                                fields: "id,created_time,field_data,ad_id,ad_name",
                                limit,
                            });
                            result = {
                                account: info.name, form_id: args.form_id, total: leads.length,
                                leads: leads.slice(0, limit).map(l => ({
                                    id: l.id, created_time: l.created_time,
                                    ad_name: l.ad_name,
                                    fields: l.field_data?.reduce((acc, f) => { acc[f.name] = f.values?.join(", "); return acc; }, {}),
                                })),
                            };
                        }
                    } else if (args.action === "create_form") {
                        if (!pageId) { result = { error: `No page_id configured for '${info.name}'.` }; }
                        else if (!args.form_name) { result = { error: "form_name is required for create_form." }; }
                        else if (!args.questions || !args.questions.length) { result = { error: "questions array is required for create_form." }; }
                        else if (!args.privacy_policy_url) { result = { error: "privacy_policy_url is required for create_form." }; }
                        else {
                            const formQuestions = args.questions.map(q => {
                                if (q.type === "FULL_NAME" || q.type === "EMAIL" || q.type === "PHONE" || q.type === "CITY" || q.type === "STATE" || q.type === "ZIP") {
                                    return { type: q.type };
                                }
                                const cq = { type: "CUSTOM", key: q.key, label: q.label };
                                if (q.options && q.options.length) cq.options = q.options;
                                return cq;
                            });
                            const followUpUrl = (args.thank_you_page && args.thank_you_page.website_url) || args.privacy_policy_url;
                            const formBody = {
                                name: args.form_name,
                                questions: JSON.stringify(formQuestions),
                                privacy_policy: JSON.stringify({ url: args.privacy_policy_url }),
                                follow_up_action_url: followUpUrl,
                                locale: "EN_US",
                            };
                            if (args.thank_you_page) {
                                formBody.thank_you_page = JSON.stringify({
                                    title: args.thank_you_page.title || "Thank You!",
                                    body: args.thank_you_page.body || "",
                                    button_text: args.thank_you_page.button_text || "Visit Website",
                                    button_type: "VIEW_WEBSITE",
                                    website_url: args.thank_you_page.website_url || followUpUrl,
                                });
                            }
                            if (args.confirm === true) {
                                const created = await metaPost(`${pageId}/leadgen_forms`, formBody);
                                result = {
                                    account: info.name, page_id: pageId,
                                    form_id: created.id, status: "created",
                                    form_name: args.form_name,
                                    questions: formQuestions,
                                };
                            } else {
                                result = {
                                    dry_run: true, account: info.name, page_id: pageId,
                                    form_name: args.form_name,
                                    questions: formQuestions,
                                    privacy_policy_url: args.privacy_policy_url,
                                    thank_you_page: args.thank_you_page || null,
                                    note: "Set confirm=true to create the form.",
                                };
                            }
                        }
                    } else {
                        result = { error: `Unknown action '${args.action}'. Valid: list_forms, get_leads, create_form.` };
                    }
                } catch (e) { result = { error: e.message }; }
            }
        }

    } else {
        result = { error: `Unknown tool: ${name}` };
    }


    return result;
}

async function main() {
    try {
        if (writeStore instanceof PostgresWriteStore) await writeStore.db();
        else fs.mkdirSync(writeStore.directory, { recursive: true, mode: 0o700 });
        writeStorageReady = true;
    } catch (error) {
        console.error("[write-state] initialization failed", { code: error.code || "WRITE_STATE_ERROR" });
    }
    const PORT = process.env.PORT;

    if (PORT && accountsSync.enabled) {
        await refreshAccountsFromGitHub();
        setInterval(refreshAccountsFromGitHub, ACCOUNTS_REFRESH_MS).unref();
    }

    if (PORT) {
        // ── HTTP/SSE mode (Railway) ──────────────────────────────────────────
        // Auth: every /sse connection must present MCP_AUTH_TOKEN, either as
        // "Authorization: Bearer <token>" or "?token=<token>" (EventSource
        // clients can't set headers). /messages is protected by the session ID,
        // which only exists after an authenticated /sse handshake.
        // Fails closed: if MCP_AUTH_TOKEN is unset, all connections are refused.
        const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || null;
        if (!AUTH_TOKEN) {
            console.error("WARNING: MCP_AUTH_TOKEN is not set — refusing all SSE connections until it is configured in Railway Variables.");
        }

        const isAuthorized = (req, url) => {
            if (!AUTH_TOKEN) return false;
            const header = req.headers["authorization"] || "";
            if (sameSecret(header, `Bearer ${AUTH_TOKEN}`)) return true;
            if (sameSecret(url.searchParams.get("token"), AUTH_TOKEN)) return true;
            return false;
        };

        const transports = {};

        const httpServer = http.createServer(safeHttpHandler(async (req, res) => {
            const url = new URL(req.url, `http://localhost`);

            if (url.pathname === "/sse") {
                if (!isAuthorized(req, url)) {
                    res.writeHead(401, { "Content-Type": "text/plain" });
                    res.end(AUTH_TOKEN ? "Unauthorized" : "Server auth not configured (MCP_AUTH_TOKEN missing)");
                    return;
                }
                const transport = new SSEServerTransport("/messages", res);
                transports[transport.sessionId] = transport;
                res.on("close", () => delete transports[transport.sessionId]);
                const sseServer = makeServer();
                await sseServer.connect(transport);

            } else if (url.pathname === "/messages") {
                const sessionId = url.searchParams.get("sessionId");
                const transport = transports[sessionId];
                if (!transport) { res.writeHead(404); res.end("Session not found"); return; }
                const body = await readJson(req);
                await transport.handlePostMessage(req, res, body);

            } else if (url.pathname === "/digest/run") {
                // Manual digest trigger. Auth is its own DIGEST_TRIGGER_TOKEN,
                // separate from MCP_AUTH_TOKEN, and fails closed when unset.
                const { handleDigestRequest } = require("./src/digest/schedule");
                await handleDigestRequest(req, res, url, {
                    resolve: (name) => (args) => handleToolCall(name, args),
                    getConfig: () => ({
                        ...require("./src/digest/config").CONFIG,
                        accounts: require("./src/digest/config").buildAccountsFromData({ google: GOOGLE_ACCOUNTS, meta: META_ACCOUNTS }),
                    }),
                });

            } else if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
                // Streamable HTTP transport (stateless) — this is what claude.ai
                // custom connectors speak, so it's how Claude mobile reaches this
                // server. Each request gets its own transport + Server instance;
                // there is no session to resume or delete, hence 405 on GET/DELETE.
                // The connector UI can't set headers, so the token may ride the
                // query (?token=) or the path (/mcp/<token>).
                const pathToken = url.pathname.startsWith("/mcp/") ? decodeURIComponent(url.pathname.slice(5)) : null;
                if (!isAuthorized(req, url) && !sameSecret(pathToken, AUTH_TOKEN)) {
                    res.writeHead(401, { "Content-Type": "text/plain" });
                    res.end(AUTH_TOKEN ? "Unauthorized" : "Server auth not configured (MCP_AUTH_TOKEN missing)");
                    return;
                }
                if (req.method !== "POST") {
                    res.writeHead(405, { "Content-Type": "text/plain" });
                    res.end("Method not allowed — stateless /mcp only supports POST.");
                    return;
                }
                const body = await readJson(req);
                const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
                res.on("close", () => transport.close());
                const mcpServer = makeServer();
                await mcpServer.connect(transport);
                await transport.handleRequest(req, res, body);

            } else if (url.pathname === "/healthz") {
                const ready = writeStorageReady && !!AUTH_TOKEN;
                res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: ready ? "ready" : "not_ready",
                    build_sha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.BUILD_SHA || "local" }));

            } else if (url.pathname === "/") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("KayComm MCP Server v2 — running" + (AUTH_TOKEN ? "" : " (auth not configured)"));

            } else {
                // 404 everything else. A 200 here made claude.ai's OAuth discovery
                // probes (/.well-known/*, /register) think this server had a
                // sign-in service, breaking custom-connector setup.
                res.writeHead(404, { "Content-Type": "text/plain" });
                res.end("Not found");
            }
        }));
        httpServer.requestTimeout = 30000;
        httpServer.headersTimeout = 15000;

        httpServer.listen(parseInt(PORT), () => {
            console.error(`KayComm MCP running on port ${PORT} (SSE mode: /sse + /messages; Streamable HTTP: /mcp; auth ${AUTH_TOKEN ? "enabled" : "NOT CONFIGURED"})`);
        });

        // ── Morning pacing digest ────────────────────────────────────────────
        // HTTP mode only. In stdio mode this process is a short-lived local
        // Claude Desktop child, so a 7am cron there would never fire (and if it
        // did, it would post a duplicate). Opt out with DIGEST_ENABLED=0.
        // resolve wires the digest straight into handleToolCall, skipping the
        // HTTP round trip and the MCP auth token.
        if (process.env.DIGEST_ENABLED !== "0") {
            try {
                const { registerDigest } = require("./src/digest/schedule");
                registerDigest({
                    resolve: (name) => (args) => handleToolCall(name, args),
                    getConfig: () => ({
                        ...require("./src/digest/config").CONFIG,
                        accounts: require("./src/digest/config").buildAccountsFromData({ google: GOOGLE_ACCOUNTS, meta: META_ACCOUNTS }),
                    }),
                });
            } catch (err) {
                console.error("[digest] failed to register, server continues:", err.message);
            }
        }

        // ── Change event archiver ────────────────────────────────────────────
        // Daily sweep of change_event data into Postgres before the 30-day API
        // window closes. Opt out with ARCHIVE_ENABLED=0 or by not setting DATABASE_URL.
        if (process.env.ARCHIVE_ENABLED !== "0" && process.env.DATABASE_URL) {
            try {
                const cron = require("node-cron");
                const { collectAll } = require("./src/archive/change_collector");
                cron.schedule("0 6 * * *", async () => {
                    const started = Date.now();
                    try {
                        const results = await collectAll();
                        console.log(`[archive] completed in ${Date.now() - started}ms`, JSON.stringify(results));
                    } catch (err) {
                        console.error("[archive] run failed:", err);
                    }
                }, { timezone: "America/New_York" });
                console.log("[archive] scheduled daily at 6:00 AM ET");
            } catch (err) {
                console.error("[archive] failed to register, server continues:", err.message);
            }
        }

        // Railway sends SIGTERM on every redeploy. Without this, node dies
        // instantly and in-flight requests / open SSE streams are severed.
        let shuttingDown = false;
        const shutdown = (sig) => {
            if (shuttingDown) return;
            shuttingDown = true;
            console.error(`Received ${sig} — draining connections, then exiting`);
            try { require("./src/archive/db").shutdown(); } catch (_) {}
            httpServer.close(() => process.exit(0));
            // Railway allows ~10s before SIGKILL; don't hang past that.
            setTimeout(() => {
                console.error("Drain timed out — forcing exit");
                process.exit(0);
            }, 10000).unref();
        };
        process.on("SIGTERM", () => shutdown("SIGTERM"));
        process.on("SIGINT", () => shutdown("SIGINT"));

    } else {
        // ── stdio mode (local Claude Desktop) ───────────────────────────────
        const transport = new StdioServerTransport();
        await server.connect(transport);
    }
}

module.exports = {
    handleToolCall, makeServer, main,
    getPacingLabel, getFlightPacing, buildDailyBudgetRec, getDateInfo, getCompareDateRanges, searchTermPage, getEffectiveBudget, pctChange,
    // Exported for tests
    clampTopN, fetchPlacementPerformance, PLACEMENT_VIEWS, shapeAgg, emptyAgg, addAgg, mergeAgg, listingCaseValueLabel, SHOPPING_GROUP_DIMENSIONS,
    buildPmaxChannelReport, pmaxChannelName,
    matchByName, skippedRow, partitionSkipped, reportingPeriod, selectDetailAccounts, fetchMetaDailyBudgets, metaLifetimeDailyEquivalent,
    fetchMetaMTD, fetchGoogleDailyBudgets, inCampaignScope,
    resolveAccount, buildAccountContext, addDays,
    collectPolicyViolations, googleAdsError, createGoogleCampaignFull, addCampaignExtensions, normalizeCallAsset, addKeywordsToAdGroup,
    validateRsaPaths, rsaPathFields, addRSAToAdGroup, updateRSA,
    buildCampaignBudgetLines,
    normalizeGeoTargetSpec, buildGeoCriterion, shapeGeoCriteria, geoTargetToSpec, planGeoTargetingChange,
    describeGeoSpec, parseProximityAddress, createPmaxCampaignFull, createVideoCampaignFull,
    googleSearch, getGoogleAccessToken,
};

if (require.main === module && !process.env.MCP_TEST) main().catch(console.error);
