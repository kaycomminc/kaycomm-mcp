process.env.MCP_TEST = "1";
process.env.ACCOUNTS_FILE = require("node:path").join(__dirname, "fixtures", "accounts-2026-10-25.json");
const test = require("node:test");
const assert = require("node:assert/strict");
const realFetch = global.fetch;
const queries = [];
global.fetch = async (url, opts) => {
    if (String(url).includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture" });
    const { query, pageToken } = JSON.parse(opts.body);
    queries.push(query);
    if (query.includes("FROM search_term_view")) {
        const row = { searchTermView: { searchTerm: "demo" }, campaign: { name: "Example" }, metrics: { costMicros: "4000000" } };
        return Response.json(pageToken ? { results: [row] } : { results: Array(500).fill(row), nextPageToken: "second" });
    }
    return Response.json({ results: [] });
};
const { handleToolCall, getCompareDateRanges } = require("../server");
global.fetch = realFetch;

test("matched MTD handles short months, leap years and January", () => {
    const ranges = today => getCompareDateRanges("mtd_vs_prior_mtd", today);
    assert.equal(ranges("2026-12-13").p2.end, "2026-11-12");
    assert.equal(ranges("2026-03-31").p1.end, "2026-03-28");
    assert.equal(ranges("2024-03-31").p2.end, "2024-02-29");
    assert.equal(ranges("2026-01-02").p2.start, "2025-12-01");
    assert.throws(() => ranges("2026-12-01"), /No complete/);
});

test("matched month option passes the public tool schema", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 13, 16) });
    const compare = comparison => handleToolCall("compare_periods", { account_name: "FAMU Online", comparison });
    const r = await compare("mtd_vs_prior_mtd");
    assert.deepEqual(r.periods.map(p => p.days), [12, 12]);
    assert.equal(r.comparable, true);
    const full = await compare("this_month_vs_last_month");
    assert.equal(full.comparable, false);
    assert.equal(full.google.spend.trend, null);
    assert.equal(full.google.spend.change, null);
});

test("all Google pages contribute to totals before display and summary caps", async () => {
    const search = args => handleToolCall("get_search_terms", { account_name: "FAMU Online", ...args });
    const first = await search({ limit: 500 });
    assert.equal(first.total_terms, 501);
    assert.equal(first.wasted.length, 25);
    assert.equal(first.next_offset, 500);
    assert.deepEqual(first.totals.candidates, { count: 501, cost: 2004 });
    assert.ok(first._meta.warnings.length);
    assert.ok(queries.filter(q => q.includes("FROM search_term_view")).every(q => !/LIMIT 500/.test(q)));
    const last = await search({ offset: first.next_offset });
    assert.equal(last.all_terms.length, 1);
    assert.equal(last.next_offset, null);
    const summary = await search({ summary_only: true });
    assert.equal(summary.all_terms, undefined);
    assert.equal(summary.totals.reported.cost, 2004);
    assert.ok((await search({ offset: -1 })).error);
});

test("batch schema has no write mode and rejects nested confirmation", async () => {
    const row = { platform: "google", level: "campaign", account_id: "1", object_id: "2", updates: { daily_budget: 20 } };
    for (const args of [{ confirm: true, changes: [row] }, { changes: [{ ...row, confirm: true }] }, { changes: [] }]) {
        const r = await handleToolCall("preview_change_batch", args);
        assert.equal(r.code, "INVALID_ARGUMENT");
    }
    const r = await handleToolCall("preview_change_batch", { changes: [row] });
    assert.equal(r.dry_run, true);
    assert.match(r.results[0].error, /Unknown/);
});

test("review isolates mismatches, duplicate IDs and shared funding", async () => {
    const { review } = require("../src/change-review");
    const base = { platform: "google", account_id: "1", level: "campaign", object_id: "2", updates: { daily_budget: 15 } };
    const meta = { ...base, platform: "meta", object_id: "4" };
    const r = await review([base, meta, { ...meta, object_id: "5" }, { ...meta, object_id: "6" }, { ...meta, object_id: "6" }], {
        mapLimit: (rows, n, fn) => Promise.all(rows.map(fn)), validateBudgets: () => null,
        googleAccounts: { 1: { name: "Example" } }, metaAccounts: { act_1: { name: "Example" } },
        googleCampaigns: async () => ["2", "3"].map(id => ({ id, budget_resource: "shared", daily_budget: "$12.50" })),
        metaObject: async row => ({ id: row.object_id, account_id: row.object_id === "4" ? "1" : "9", daily_budget: "500" }),
    });
    assert.deepEqual(r.results[0].affected_campaign_ids, ["2", "3"]);
    assert.equal(r.results[1].current.daily_budget, 5);
    assert.match(r.results[2].error, /changed/);
    assert.match(r.results[3].error, /Duplicate/);
    assert.match(r.results[4].error, /Duplicate/);
});

test("local account preview accepts whole-month allocations and rejects gaps", async () => {
    const preview = through => handleToolCall("manage_accounts", {
        action: "add", name: "Fixture plan", platform: "google", id: "1234567012", budget: 300,
        pacing_steps: [{ from: "2026-12-01", through, budget: 300 }],
    });
    const valid = await preview("2026-12-31");
    assert.equal(valid.dry_run, true, valid.error);
    assert.equal(valid.entry.pacing_steps.length, 1);
    assert.match((await preview("2026-12-30")).error, /cover/);
});
