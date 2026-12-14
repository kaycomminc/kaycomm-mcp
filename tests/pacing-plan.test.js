const test = require("node:test");
const assert = require("node:assert/strict");
const { buildDailyBudgetRec: rec, applySteps, stepPlan } = require("../src/pacing-plan");
const { shapeRow } = require("../src/digest/pacing");
const thresholds = { warnPercent: 5, alertPercent: 15 };

test("lifetime-only Meta conversion cannot become a daily change in the digest", () => {
    for (const converted of [false, true]) {
        const daily = rec(converted ? 18.37 : 0, 378.77, 19, 5, {
            hasLifetimeBudgets: true, lifetimeConverted: converted, lifetimeDaily: converted ? 18.37 : 0, editableDaily: 0,
        });
        assert.equal(daily.action, "REVIEW_LIFETIME");
        assert.equal(daily.needed_per_day, 19.94);
        assert.equal(daily.recommended_daily_budget, null);
        const digest = shapeRow({ budget: 700, daily_budget: daily }, "meta", thresholds);
        assert.equal(digest.recommendedDaily, null);
        assert.equal(digest.currentDaily, 0);
    }
});

test("discount once and round down before reserving mixed lifetime funding", () => {
    assert.equal(rec(50, 1000, 10).recommended_daily_budget, 92);
    assert.equal(rec(50, 100, 3).recommended_daily_budget, 30.66);
    const options = { hasLifetimeBudgets: true, lifetimeConverted: true, lifetimeDaily: 60, editableDaily: 10 };
    const mixed = rec(70, 1000, 10, 5, options);
    assert.equal(mixed.recommended_daily_budget, 32);
    assert.equal(mixed.action, "RAISE");
    assert.equal(rec(70, 500, 10, 5, options).recommended_daily_budget, null);
    assert.equal(rec(70, 0, 10, 5, options).action, "BUDGET_EXHAUSTED");
});

const steps = [
    { from: "2026-12-01", through: "2026-12-10", budget: 100 },
    { from: "2026-12-11", through: "2026-12-31", budget: 630 },
];
const stepped = (today, spend, plan = steps) => applySteps({
    mtd_spend: spend, budget: 730, remaining: 730 - spend, daily_budget: rec(15, 730 - spend, 20),
    status: "UNDERPACING", projected_month_end: 300,
}, { pacing_steps: plan }, today, 31, 5);

test("step boundary changes the target without borrowing the next phase", () => {
    for (const [date, spend, daily] of [["10", 90, 9.2], ["11", 100, 27.6], ["12", 130, 27.6]]) {
        const r = stepped("2026-12-" + date, spend);
        assert.equal(r.status, "ON PACE");
        assert.equal(r.projected_month_end, 730);
        assert.equal(r.daily_budget.recommended_daily_budget, daily);
    }
    const early = stepped("2026-12-10", 105);
    assert.equal(early.daily_budget.action, "REVIEW_PHASE");
    assert.equal(early.pacing_plan.future_reserved, 630);
    assert.equal(stepPlan(steps, "2026-12-01", "2026-12-31", "2026-12-01", 730, 0).expected_spend, 0);
});

test("invalid steps suppress linear recommendations and projections", () => {
    for (const patch of [{ from: "2026-12-10" }, { from: "2026-12-12" }, { budget: 500 }, { through: "2026-12-32" }]) {
        const r = stepped("2026-12-12", 130, [steps[0], { ...steps[1], ...patch }]);
        assert.equal(r.status, "REVIEW_SCHEDULE");
        assert.equal(r.daily_budget, undefined);
        assert.equal(r.projected_month_end, undefined);
        assert.ok(shapeRow(r, "google", thresholds).error);
    }
});

test("wide tolerance cannot mark a projected overshoot on track", () => {
    assert.equal(rec(102, 1000, 10, 15).action, "LOWER");
    assert.equal(rec(95, 1000, 10, 5).action, "ON_TRACK");
});
