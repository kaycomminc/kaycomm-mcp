"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "forecast-fixture-"));
test.after(() => fs.rmSync(dir, {recursive:true,force:true}));
process.env.MCP_TEST = "1";
process.env.REPORT_TIMEZONE = "America/New_York";
process.env.ACCOUNTS_FILE = path.join(dir,"accounts.json");
test.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,11,13,17)});
test.after(()=>test.mock.timers.reset());
const info = {name:"Sample",mcc:"100",budget:3000,campaign_prefix:"Agency ",flight_start:"2026-12-01",flight_end:"2026-12-31",
    health:{overspend_threshold:100}};
fs.writeFileSync(process.env.ACCOUNTS_FILE,JSON.stringify({google:{123:info},meta:{act_456:info}}));
const realFetch = global.fetch;
let failSpend = false, failHistory = false;
const names = ["Agency One","Outside"];
global.fetch = async (url,opts={}) => {
    const u = new URL(url);
    if (u.hostname==="oauth2.googleapis.com") return Response.json({access_token:"fixture"});
    if (u.hostname==="graph.facebook.com") {
        assert.equal(opts.method || "GET","GET");
        const fields = u.searchParams.get("fields");
        if (u.pathname.endsWith("/campaigns"))
            return Response.json({data:[{id:"123",name:names[0],effective_status:"ACTIVE",lifetime_budget:"300000",stop_time:"2026-12-31T23:59:59-0500"}]});
        if (u.pathname.endsWith("/adsets")) return Response.json({data:[]});
        if (fields.includes("date_start"))
            return Response.json({data:names.map(campaign_name=>({date_start:"2026-12-13",campaign_name,spend:"42"}))});
        return Response.json({data:[{campaign_name:names[0],spend:"1100"}]});
    }
    assert.match(u.pathname,/googleAds:search$/);
    const q = JSON.parse(opts.body).query;
    const results = [];
    if (q.includes("FROM change_event")) {
        if (failHistory) return Response.json({error:{message:"Unavailable history"}},{status:400});
    } else if (q.includes("campaign_budget.resource_name")) {
        for (const name of names) results.push({campaign:{name},campaignBudget:{resourceName:name,amountMicros:100000000}});
    } else if (q.includes("segments.date, campaign.name, campaign.advertising_channel_type, metrics.cost_micros")) {
        if (failSpend) return Response.json({error:{message:"Intraday unavailable"}},{status:400});
        for (let d=6;d<=13;d++) for (const name of names) results.push({
            segments:{date:"2026-12-"+String(d).padStart(2,"0")},campaign:{name},
            metrics:{costMicros:d===13?50000000:120000000},
        });
    } else if (q.includes("SELECT campaign.name, metrics.cost_micros FROM campaign")) {
        for (const name of names) results.push({campaign:{name},metrics:{costMicros:1100000000}});
    }
    return Response.json({results});
};
const {handleToolCall: call} = require("../server");
global.fetch=realFetch;

test("full pacing, single-platform tools, detail and health share scoped forecasts",async()=>{
    const all = await call("get_full_pacing");
    const google = all.google[0], meta = all.meta[0];
    assert.equal(google.forecast.spend_to_date,1150);
    assert.equal(google.forecast.projections.trailing_7d.daily,120);
    assert.equal(google.forecast.delivery.sustained,true);
    assert.equal(google.forecast.threshold,100);
    assert.equal(google.forecast.risk,"CRITICAL");
    assert.equal(meta.forecast.today_spend,42);
    assert.equal(meta.daily_budget.action,"REVIEW_LIFETIME");
    assert.equal(meta.daily_budget.recommended_daily_budget,null);
    assert.deepEqual((await call("get_google_pacing")).accounts[0].forecast,google.forecast);
    assert.deepEqual((await call("get_meta_pacing")).accounts[0].forecast,meta.forecast);
    const detail=await call("get_account_detail",{account_name:"Sample"});
    assert.deepEqual(detail.results.find(r=>r.platform==="Google").forecast,google.forecast);
    const health=await call("run_health_check",{platform:"google"});
    const finding=health.findings.find(row=>row.check==="forecast_risk");
    assert.deepEqual(finding?.data.forecast,google.forecast);
});

test("missing change history retains spend projections without discounting twice",async()=>{
    failHistory=true;
    const row=(await call("get_google_pacing")).accounts[0];
    failHistory=false;
    assert.equal(row.forecast.delivery.basis,"current_settings_only");
    assert.equal(row.forecast.delivery.adjustment_factor,1);
    assert.equal(row.forecast.projections.trailing_7d.daily,120);
});

test("failed daily spend cannot silently become zero or actionable advice",async()=>{
    failSpend=true;
    const all=await call("get_full_pacing");
    failSpend=false;
    assert.equal(all._meta.status,"partial_success");
    assert.equal(all.google[0].flight_spend,1100);
    assert.equal(all.google[0].forecast,undefined);
    assert.equal(all.google[0].daily_budget.action,"REVIEW_DATA");
    assert.equal(all.google[0].daily_budget.recommended_daily_budget,null);
    assert.equal(all.meta[0].forecast.today_spend,42);
});
