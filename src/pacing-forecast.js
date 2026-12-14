"use strict";

const { buildDailyBudgetRec } = require("./pacing-plan");
const round = n => Math.round(n * 100) / 100;
const sum = values => values.reduce((a, b) => a + b, 0);
const defaults = {
    overspend_threshold: 0, forecast_watch_pct: 95, forecast_under_pct: 90,
    overdelivery_pct: 5, minimum_daily_change: 2,
};

function policy(config = {}) {
    const p = { ...defaults };
    for (const key of Object.keys(p)) {
        if (config[key] === undefined) continue;
        if (!Number.isFinite(config[key]) || config[key] < 0 || (!["overspend_threshold", "minimum_daily_change"].includes(key) && config[key] > 100))
            throw new Error("Invalid forecast setting: " + key);
        p[key] = config[key];
    }
    if (p.forecast_under_pct >= p.forecast_watch_pct) throw new Error("Underpace threshold must be below watch threshold.");
    return p;
}

function clock(now, timezone) {
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hourCycle: "h23",
        hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const local = fmt.format(now);
    const [h, m, s] = local.split(":").map(Number);
    return { local, timezone, fraction: 1 - (h * 3600 + m * 60 + s) / 86400 };
}

// Newest complete day first. A successful sparse report counts absent dates
// as zero spend. Partial windows never masquerade as 3- or 7-day averages.
function forecast({ cap, spend, todaySpend, days, recent, funding, historical, config, time,
    reserve = 0, history, lifetime = false }) {
    const p = policy(config);
    const full = days - 1;
    const used = round(spend + todaySpend);
    const remaining = round(cap - used - reserve);
    const avg = n => recent.length >= n ? sum(recent.slice(0, n)) / n : null;
    const three = avg(3), seven = avg(7);
    function projection(rate) {
        if (rate == null || !Number.isFinite(rate)) return null;
        const snapshot = used + full * rate + reserve;
        const rest = rate * time.fraction;
        const end = round(snapshot + rest);
        return { daily: round(rate), excluding_rest_of_today: round(snapshot),
            estimated_rest_today: round(rest), projected_end: end, vs_cap: round(end - cap) };
    }
    const projections = {
        historical: historical == null ? null : { projected_end: historical, vs_cap: round(historical - cap) },
        configured: funding > 0 && !lifetime ? projection(funding) : null,
        trailing_3d: projection(three), trailing_7d: projection(seven),
    };
    const forward = [projections.configured, projections.trailing_3d, projections.trailing_7d].filter(Boolean);
    const high = forward.filter(f => f.vs_cap > p.overspend_threshold);
    const max = forward.length ? Math.max(...forward.map(f => f.projected_end)) : null;
    const exhausted = remaining <= 0;
    const under = three != null && seven != null && [projections.trailing_3d, projections.trailing_7d]
        .every(f => f.projected_end < cap * p.forecast_under_pct / 100);
    let risk = "HEALTHY";
    if (exhausted || high.length >= 2) risk = "CRITICAL";
    else if (high.length) risk = "WARNING";
    else if (max == null) risk = "INSUFFICIENT_DATA";
    else if (under) risk = "UNDERDELIVERY";
    else if (max >= cap * p.forecast_watch_pct / 100) risk = "WATCH";
    if (lifetime && !exhausted) risk = "REVIEW_LIFETIME";

    const delivery = { basis: "unavailable", sustained: false, adjustment_factor: 1 };
    if (funding > 0 && seven != null && !lifetime) {
        const verified = history?.amounts?.length === 7 && history.amounts.every(v => v > 0);
        const budgets = verified ? history.amounts : Array(7).fill(funding);
        const ratio = n => sum(recent.slice(0, n)) / sum(budgets.slice(0, n));
        const r7 = ratio(7), r3 = ratio(3);
        const threshold = 1 + p.overdelivery_pct / 100;
        const count = budgets.filter((v, i) => recent[i] > threshold * v).length;
        delivery.basis = verified ? "reconstructed_daily_budgets" : "current_settings_only";
        delivery.ratio_7d = round(r7 * 100) / 100;
        delivery.ratio_3d = round(r3 * 100) / 100;
        delivery.days_above_threshold = count;
        delivery.sustained = verified && !history.recentEdit && count >= 5 && r7 > threshold && r3 > threshold;
        if (delivery.sustained) delivery.adjustment_factor = Math.min(r3, r7);
        else if (!verified || history.recentEdit) delivery.note = history?.note || "Recent edit or incomplete history. No extra discount.";
    }
    return {
        as_of_local: time.local, timezone: time.timezone, today_spend: round(todaySpend), spend_to_date: used,
        remaining_after_today_so_far: round(cap - used), full_days_after_today: full, complete_days_sampled: recent.length,
        future_reserved: reserve, projections, delivery, risk, threshold: p.overspend_threshold,
        minimum_daily_change: p.minimum_daily_change, above_threshold: high.length, maximum_forward_overage: max == null ? null : round(max - cap),
        ...(lifetime && { note: "Run rates are illustrative. Review lifetime commitments and end dates separately." }),
    };
}

