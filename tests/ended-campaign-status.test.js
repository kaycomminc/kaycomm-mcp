process.env.MCP_TEST = "1";
process.env.ACCOUNTS_FILE = require("node:path").join(__dirname, "fixtures", "accounts-2026-10-25.json");
const test = require("node:test");
const assert = require("node:assert/strict");

// Regression: Google keeps status ENABLED on a campaign whose end date has
// passed (UI shows "Ended"). Budget/list tools must not report it as live.
test.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 11, 17) });
test.after(() => test.mock.timers.reset());

const CAMPAIGNS = [
    { campaign: { id: "1", name: "Live Search", status: "ENABLED", advertisingChannelType: "SEARCH",
                  servingStatus: "SERVING", resourceName: "customers/1481569045/campaigns/1" },
      campaignBudget: { amountMicros: "50000000" } },
    { campaign: { id: "2", name: "Old Test", status: "ENABLED", advertisingChannelType: "SEARCH",
                  servingStatus: "ENDED", endDateTime: "2025-05-16 23:59:59",
                  resourceName: "customers/1481569045/campaigns/2" },
      campaignBudget: { amountMicros: "100000000" } },
    { campaign: { id: "3", name: "Past End No Serving Field", status: "ENABLED", advertisingChannelType: "SEARCH",
                  endDateTime: "2026-12-01 23:59:59", resourceName: "customers/1481569045/campaigns/3" },
      campaignBudget: { amountMicros: "20000000" } },
    { campaign: { id: "4", name: "Future End", status: "ENABLED", advertisingChannelType: "SEARCH",
                  servingStatus: "SERVING", endDateTime: "2026-12-31 23:59:59",
                  resourceName: "customers/1481569045/campaigns/4" },
      campaignBudget: { amountMicros: "30000000" } },
];

const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    }
    if (target.includes("googleads.googleapis.com")) {
        const query = JSON.parse(options.body || "{}").query || "";
        if (/segments\.date/.test(query)) return new Response(JSON.stringify({ results: [] }), { status: 200 });
        return new Response(JSON.stringify({ results: CAMPAIGNS }), { status: 200 });
    }
    if (target.includes("graph.facebook.com")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    throw new Error(`Unexpected mocked URL: ${target}`);
};
const { handleToolCall } = require("../server.js");
test.after(() => { global.fetch = realFetch; });

test("get_budget_overview active_only drops ended campaigns", async () => {
    const out = await handleToolCall("get_budget_overview", { account_name: "Woca", platform: "google", active_only: true });
    const names = out.google[0].campaigns.map(c => c.name);
    assert.deepEqual(names.sort(), ["Future End", "Live Search"]);
});

test("get_budget_overview without active_only labels ended campaigns", async () => {
    const out = await handleToolCall("get_budget_overview", { account_name: "Woca", platform: "google" });
    const old = out.google[0].campaigns.find(c => c.name === "Old Test");
    assert.equal(old.status, "ENDED");
    assert.equal(old.end_date, "2025-05-16");
    const past = out.google[0].campaigns.find(c => c.name === "Past End No Serving Field");
    assert.equal(past.status, "ENDED");
    assert.equal(out.google[0].campaigns.find(c => c.name === "Live Search").status, "ENABLED");
});

test("list_campaigns keeps raw status but flags ended", async () => {
    const out = await handleToolCall("list_campaigns", { account_name: "Woca" });
    const old = out.google.campaigns.find(c => c.name === "Old Test");
    assert.equal(old.status, "ENABLED");
    assert.equal(old.ended, true);
    assert.equal(old.serving_status, "ENDED");
    assert.equal(out.google.campaigns.find(c => c.name === "Future End").ended, undefined);
});
