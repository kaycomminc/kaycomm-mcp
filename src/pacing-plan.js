"use strict";

const cents = value => Math.round(value * 100);
const money = value => cents(value) / 100;
const MARGIN_PCT = 8;

// Keep the legacy combined figure for clients that use it for projections.
// Only the editable component may appear in an actionable recommendation.
function buildDailyBudgetRec(currentDaily, remaining, daysRemaining, tolerancePct = 5, options = {}) {
    if (!Number.isFinite(currentDaily) || !(daysRemaining > 0) || !Number.isFinite(remaining)) return null;
    const { hasLifetimeBudgets, lifetimeConverted, lifetimeDaily = 0, editableDaily } = options;
    const editable = money(editableDaily ?? Math.max(0, currentDaily - lifetimeDaily));
    const out = {
        current_daily_budget: money(currentDaily),
        editable_daily_budget: editable,
        days_remaining: daysRemaining,
        needed_per_day: money(remaining / daysRemaining),
        margin_pct: MARGIN_PCT,
        recommended_daily_budget: null,
    };
    function finish(action, message) {
        return { ...out, action, recommendation: action + " — " + message };
    }
    if (hasLifetimeBudgets) {
        out.lifetime_daily_equivalent = lifetimeConverted ? money(lifetimeDaily) : null;
        out.note = "Review lifetime funding and flight dates in Ads Manager. Only daily budgets are editable here.";
        if (!lifetimeConverted) out.confidence = "reduced";
    }
    if (remaining <= 0) return finish("BUDGET_EXHAUSTED", "No funding remains. Review active delivery.");
    if (hasLifetimeBudgets && editable === 0)
        return finish("REVIEW_LIFETIME", "Lifetime funding only. Review the schedule in Ads Manager.");
    if (hasLifetimeBudgets && !lifetimeConverted)
        return finish("REDUCED_CONFIDENCE", "Lifetime commitments are unknown. Review before adjusting daily funding.");

    // Work in cents and round down. Reserve lifetime funding once, after the cushion.
    const targetCents = Math.floor(cents(remaining) * (100 - MARGIN_PCT) / (100 * daysRemaining));
    const target = Math.max(0, targetCents - Math.ceil(lifetimeDaily * 100 - 1e-8)) / 100;
    if (!target) return finish("REVIEW_FUNDING", "No buffered headroom. Review active commitments.");
    if (!editable) return finish("NO_DAILY_BUDGETS", "Check delivery and dates before allocating funds.");
    out.recommended_daily_budget = target;
    const delta = (target - editable) / editable * 100;
    if (Math.abs(delta) <= tolerancePct && editable + lifetimeDaily <= remaining / daysRemaining * 0.95)
        return finish("ON_TRACK", "Editable daily funding is within tolerance of the buffered target.");
    return finish(delta > 0 ? "RAISE" : "LOWER",
        "Editable daily total $" + editable.toFixed(2) + " → $" + target.toFixed(2) +
        " (" + MARGIN_PCT + "% cushion). Verify current spend before changing budgets.");
}

function day(date) {
    const ms = Date.parse(date + "T00:00:00Z");
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date)
        throw new Error("Invalid pacing step date: " + date);
    return ms / 86400000;
}

// Each step is a dollar allocation for inclusive dates. Never infer a ramp
// from budget_schedule, which changes the account cap itself.
function stepPlan(steps, start, end, today, budget, spend) {
    const first = day(start), last = day(end), now = day(today);
    let expected = 0, total = 0, next = first, active;
    for (const step of steps) {
        const from = day(step.from), through = day(step.through);
        if (from !== next || through < from || !(step.budget > 0) || !Number.isFinite(step.budget))
            throw new Error("Pacing steps require contiguous dates and positive phase budgets.");
        next = through + 1;
        const amount = cents(step.budget);
        total += amount;
        const days = next - from;
        expected += amount * Math.min(days, Math.max(0, now - from)) / days;
        if (from <= now && now <= through) {
            active = { through: step.through, days: next - now, allocated: total };
        }
    }
    if (next !== last + 1 || total !== cents(budget) || !active)
        throw new Error("Pacing steps must cover this period and sum to its budget.");
    return {
        expected_spend: Math.round(expected) / 100,
        projected: expected > 0 ? money(spend * total / expected) : null,
        phase_end: active.through,
        phase_days_remaining: active.days,
        phase_remaining: (active.allocated - cents(spend)) / 100,
        future_reserved: (total - active.allocated) / 100,
    };
}

function applySteps(row, info, today, dim, tolerance) {
    if (!info.pacing_steps?.length || row.error || row.skipped || row.status === "FLIGHT_ENDED" ||
        (info.flight_start && today < info.flight_start)) return row;
    const flight = row.flight_spend != null;
    const month = today.slice(0, 8);
    const spend = flight ? row.flight_spend : row.mtd_spend;
    const key = flight ? "projected_flight_end" : "projected_month_end";
    const old = row.daily_budget;
    delete row.daily_budget;
    delete row[key];
    delete row.projected_vs_budget;
    delete row.pct_expected;
    delete row.needed_per_day;
    try {
        if (row.breakdown || info.campaign_budgets?.length)
            throw new Error("Separate allocation lines require their own plans. Review manually.");
        const plan = stepPlan(info.pacing_steps, flight ? info.flight_start : month + "01",
            flight ? info.flight_end : month + dim, today, row.budget, spend);
        row.pacing_plan = plan;
        if (plan.expected_spend > 0) {
            const pct = Math.round(1000 * spend / plan.expected_spend) / 10;
            row.pct_expected = pct;
            row.status = pct >= 100 + tolerance ? "OVERPACING" : pct <= 100 - tolerance ? "UNDERPACING" : "ON PACE";
            row[key] = plan.projected;
            row.projected_vs_budget = money(plan.projected - row.budget);
        }
        if (old) {
            const rec = buildDailyBudgetRec(old.current_daily_budget, plan.phase_remaining, plan.phase_days_remaining, tolerance, {
                editableDaily: old.editable_daily_budget,
                hasLifetimeBudgets: "lifetime_daily_equivalent" in old,
                lifetimeConverted: old.lifetime_daily_equivalent != null,
                lifetimeDaily: old.lifetime_daily_equivalent ?? 0,
            });
            if (plan.phase_remaining <= 0 && row.remaining > 0) {
                rec.action = "REVIEW_PHASE";
                rec.recommendation = "REVIEW_PHASE — Current allocation spent. Reserve future funding.";
            }
            row.daily_budget = rec;
        }
    } catch (error) {
        delete row.breakdown;
        delete row.campaign_budgets;
        row.status = "REVIEW_SCHEDULE";
        row.pacing_error = error.message;
    }
    return row;
}

module.exports = { buildDailyBudgetRec, stepPlan, applySteps };