// Reuse the normal cushion once. Spread the unspent amount over the remaining
// fraction of today plus future days, reserving at least a normal day's plan
// when today's spend is unusually low. Never infer a raise from partial data.
function reviseDaily(row, f, tolerance, time) {
    const d = row.daily_budget;
    if (!d || "lifetime_daily_equivalent" in d || !(d.editable_daily_budget > 0)) return;
    const hold = (action, text) => Object.assign(d, { action, recommended_daily_budget: null, recommendation: action + " — " + text });
    if (f.remaining_after_today_so_far <= 0) return hold("BUDGET_EXHAUSTED", "Cap reached including today's spend. Review delivery now.");
    const remaining = round(f.remaining_after_today_so_far - f.future_reserved);
    if (remaining <= 0) return hold("REVIEW_PHASE", "Reserve funding for later phases.");
    if (!f.full_days_after_today) return hold("REVIEW_FINAL_DAY", "Review remaining headroom and live delivery today.");
    if (f.threshold > 0 && f.above_threshold === 0 && f.projections.configured)
        return hold("HOLD", "No forward projection exceeds the intervention threshold.");
    const adjusted = buildDailyBudgetRec(d.editable_daily_budget, remaining, f.full_days_after_today + time.fraction, tolerance);
    if (!adjusted?.recommended_daily_budget) return hold("REVIEW_FUNDING", "No buffered headroom.");
    const baseline = Math.min(d.recommended_daily_budget ?? Infinity, adjusted.recommended_daily_budget);
    const target = Math.floor((baseline * 100 + 1e-8) / f.delivery.adjustment_factor) / 100;
    if (!(target > 0)) return hold("REVIEW_FUNDING", "Insufficient headroom for a daily budget.");
    const { trailing_3d: short, trailing_7d: week } = f.projections;
    if (target < d.editable_daily_budget && week?.vs_cap < 0 && short?.vs_cap < 0 && !f.above_threshold)
        return hold("HOLD", "Both recent delivery rates project below the cap. Avoid a further reduction.");
    if (round(Math.abs(target - d.editable_daily_budget)) < f.minimum_daily_change)
        return hold(f.above_threshold ? "REVIEW_DELIVERY" : "HOLD",
            "Proposed daily change is below the " + f.minimum_daily_change.toFixed(2) + " review minimum." +
            (f.above_threshold ? " Check projected overage separately." : ""));
    if (target > d.editable_daily_budget && (f.above_threshold || f.risk === "UNDERDELIVERY" || f.delivery.sustained))
        return hold("REVIEW_DELIVERY", "Check actual delivery and constraints before raising funding.");
    if (target === d.editable_daily_budget && f.above_threshold)
        return hold("REVIEW_DELIVERY", "Current settings meet the target but actual delivery may exceed the cap.");
    const pct = (target / d.editable_daily_budget - 1) * 100;
    const action = Math.abs(pct) <= tolerance && !f.above_threshold && !f.delivery.sustained && d.action !== "LOWER"
        ? "ON_TRACK" : pct < 0 ? "LOWER" : pct > 0 ? "RAISE" : "ON_TRACK";
    Object.assign(d, {
        buffered_before_delivery_adjustment: baseline, recommended_daily_budget: target, action,
        recommendation: action + " — Editable daily total $" + d.editable_daily_budget.toFixed(2) +
            " → $" + target.toFixed(2) + " (8% cushion" + (f.delivery.sustained ? ", adjusted for sustained overdelivery" : "") + ").",
    });
}

module.exports = { forecast, clock, policy, reviseDaily, defaults };
