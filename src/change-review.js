"use strict";

const id = { type: "string", pattern: "^[0-9]+$" };
const dollars = { type: "number", exclusiveMinimum: 0 };
const tool = {
    name: "preview_change_batch",
    description: "Read-only table of 1–25 proposed changes. Use exact tracked account IDs and object IDs. Google campaign daily budgets or Meta name, status, creative_id and budget fields. Dollar amounts. Never executes changes or grants approval.",
    inputSchema: {
        type: "object", required: ["changes"], properties: {
            changes: { type: "array", minItems: 1, maxItems: 25, items: {
                type: "object", required: ["platform", "account_id", "object_id", "level", "updates"],
                properties: {
                    platform: { type: "string", enum: ["google", "meta"] },
                    account_id: { type: "string", pattern: "^(act_)?[0-9]+$" },
                    object_id: id, level: { type: "string", enum: ["campaign", "adset", "ad"] },
                    updates: { type: "object", minProperties: 1, properties: {
                        daily_budget: dollars, lifetime_budget: dollars, creative_id: id,
                        name: { type: "string", minLength: 1 }, status: { type: "string", enum: ["ACTIVE", "PAUSED"] },
                    } },
                },
            } },
        },
    },
};

async function review(changes, deps) {
    const cache = new Map();
    const keys = changes.map(c => [c.platform, c.account_id.replace(/^act_/, ""), c.object_id].join("/"));
    const results = await deps.mapLimit(changes, 3, async (c, i) => {
        const { platform, level, object_id, updates } = c;
        const google = platform === "google";
        const account_id = google ? c.account_id : "act_" + c.account_id.replace(/^act_/, "");
        const info = (google ? deps.googleAccounts : deps.metaAccounts)[account_id];
        const row = { account: info?.name || account_id, account_id, platform, level, object_id, proposed: updates };
        try {
            if (!info || info.inactive) throw new Error("Unknown or inactive account.");
            if (keys.indexOf(keys[i]) !== keys.lastIndexOf(keys[i])) throw new Error("Duplicate target. Combine its changes.");
            const errors = deps.validateBudgets(updates);
            if (errors) throw new Error(errors.join(" | "));
            if (google) {
                if (level !== "campaign" || !updates.daily_budget || Object.keys(updates).length !== 1)
                    throw new Error("Google review supports campaign daily budgets only.");
                if (!cache.has(account_id)) cache.set(account_id, deps.googleCampaigns(account_id, info));
                const campaigns = await cache.get(account_id);
                const camp = campaigns.find(x => String(x.id) === object_id);
                if (!camp?.daily_budget || !camp.budget_resource) throw new Error("Campaign or daily budget unavailable.");
                row.budget_resource = camp.budget_resource;
                row.affected_campaign_ids = campaigns.filter(x => x.budget_resource === camp.budget_resource).map(x => x.id);
                if (row.affected_campaign_ids.length > 1) row.warning = "Shared budget. Review all affected campaigns together.";
                row.name = camp.name;
                row.current = { daily_budget: Number(camp.daily_budget.replace("$", "")) };
            } else {
                if (updates.creative_id && level !== "ad") throw new Error("Creative changes require an ad.");
                if ((updates.daily_budget || updates.lifetime_budget) && level === "ad")
                    throw new Error("Ads do not hold budgets.");
                if (updates.daily_budget && updates.lifetime_budget) throw new Error("Choose one budget type.");
                const fields = ["id", "name", "status", "account_id"];
                if (level !== "ad") fields.push("daily_budget", "lifetime_budget");
                if (updates.creative_id) fields.push("creative{id}");
                const live = await deps.metaObject(row, fields);
                if (String(live.id) !== object_id || "act_" + String(live.account_id).replace(/^act_/, "") !== account_id)
                    throw new Error("Object or account changed. Refresh preview.");
                row.name = live.name;
                row.current = {};
                for (const field of Object.keys(updates)) {
                    if (field.endsWith("_budget")) {
                        if (!(Number(live[field]) > 0)) throw new Error("Budget type mismatch or budget held at another level.");
                        row.current[field] = Number(live[field]) / 100;
                    } else if (field === "creative_id") {
                        row.current[field] = live.creative?.id ?? null;
                        if (live.status === "ACTIVE") row.warning = "Active creative change may restart learning.";
                    } else row.current[field] = live[field] ?? null;
                }
            }
            return row;
        } catch (error) {
            return { ...row, error: error.message };
        }
    });
    return { dry_run: true, results, note: "Review only. Check cap headroom and fresh values separately before any authorized write." };
}

module.exports = { tool, review };
