// create_meta_audience rule-based types: rule JSON builders + handler dry runs.
// Hermetic: synthetic accounts fixture, mocked Graph API, no POSTs allowed.
process.env.MCP_TEST = "1";
process.env.META_ACCESS_TOKEN = "synthetic-meta-token";
process.env.ACCOUNTS_FILE = require("node:path").join(__dirname, "fixtures", "accounts-2026-10-25.json");
const test = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../src/meta-audience-rules");

const ACT = "482088457883195"; // Summit Express in the fixture
const PIXEL = "1172678468942373";
const CAMPAIGN = "120200000000000001";
const requests = [];
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const method = options.method || "GET";
    requests.push({ method, path: u.pathname });
    if (method !== "GET") throw new Error(`Unexpected ${method} ${u.pathname} during a dry run`);
    if (u.pathname.endsWith(`/act_${ACT}/adspixels`)) return json({ data: [{ id: PIXEL }] });
    if (u.pathname.endsWith(`/${CAMPAIGN}/ads`)) return json({ data: [
        { id: "a1", creative: { object_story_spec: { video_data: { video_id: "901" } } } },
        { id: "a2", creative: { video_id: "902" } },
        { id: "a3", creative: { asset_feed_spec: { videos: [{ video_id: "903" }, { video_id: "901" }] } } },
        { id: "a4", creative: {} },
    ] });
    if (u.pathname.endsWith(`/${CAMPAIGN}`)) return json({ id: CAMPAIGN, account_id: ACT });
    throw new Error(`Unexpected URL ${u.pathname}`);
};
const { handleToolCall } = require("../server.js");
test.after(() => { global.fetch = realFetch; });

const filters = r => r.filter.filters;

test("website: all visitors uses ALL_VISITORS url i_contains '' with 30-day default", () => {
    const { rule, retention_days } = rules.buildAudienceRule("website", { pixel_id: PIXEL });
    assert.equal(retention_days, 30);
    assert.deepEqual(rule, { inclusions: { operator: "or", rules: [{
        event_sources: [{ id: PIXEL, type: "pixel" }],
        retention_seconds: 30 * 86400,
        filter: { operator: "and", filters: [{ field: "url", operator: "i_contains", value: "" }] },
        template: "ALL_VISITORS",
    }] } });
});

test("website: events become OR'd event-eq rules; duplicates dropped", () => {
    const { rule } = rules.buildAudienceRule("website", { pixel_id: PIXEL, events: ["AddToCart", "Purchase", "AddToCart"], retention_days: 180 });
    assert.equal(rule.inclusions.operator, "or");
    assert.equal(rule.inclusions.rules.length, 2);
    assert.deepEqual(rule.inclusions.rules.map(r => filters(r)[0]), [
        { field: "event", operator: "eq", value: "AddToCart" },
        { field: "event", operator: "eq", value: "Purchase" },
    ]);
    for (const r of rule.inclusions.rules) assert.equal(r.retention_seconds, 180 * 86400);
});

test("website: retention max 180, pixel and event names validated", () => {
    assert.throws(() => rules.buildAudienceRule("website", { pixel_id: PIXEL, retention_days: 181 }), /1 to 180/);
    assert.throws(() => rules.buildAudienceRule("website", { pixel_id: PIXEL, retention_days: 0 }), /1 to 180/);
    assert.throws(() => rules.buildAudienceRule("website", {}), /pixel_id/);
    assert.throws(() => rules.buildAudienceRule("website", { pixel_id: PIXEL, events: ["Purchase\",\"x"] }), /Invalid pixel event/);
});

test("page and Instagram engagement: page_engaged / ig_business_profile_all, max 365", () => {
    const page = rules.buildAudienceRule("page_engagement", { page_id: "102186224932802" });
    assert.equal(page.retention_days, 365);
    const pr = page.rule.inclusions.rules[0];
    assert.deepEqual(pr.event_sources, [{ id: "102186224932802", type: "page" }]);
    assert.deepEqual(filters(pr), [{ field: "event", operator: "eq", value: "page_engaged" }]);
    assert.equal(pr.retention_seconds, 365 * 86400);

    const ig = rules.buildAudienceRule("instagram_engagement", { instagram_account_id: "3282879611787921", retention_days: 90 });
    const ir = ig.rule.inclusions.rules[0];
    assert.deepEqual(ir.event_sources, [{ id: "3282879611787921", type: "ig_business" }]);
    assert.deepEqual(filters(ir), [{ field: "event", operator: "eq", value: "ig_business_profile_all" }]);
    assert.equal(ir.retention_seconds, 90 * 86400);

    assert.throws(() => rules.buildAudienceRule("page_engagement", { page_id: "1", retention_days: 366 }), /1 to 365/);
    assert.throws(() => rules.buildAudienceRule("instagram_engagement", {}), /instagram_account_id/);
});

