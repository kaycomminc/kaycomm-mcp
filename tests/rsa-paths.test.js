process.env.MCP_TEST = "1";
const test = require("node:test");
const assert = require("node:assert/strict");

// Capture mutate bodies sent to the Google Ads API (server.js binds fetch at load, so mock first)
const realFetch = global.fetch;
const bodies = [];
global.fetch = async (url, options = {}) => {
    bodies.push({ url, body: JSON.parse(options.body || "{}") });
    return new Response(JSON.stringify({ results: [{ resourceName: "customers/1/adGroupAds/2~3" }] }), { status: 200 });
};
const { validateRsaPaths, rsaPathFields, addRSAToAdGroup, updateRSA } = require("../server.js");
global.fetch = realFetch;
test.beforeEach(() => { bodies.length = 0; });

const H = [{ text: "One" }, { text: "Two" }, { text: "Three" }];
const D = [{ text: "Desc one" }, { text: "Desc two" }];

test("validateRsaPaths: limits, path2 needs path1, no spaces", () => {
    assert.equal(validateRsaPaths("Private-Rides", "Vail-Valley"), null);
    assert.equal(validateRsaPaths(undefined, undefined), null);
    assert.equal(validateRsaPaths("", ""), null);
    assert.equal(validateRsaPaths("123456789012345", "x"), null);             // exactly 15
    assert.match(validateRsaPaths("1234567890123456"), /path1 .* 16 chars/);
    assert.match(validateRsaPaths("ok", "1234567890123456"), /path2 .* 16 chars/);
    assert.match(validateRsaPaths("", "Vail"), /requires path1/);
    assert.match(validateRsaPaths("Private Rides"), /spaces/);
});

test("rsaPathFields: trims and omits empties", () => {
    assert.deepEqual(rsaPathFields({ path1: " A ", path2: "" }), { path1: "A" });
    assert.deepEqual(rsaPathFields(), {});
});

test("addRSAToAdGroup: sends path1/path2 on the RSA", async () => {
    await addRSAToAdGroup("t", "1", "9", "customers/1/adGroups/2", H, D, "https://x.com/", { path1: "Private-Rides", path2: "Vail-Valley" });
    const rsa = bodies[0].body.operations[0].create.ad.responsiveSearchAd;
    assert.equal(rsa.path1, "Private-Rides");
    assert.equal(rsa.path2, "Vail-Valley");
});

test("addRSAToAdGroup: no paths when omitted (backward compatible)", async () => {
    await addRSAToAdGroup("t", "1", "9", "customers/1/adGroups/2", H, D, "https://x.com/");
    const rsa = bodies[0].body.operations[0].create.ad.responsiveSearchAd;
    assert.equal("path1" in rsa, false);
    assert.equal("path2" in rsa, false);
});

test("updateRSA: paths-only update masks just the paths", async () => {
    await updateRSA("t", "1", "9", "customers/1/ads/3", null, null, { path1: "Private-Rides", path2: "Vail-Valley" });
    const op = bodies[0].body.mutateOperations[0].adOperation;
    assert.equal(op.updateMask, "responsive_search_ad.path1,responsive_search_ad.path2");
    assert.deepEqual(op.update.responsiveSearchAd, { path1: "Private-Rides", path2: "Vail-Valley" });
});

test("updateRSA: empty string clears a path; copy-only update unchanged", async () => {
    await updateRSA("t", "1", "9", "customers/1/ads/3", null, null, { path2: "" });
    let op = bodies[0].body.mutateOperations[0].adOperation;
    assert.equal(op.updateMask, "responsive_search_ad.path2");
    assert.deepEqual(op.update.responsiveSearchAd, {});

    bodies.length = 0;
    await updateRSA("t", "1", "9", "customers/1/ads/3", H, D);
    op = bodies[0].body.mutateOperations[0].adOperation;
    assert.equal(op.updateMask, "responsive_search_ad.headlines,responsive_search_ad.descriptions");
});

test("updateRSA: refuses an empty update", async () => {
    await assert.rejects(() => updateRSA("t", "1", "9", "customers/1/ads/3", null, null, {}), /nothing to update/);
});
