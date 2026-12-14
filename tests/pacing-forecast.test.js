const test = require("node:test");
const assert = require("node:assert/strict");
const { clock, forecast, policy, reviseDaily } = require("../src/pacing-forecast");
const { buildDailyBudgetRec } = require("../src/pacing-plan");
const { attach, budgetHistory, eligible, findings } = require("../src/forecast-inputs");
const { shapeRow } = require("../src/digest/pacing");
const { fallbackDigest, buildSubject } = require("../src/digest/digest");
const dates = Array.from({length: 8}, (_, i) => "2026-12-" + String(13-i).padStart(2,"0"));
const time = clock(new Date("2026-12-13T13:00:00Z"), "America/New_York");
const example = {
    spend: 8628.94, todaySpend: 263.66, days: 19, cap: 15010.80, funding: 347.75,
    historical: 14934.71, recent: [347.94,347.94,347.94,394,394,394,394.25],
    config: {overspend_threshold: 100}, time,
};

test("flight with historical headroom exposes forward overages and partial day separately", () => {
    const f = forecast(example);
    assert.equal(f.spend_to_date, 8892.60);
    assert.equal(f.remaining_after_today_so_far, 6118.20);
    assert.equal(f.projections.historical.vs_cap, -76.09);
    assert.equal(f.projections.configured.excluding_rest_of_today, 15152.10);
    assert.equal(f.projections.trailing_7d.excluding_rest_of_today, 15629.92);
    assert.equal(f.projections.trailing_3d.excluding_rest_of_today, 15155.52);
    assert.equal(f.projections.configured.projected_end, 15383.93);
    assert.equal(f.risk, "CRITICAL");
    assert.equal(f.above_threshold, 3);
});

test("clock fraction changes remaining estimate without contaminating complete-day averages", () => {
    const pm = clock(new Date("2026-12-14T01:00:00Z"), "America/New_York");
    const a = forecast(example), b = forecast({...example,time:pm});
    assert.equal(a.projections.trailing_7d.daily, b.projections.trailing_7d.daily);
    assert.equal(a.projections.configured.excluding_rest_of_today, b.projections.configured.excluding_rest_of_today);
    assert.ok(a.projections.configured.projected_end > b.projections.configured.projected_end);
    assert.equal(pm.local, "20:00:00");
});

test("a single high signal warns, threshold holds and a cap already reached takes priority", () => {
    const input = {...example, time:{...time,fraction:0}, recent:Array(7).fill(310)};
    assert.equal(forecast(input).risk, "WARNING");
    const row = { daily_budget: buildDailyBudgetRec(347.75,6381.86,19) };
    const below = forecast({...input, funding:345});
    assert.equal(below.risk, "WATCH");
    reviseDaily(row, below, 5, input.time);
    assert.equal(row.daily_budget.action,"HOLD");
    const atCap = forecast({...input, todaySpend:6381.86});
    reviseDaily(row,atCap,5,time);
    assert.equal(row.daily_budget.action,"BUDGET_EXHAUSTED");
    assert.equal(atCap.risk,"CRITICAL");
    assert.throws(() => policy({overspend_threshold:-1}));
    assert.throws(() => policy({forecast_watch_pct:80}));
});

test("sustained delivery applies the cushion once, never after a recent edit or missing history", () => {
    const input = { ...example, cap:4000, spend:1633.68, todaySpend:125.75, funding:116,
        recent:[148,150,147.77,134,133,132,134.81], config:{} };
    for (const history of [null, { amounts:Array(7).fill(116), recentEdit:true }, { amounts:Array(7).fill(116) }]) {
        const f = forecast({...input,history});
        const row = {daily_budget:buildDailyBudgetRec(116,2366.32,19)};
        reviseDaily(row,f,5,time);
        assert.equal(f.delivery.sustained, !!history && !history.recentEdit);
        if (f.delivery.sustained) {
            assert.equal(f.delivery.ratio_7d,1.2064);
            assert.equal(row.daily_budget.action,"LOWER");
            assert.equal(row.daily_budget.recommended_daily_budget,Math.floor(row.daily_budget.buffered_before_delivery_adjustment*100*812/979.58)/100);
        } else assert.equal(f.delivery.adjustment_factor,1);
    }
});

