"use strict";

const { clock, forecast, reviseDaily } = require("./pacing-forecast");

const isNC = c => c.advertisingChannelType !== "PERFORMANCE_MAX" && c.name.toUpperCase().includes("NC");
const money = micros => Number(micros) / 1e6;

// Walk verified edits backwards. On a change date use the larger amount
// because the exact split of delivery before and after an edit is unknown.
function budgetHistory(resources, events, dates, select, current) {
    if (!resources || !events || events.length >= 10000) return null;
    const values = new Map();
    const outside = new Set();
    for (const { campaign: c, campaignBudget: b } of resources) {
        if (!c?.name || !b?.resourceName) return null;
        if (c.endDateTime?.slice(0, 10) < dates[7] || c.startDateTime?.slice(0, 10) > dates[0]) continue;
        if (!select(c)) { outside.add(b.resourceName); continue; }
        const amount = money(b.amountMicros);
        if (!(amount > 0) || c.startDateTime?.slice(0, 10) >= dates[7] || c.endDateTime?.slice(0, 10) < dates[0]) return null;
        values.set(b.resourceName, amount);
    }
    if ([...values.keys()].some(k => outside.has(k))) return null;
    const total = () => [...values.values()].reduce((a, b) => a + b, 0);
    if (!values.size || Math.abs(total() - current) > 0.005) return null;
    let recentEdit = false;
    const amounts = [];
    for (const date of dates) {
        let peak = total();
        for (const { changeEvent: event } of events) {
            if (!event?.changeDateTime || !event.changeResourceName) return null;
            if (event.changeDateTime.slice(0, 10) !== date) continue;
            if (event.changeResourceType === "CAMPAIGN") {
                const fields = event.changedFields?.paths ?? event.changedFields;
                if (event.resourceChangeOperation !== "UPDATE" || !fields || /status|budget|start.?date|end.?date|name/i.test(String(fields))) return null;
                continue;
            }
            const key = event.changeResourceName;
            if (!values.has(key)) continue;
            const before = money(event.oldResource?.campaignBudget?.amountMicros);
            const after = money(event.newResource?.campaignBudget?.amountMicros);
            if (!(before > 0) || after !== values.get(key)) return null;
            values.set(key, before);
            peak = Math.max(peak, total());
            if (date >= dates[3]) recentEdit = true;
        }
        if (date !== dates[0]) amounts.push(peak);
    }
    return { amounts, recentEdit };
}

function groups(row) {
    const result = [{ target: row, label: "Total", select: () => true }];
    if (row.breakdown) {
        result.push({ target: row.breakdown.nc, label: "NC", select: isNC },
            { target: row.breakdown.other, label: "Other", select: c => !isNC(c) });
    }
    for (const line of row.campaign_budgets || []) {
        const names = new Set(line.campaigns.map(n => n.toLowerCase()));
        result.push({ target: line, label: line.label, select: c => names.has(c.name.toLowerCase()) });
    }
    return result;
}

function eligible(row, info, today) {
    return row.budget > 0 && !row.error && !row.skipped && !row.pacing_error &&
        (!info.flight_start || today >= info.flight_start) && (!info.flight_end || today <= info.flight_end);
}

function attach(row, info, dates, dim, config, data, now = new Date()) {
    const time = clock(now, process.env.REPORT_TIMEZONE || "America/New_York");
    const today = dates[0];
    const periodStart = info.flight_start || today.slice(0, 8) + "01";
    const plan = row.pacing_plan;
    const phaseStart = info.pacing_steps?.find(s => s.through === plan?.phase_end)?.from;
    const complete = Math.min(7, dates.filter(d => d < today && d >= (phaseStart || periodStart)).length);
    const days = plan?.phase_days_remaining ?? (info.flight_end
        ? 1 + Math.round((Date.parse(info.flight_end) - Date.parse(today)) / 86400000)
        : dim - Number(today.slice(-2)) + 1);
    for (const { target, select } of groups(row)) {
        const cap = target.prorated_budget ?? target.monthly_budget ?? target.budget;
        if (!(cap > 0) || target.start > today) {
            if (target.start > today) delete target.daily_budget;
            continue;
        }
        const series = Array(8).fill(0);
        for (const entry of data.entries) {
            if (!select(entry.campaign)) continue;
            const i = dates.indexOf(entry.date);
            if (i < 0 || !Number.isFinite(entry.cost)) throw new Error("Invalid daily spend response.");
            series[i] += entry.cost;
        }
        const n = target.start ? dates.slice(1, complete + 1).filter(d => d >= target.start).length : complete;
        const funding = target.daily_budget?.editable_daily_budget;
        const history = funding > 0 && n === 7 ? budgetHistory(data.resources, data.events, dates, select, funding) : null;
        target.forecast = forecast({
            cap, spend: target.flight_spend ?? target.mtd_spend ?? target.spend, todaySpend: series[0], days,
            recent: series.slice(1, n + 1), funding, config, time, history, reserve: plan?.future_reserved,
            historical: target.projected_month_end ?? target.projected_flight_end,
            lifetime: target.daily_budget?.lifetime_daily_equivalent !== undefined,
        });
        if (target.protected_until >= today && target.daily_budget) {
            Object.assign(target.daily_budget, { action: "PROTECTED", recommended_daily_budget: null,
                recommendation: "PROTECTED — Keep this allocation unchanged through " + target.protected_until + ". Review cap risk separately." });
        } else if (target.missing_campaigns?.length && target.daily_budget) {
            Object.assign(target.daily_budget, { action: "REVIEW_DATA", recommended_daily_budget: null,
                recommendation: "REVIEW_DATA — Resolve missing campaign names before changing funding." });
        } else reviseDaily(target, target.forecast, config.pacing_tolerance_pct ?? 5, time);
    }
    if ((row.breakdown || row.campaign_budgets?.length || row.campaign_budgets_error) && row.daily_budget) {
        Object.assign(row.daily_budget, { action: "REVIEW_LINES", recommended_daily_budget: null,
            recommendation: "REVIEW_LINES — Apply each allocation separately. Never transfer unused funding between lines." });
    }
    return row;
}

function findings(row) {
    const out = [];
    for (const { target, label } of groups(row)) {
        const f = target.forecast;
        if (!f) continue;
        if (["CRITICAL", "WARNING", "UNDERDELIVERY"].includes(f.risk) || f.delivery.sustained) {
            out.push({ severity: f.risk === "CRITICAL" ? "critical" : "warning",
                message: label + ": " + f.risk + (f.delivery.sustained ? ", sustained overdelivery" : "") +
                    ". " + (target.daily_budget?.recommendation || "Review actual delivery."),
                data: { label, forecast: f } });
        }
    }
    return out;
}

module.exports = { attach, eligible, budgetHistory, findings, groups };
