process.env.MCP_TEST = "1";
const test = require("node:test");
const assert = require("node:assert/strict");

// server.js binds fetch at load time: install a hermetic dispatcher first.
// No test may reach a real provider; unhandled requests fail loudly.
const realFetch = global.fetch;
let handler = null;
global.fetch = async (url, options = {}) => {
    if (!handler) throw new Error(`unexpected network call: ${url}`);
    return handler(url, options);
};
const { addCampaignExtensions, normalizeCallAsset } = require("../server.js");
test.after(() => { global.fetch = realFetch; });

const CAMP = "customers/1234567890/campaigns/111";

function mockFetch(response, status = 200) {
    const calls = [];
    handler = async (url, options = {}) => {
        calls.push({ url, body: JSON.parse(options.body || "{}") });
        return new Response(JSON.stringify(response), { status });
    };
    return { calls, restore: () => { handler = null; } };
}

test("normalizeCallAsset: accepts formatted numbers, defaults country to US", () => {
    assert.deepEqual(normalizeCallAsset({ phone_number: "780-975-4022", country_code: "ca" }).asset,
        { phone_number: "780-975-4022", country_code: "CA" });
    assert.equal(normalizeCallAsset({ phone_number: "(954) 554-4241" }).asset.country_code, "US");
    assert.ok(normalizeCallAsset({ phone_number: "+1 780.975.4022" }).asset);
});

test("normalizeCallAsset: rejects bad numbers and region codes", () => {
    assert.ok(normalizeCallAsset({}).error);
    assert.ok(normalizeCallAsset({ phone_number: "123" }).error);
    assert.ok(normalizeCallAsset({ phone_number: "780-975-4022 ext 5" }).error);
    assert.ok(normalizeCallAsset({ phone_number: "780-975-4022", country_code: "CAN" }).error);
});

test("addCampaignExtensions CALL: creates call asset and CALL campaign link", async () => {
    const m = mockFetch({ mutateOperationResponses: [
        { assetResult: { resourceName: "customers/1234567890/assets/9" } },
        { campaignAssetResult: { resourceName: "customers/1234567890/campaignAssets/111~9~CALL" } },
    ] });
    try {
        const res = await addCampaignExtensions("tok", "1234567890", "1234567890", CAMP, "CALL",
            [{ phone_number: "780-975-4022", country_code: "CA" }]);
        assert.equal(m.calls.length, 1);
        const ops = m.calls[0].body.mutateOperations;
        assert.deepEqual(ops[0].assetOperation.create.callAsset, {
            phoneNumber: "780-975-4022", countryCode: "CA",
            callConversionReportingState: "USE_ACCOUNT_LEVEL_CALL_CONVERSION_ACTION",
        });
        assert.deepEqual(ops[1].campaignAssetOperation.create,
            { campaign: CAMP, asset: "customers/1234567890/assets/-1", fieldType: "CALL" });
        assert.equal(res.assets_created, 1);
        assert.equal(res.links_created, 1);
    } finally { m.restore(); }
});

test("addCampaignExtensions CALL: invalid number throws before any API call", async () => {
    const m = mockFetch({});
    try {
        await assert.rejects(addCampaignExtensions("tok", "1", "1", CAMP, "CALL", [{ phone_number: "abc" }]), /Invalid phone_number/);
        assert.equal(m.calls.length, 0);
    } finally { m.restore(); }
});