test("video: thresholds map to Meta events; all videos share one rule", () => {
    const expected = { "3s": "video_watched", thruplay: "video_view_15s", "50_percent": "video_view_50_percent", "95_percent": "video_completed" };
    for (const [threshold, event] of Object.entries(expected)) {
        const { rule } = rules.buildAudienceRule("video", { video_ids: ["11", "12", "11"], video_threshold: threshold, retention_days: 60 });
        const r = rule.inclusions.rules[0];
        assert.deepEqual(r.event_sources, [{ id: "11", type: "video" }, { id: "12", type: "video" }]);
        assert.deepEqual(filters(r), [{ field: "event", operator: "eq", value: event }]);
        assert.equal(r.retention_seconds, 60 * 86400);
    }
    assert.throws(() => rules.buildAudienceRule("video", { video_ids: [] }), /at least one video/);
    assert.throws(() => rules.buildAudienceRule("video", { video_ids: ["1"], video_threshold: "10s" }), /video_threshold/);
});

test("body: rule is a JSON string, prefill true by default, video gets subtype ENGAGEMENT", () => {
    const web = rules.buildAudienceBody("website", { name: "Web 30d", pixel_id: PIXEL });
    assert.equal(web.body.prefill, true);
    assert.equal(web.body.subtype, undefined);
    assert.deepEqual(JSON.parse(web.body.rule), web.rule);
    assert.equal(rules.buildAudienceBody("website", { name: "x", pixel_id: PIXEL, prefill: false }).body.prefill, false);
    assert.equal(rules.buildAudienceBody("video", { name: "v", video_ids: ["1"] }).body.subtype, "ENGAGEMENT");
    const legacy = rules.videoLegacyBody({ name: "v", video_threshold: "95_percent" }, ["1", "2"], 30);
    assert.deepEqual(JSON.parse(legacy.rule), [{ object_id: "1", event_name: "video_completed" }, { object_id: "2", event_name: "video_completed" }]);
    assert.equal(legacy.retention_days, 30);
});

test("handler dry run: website audience returns rule JSON and makes no POST", async () => {
    requests.length = 0;
    const r = await handleToolCall("create_meta_audience", {
        account_name: "Summit Express", type: "website", name: "Web - Purchasers 180d",
        pixel_id: PIXEL, events: ["Purchase"], retention_days: 180,
    });
    assert.equal(r.dry_run, true, JSON.stringify(r));
    assert.equal(r.account, "Summit Express");
    assert.equal(r.audience.prefill, true);
    assert.deepEqual(filters(r.rule.inclusions.rules[0]), [{ field: "event", operator: "eq", value: "Purchase" }]);
    assert.ok(requests.every(x => x.method === "GET"));
});

test("handler dry run: video from campaign resolves every video in its ads", async () => {
    const r = await handleToolCall("create_meta_audience", {
        account_name: "Summit Express", type: "video", name: "BF video 50%",
        campaign_id: CAMPAIGN, video_threshold: "50_percent",
    });
    assert.equal(r.dry_run, true, JSON.stringify(r));
    assert.deepEqual(r.videos_from_campaign, ["901", "902", "903"]);
    assert.deepEqual(r.rule.inclusions.rules[0].event_sources.map(s => s.id), ["901", "902", "903"]);
    assert.equal(r.audience.subtype, "ENGAGEMENT");
});

test("handler: pixel not on the account is rejected; bad retention is an error", async () => {
    const wrongPixel = await handleToolCall("create_meta_audience", {
        account_name: "Summit Express", type: "website", name: "x", pixel_id: "999",
    });
    assert.ok(wrongPixel.error || wrongPixel._meta?.status === "error", JSON.stringify(wrongPixel));
    assert.equal(wrongPixel.dry_run, undefined);
    const tooLong = await handleToolCall("create_meta_audience", {
        account_name: "Summit Express", type: "page_engagement", name: "x", page_id: "1", retention_days: 400,
    });
    assert.match(String(tooLong.error || JSON.stringify(tooLong)), /1 to 365/);
});