test("history deduplicates shared budgets, reverses verified edits and refuses broken chains", () => {
    const c = { campaign:{name:"Shared"},campaignBudget:{resourceName:"b",amountMicros:"100000000"} };
    const event = {changeEvent:{changeResourceName:"b",changeDateTime:dates[4],changeResourceType:"CAMPAIGN_BUDGET",
        oldResource:{campaignBudget:{amountMicros:"80000000"}},newResource:{campaignBudget:{amountMicros:"100000000"}}}};
    const get = () => budgetHistory([c,c],[event],dates,()=>true,100);
    assert.deepEqual(get().amounts,[100,100,100,100,80,80,80]);
    event.changeEvent.changeDateTime=dates[1];
    assert.equal(get().recentEdit,true);
    event.changeEvent.oldResource={};
    assert.equal(get(),null);
});

test("phase reserves, sparse dates, final day, no cap and lifetime-only rows", () => {
    const input = {...example, days:1, reserve:6000, recent:[40,0]};
    const f = forecast(input);
    assert.equal(f.projections.trailing_3d,null);
    assert.equal(f.projections.configured.excluding_rest_of_today,14892.6);
    const row = {daily_budget:buildDailyBudgetRec(20,100,1)};
    reviseDaily(row,f,5,time);
    assert.equal(row.daily_budget.action,"REVIEW_FINAL_DAY");
    assert.equal(eligible({budget:0},{},dates[0]),false);
    assert.equal(eligible({budget:100},{flight_end:dates[1]},dates[0]),false);
    assert.equal(forecast({...example,lifetime:true}).risk,"REVIEW_LIFETIME");
    assert.equal(forecast({...example, funding:200, recent:Array(7).fill(100)}).risk,"UNDERDELIVERY");
});

test("line-level risk survives normal total pace in health and digest", () => {
    const row = {budget:3100,mtd_spend:1200,pct_expected:100,daily_budget:buildDailyBudgetRec(100,1900,19),
        campaign_budgets:[{label:"Test",campaigns:["Core"],monthly_budget:310,mtd_spend:120,pct_expected:100,
            daily_budget:buildDailyBudgetRec(10,190,19)}]};
    const entries = dates.flatMap(date=>[{campaign:{name:"Core"},date,cost:20},{campaign:{name:"Core Japan"},date,cost:75}]);
    attach(row,{},dates,31,{}, {entries},new Date("2026-12-13T17:00:00Z"));
    assert.equal(row.daily_budget.action,"REVIEW_LINES");
    assert.equal(row.campaign_budgets[0].forecast.today_spend,20);
    assert.equal(row.campaign_budgets[0].forecast.risk,"CRITICAL");
    assert.ok(findings(row).some(f=>f.data.label==="Test" && f.severity==="critical"));
    const p = shapeRow(row,"Google",{warnPercent:5,alertPercent:15});
    const data = {date:dates[0],unlisted:[],accounts:[{label:"A",platforms:[p]}]};
    assert.match(buildSubject(data),/needs attention/);
    assert.match(fallbackDigest(data),/CRITICAL.*trailing_7d/);
});

test("NC excludes Performance Max and keeps its own remaining funds", () => {
    const line = budget => ({budget,spend:100,daily_budget:buildDailyBudgetRec(20,budget-100,19)});
    const row = {budget:1000,mtd_spend:200,daily_budget:buildDailyBudgetRec(40,800,19),
        breakdown:{nc:line(300),other:line(700)}};
    const entries = ["SEARCH","PERFORMANCE_MAX"].map((type,i)=>({
        campaign:{name:"GEO NC",advertisingChannelType:type},date:dates[0],cost:10+i,
    }));
    attach(row,{},dates,31,{}, {entries},new Date("2026-12-13T17:00:00Z"));
    assert.equal(row.breakdown.nc.forecast.today_spend,10);
    assert.equal(row.breakdown.other.forecast.today_spend,11);
    assert.equal(row.daily_budget.recommended_daily_budget,null);
    assert.equal(row.breakdown.nc.forecast.remaining_after_today_so_far,190);
});

test("new phase cannot inherit old phase spend velocity or consume later funds", () => {
    const row = {budget:1000,mtd_spend:400, daily_budget:buildDailyBudgetRec(20,100,3),
        pacing_plan:{phase_end:"2026-12-15",phase_days_remaining:3,future_reserved:500}};
    const entries = dates.map(date=>({date,campaign:{name:"Demo"},cost:20}));
    attach(row,{pacing_steps:[{from:dates[1],through:"2026-12-15"}]},dates,31,{}, {entries},new Date("2026-12-13T17:00:00Z"));
    assert.equal(row.forecast.complete_days_sampled,1);
    assert.equal(row.forecast.projections.trailing_3d,null);
    assert.equal(row.forecast.projections.configured.projected_end,970);
    assert.equal(row.forecast.full_days_after_today,2);
    assert.equal(row.daily_budget.recommended_daily_budget,29.44);
});

test("sporadic spikes do not warrant a second cut", () => {
    const f = forecast({...example, recent:[900,200,200,200,200,200,900],
        history:{amounts:Array(7).fill(300)}});
    assert.equal(f.delivery.days_above_threshold,2);
    assert.equal(f.delivery.sustained,false);
    assert.equal(f.delivery.adjustment_factor,1);
});

test("hold underdelivering budgets and skip small adjustments without hiding risk", () => {
    for (const [cap,spend,todaySpend,funding,rate] of [[3000,1076.25,100.75,98.25,90.2],[765,272.62,18.70,25,22.5],[375,148.83,11.62,12.34,12.87]]) {
        const input={...example,cap,spend,todaySpend,funding,config:{},recent:Array(7).fill(rate)};
        const row={daily_budget:buildDailyBudgetRec(funding,cap-spend,19)};
        const pm=clock(new Date("2026-12-14T01:00:00Z"),"America/New_York");
        const f=forecast({...input,time:pm});
        reviseDaily(row,f,5,pm);
        assert.equal(row.daily_budget.recommended_daily_budget,null);
        assert.equal(row.daily_budget.action,cap===375?"REVIEW_DELIVERY":"HOLD");
        if (cap===375) assert.equal(f.risk,"CRITICAL");
    }
    assert.throws(()=>policy({minimum_daily_change:-1}));
});

test("a protected campaign line retains alerts and never suggests an edit during the test", () => {
    const row={budget:500,mtd_spend:200,campaign_budgets:[{label:"Original",campaigns:["Catering"],
        protected_until:dates[0],monthly_budget:500,mtd_spend:200,daily_budget:buildDailyBudgetRec(30,300,19)}]};
    attach(row,{},dates,31,{}, {entries:dates.map(date=>({date,campaign:{name:"Catering"},cost:30}))},
        new Date("2026-12-13T17:00:00Z"));
    assert.equal(row.campaign_budgets[0].daily_budget.action,"PROTECTED");
    assert.equal(row.campaign_budgets[0].daily_budget.recommended_daily_budget,null);
    assert.ok(findings(row).some(f=>f.data.label==="Original" && f.severity==="critical"));
});

test("a dated trim blocks a repeated discount before change history catches up", () => {
    const row={budget:3100,mtd_spend:1200,daily_budget:buildDailyBudgetRec(90,1900,19)};
    const campaign={name:"Example"};
    const entries=dates.map(date=>({date,campaign,cost:120}));
    const resources=[{campaign,campaignBudget:{resourceName:"b",amountMicros:90000000}}];
    attach(row,{notes:[{added:dates[0],text:"Daily budgets trimmed today"}]},dates,31,{}, {entries,resources,events:[]},
        new Date("2026-12-13T17:00:00Z"));
    assert.equal(row.forecast.risk,"WATCH");
    assert.equal(row.forecast.delivery.adjustment_factor,1);
    assert.equal(row.daily_budget.action,"REVIEW_RECENT_EDIT");
    assert.equal(row.daily_budget.recommended_daily_budget,null);
    assert.ok(row.forecast.projections.trailing_3d.vs_cap>0);
});

test("failed budget reads and flight-only totals cannot produce false critical run-rate alerts", () => {
    for (const failed of [false,true]) {
        const row={budget:3100,flight:"December",flight_spend:1200,...(failed?
            {daily_budget_error:{error:"limit"}}:{daily_budget:buildDailyBudgetRec(0,1900,19)})};
        const entries=dates.map(date=>({date,campaign:{name:"Example"},cost:140}));
        attach(row,{},dates,31,{}, {entries},new Date("2026-12-13T17:00:00Z"));
        assert.equal(row.forecast.risk,failed?"INSUFFICIENT_DATA":"REVIEW_FLIGHT");
    }
});
