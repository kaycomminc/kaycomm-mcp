# KayComm MCP

Custom MCP server (Node.js, HTTP/SSE, deployed on Railway) connecting Claude to
the Google Ads API and Meta Graph API across accounts under MCC `8621281595`.

- Entry point: `server.js`
- Account config: `accounts.json` — **committed to git**. With GitHub sync
  configured, the running server refreshes changes (default every five minutes);
  account-only commits do not trigger a Railway rebuild. Verify runtime refresh.
- Local tool runs: `node test.js <tool_name> '<json args>'`
- Unit tests: `npm test`
- Development playbook: [AGENTS.md](AGENTS.md), shared by Codex and Claude.

API versions are pinned at the top of `server.js`
(`GOOGLE_API_VERSION`, `META_API_VERSION`) and surfaced with an age warning by
`health_check`.

---

## Placement reporting

### `get_placements`

Where YouTube / Display / Demand Gen ads showed. Not for PMax (use
`get_pmax_channel_performance`).

| Param | Notes |
| --- | --- |
| `account_name` | required, partial match |
| `campaign_name` | optional substring filter |
| `view` | `channel` (default: YouTube channel / domain / app, `group_placement_view`) or `detail` (individual videos/pages, `detail_placement_view`) |
| `date_range` | `THIS_MONTH` (default), `LAST_7_DAYS`, `LAST_30_DAYS`, `LAST_90_DAYS`, `LAST_MONTH`, `YEAR_TO_DATE`, `CUSTOM` |
| `top_n` / `min_impressions` | default 50 (max 500) / 0 |

Rows: spend, impressions, clicks, CTR, conversions, plus video views, view rate,
and CPV (the API doesn't offer quartile completion on placement views). Sorted by spend; `totals` covers every placement.

### `manage_placements`

Add, remove or list placement **exclusions** and **inclusions** (YouTube
channels/videos, websites, apps). Dry run by default (validated against Google
with `validateOnly`); `confirm=true` applies atomically. Already-present
placements are skipped. Exclusions only affect future delivery.

| Param | Notes |
| --- | --- |
| `account_name` | required |
| `action` | `list` (default), `exclude`, `include`, `remove` |
| `level` | `campaign` (default), `ad_group`, `account` (exclusions across all campaigns). Inclusions are `ad_group` only |
| `campaign_name` / `ad_group_name` | partial match; required for campaign / ad group writes |
| `placements` | channel IDs/URLs (`UC…`), video IDs/URLs, domains, app IDs (`mobileapp::1-com.x.y`). Type is auto-detected; `@handle` URLs are rejected (use `get_placements` for IDs) |
| `placement_type` | optional override: `YOUTUBE_CHANNEL`, `YOUTUBE_VIDEO`, `WEBSITE`, `MOBILE_APP` |
| `kind` | `exclusion` (default) / `inclusion` for `remove` and `list` filtering |
| `cpc_bid` | optional max CPC ($) for included placements |

---

### `manage_content_targeting`

Content exclusions and topic targeting for YouTube / Display / Demand Gen.
Same dry-run / `confirm=true` / idempotency behaviour as `manage_placements`.

| Param | Notes |
| --- | --- |
| `action` | `list` (default), `exclude`, `include`, `remove`, `search_topics` |
| `level` | `campaign` (default), `ad_group`, `account` (content labels only). Topic inclusions are `ad_group` only |
| `topics` | numeric ID, full path (`/Games/Roleplaying Games`) or unique name; browse with `search_topics` + `query` |
| `content_labels` | exclusions only, e.g. `JUVENILE`, `GAME`, `PROFANITY`, `TRAGEDY`, `EMBEDDED_VIDEO`, `LIVE_STREAMING_VIDEO`. Labels outside the common list are warned about; Google validates them on the dry run |

For specific channels, videos, sites or apps use `manage_placements`.

---

## Ad extensions

### `add_ad_extension`

Adds sitelinks, callouts, structured snippets or call extensions to one Google Ads campaign. Dry run unless `confirm: true`.

- `CALL`: `assets: [{ phone_number: "780-975-4022", country_code: "CA" }]`. `country_code` is a 2-letter region (default `US`). Invalid numbers or region codes are rejected before any API call, dry runs included. Calls are counted by the account-level call conversion action(s); `get_call_tracking` confirms coverage afterwards.

## Shopping / product-level reporting

These tools answer product-level questions on ecommerce accounts, where
campaign-level reporting is too coarse to diagnose anything.

### `get_shopping_performance`

Product-level performance from `shopping_performance_view`, which covers both
Shopping and Performance Max **retail** campaigns.

| Param | Notes |
| --- | --- |
| `account_name` | required, partial match |
| `date_range` | `LAST_30_DAYS` (default), `THIS_MONTH`, `LAST_7_DAYS`, `LAST_90_DAYS`, `LAST_MONTH`, `YEAR_TO_DATE`, `CUSTOM` |
| `start_date` / `end_date` | required with `CUSTOM`, `YYYY-MM-DD` |
| `group_by` | `item_id` (default), `title`, `product_type`, `brand`, `custom_label_0`–`custom_label_4` |
| `top_n` | default 50, max 500 |

Each row returns the grouping dimension plus spend, impressions, clicks, CTR,
avg CPC, conversions, conv value, CPA and ROAS. Alongside the rows:

- `totals` — every row in the period, not just the returned ones.
- `returned` — how many rows came back and what **share of total spend** they
  represent, so a truncated report is never mistaken for the whole account.
- `reconciliation` — campaign-level spend for `SHOPPING` + `PERFORMANCE_MAX`
  campaigns over the same dates, with the difference against the product view.

**Reading the reconciliation.** `product_serving_campaign_spend` is the sum of
the Shopping and PMax campaigns you would see in `get_campaign_performance` for
the same period. Two expected sources of difference:

- A positive difference is normal for PMax. Asset groups without a product feed
  serve non-product ads that never appear in `shopping_performance_view`.
- Impressions and clicks are counted differently in this view (per product shown
  in an ad, not per ad) and are **not** expected to tie out. Only spend should
  reconcile, and only for product-serving inventory.

Two field-naming traps, both verified against the v24 resource definitions:

- There is **no** `segments.product_custom_label*` field. Merchant Center custom
  labels come back as `segments.product_custom_attribute0`–`4`; `group_by`
  translates the friendlier `custom_label_N` name onto them.
- Product type is levelled (`product_type_l1`…`l5`); plain `product_type` is not
  a field. `group_by: product_type` groups on level 1.

### `get_pmax_channel_performance`

Performance Max broken down by channel, per campaign and rolled up across all
PMax campaigns in the account. Built for questions like "is Display driving
conversions before we turn it off?"

| Param | Notes |
| --- | --- |
| `account_name` | required, partial match |
| `campaign_name` | optional, case-insensitive substring |
| `date_range` | `LAST_90_DAYS` (default), `THIS_MONTH`, `LAST_7_DAYS`, `LAST_30_DAYS`, `LAST_MONTH`, `YEAR_TO_DATE`, `CUSTOM` |
| `start_date` / `end_date` | required with `CUSTOM`, `YYYY-MM-DD` |

Each channel row returns spend, impressions, clicks, CTR, avg CPC, conversions,
conv value, view-through conversions, CPA, ROAS, share of campaign spend and
conversions, and a `format_split` (product / video / other spend). Alongside:
`display_summary` (Display at a glance), `account_rollup`, and `reconciliation`.

**How channels map (verified live on v24).** Needs API v23+; earlier versions
return `MIXED` for every PMax row, and the tool errors rather than returning that.

| `segments.ad_network_type` | Channel |
| --- | --- |
| `SEARCH` + `ad_using_product_data = true` | Shopping |
| `SEARCH` | Search |
| `SEARCH_PARTNERS` | Search Partners |
| `CONTENT` | Display |
| `YOUTUBE` / `GMAIL` / `DISCOVER` / `MAPS` / `GOOGLE_TV` | same name |
| `MIXED` / `UNKNOWN` / anything new | Unattributed |

Shopping is not a network value. Product ads served elsewhere (dynamic product
ads on Display, Gmail, YouTube) stay on that network and show in
`format_split.product_ads`.

**Two queries, not one.** `metrics.view_through_conversions` is prohibited
alongside `ad_using_product_data` / `ad_using_video`, so VTCs come from a second,
network-only query. Search VTCs therefore include Shopping. If that query fails
the tool still returns, with `view_through_conversions: null` and a warning.

**Reconciliation** compares the sum of channels to the unsegmented PMax campaign
spend (which ties to `get_campaign_performance`). `total_unattributed_spend` is
MIXED/UNKNOWN rows plus any spend the segmented query didn't return; it is
flagged (and surfaced in `_meta.warnings`) above $1 or 0.5% of spend.

### `get_pmax_listing_groups`

The listing group (product partition) tree per Performance Max asset group —
how inventory is actually split up inside PMax.

Structure comes from `asset_group_listing_group_filter`; metrics are only
exposed through `asset_group_product_group_view`, joined back on the filter
resource name. If that view returns nothing usable, the tool returns the
**structure only** with `metrics_available: false` and a `metrics_note`
explaining why, rather than failing the call.

Per asset group it reports node counts (subdivisions / included / excluded),
max depth, per-node metrics, and `is_single_catch_all` — the flag worth looking
for, meaning the entire feed sits in one undifferentiated bucket so bidding and
reporting cannot separate products.

Rollups sum **leaf (unit) nodes only**; subdivision nodes report the aggregate
of their children, so summing every node would double-count.

---

## Response size

`get_pmax_search_terms` used to return payloads large enough to overflow a model
context window. All product/term reporting tools now:

- cap rows with `top_n` (default 50, hard max 500),
- sort by spend descending,
- and return aggregate rollups (totals, wasted-spend totals, share of spend)
  that cover **every** row, not just the returned ones.

A truncated response always says so via `truncated` / `note`.

---

## Merchant Center (future)

Everything above is Ads-side: a product only appears once it has served. Feed
attributes that only Merchant Center knows are **not** available here:

- full product titles, GTIN / MPN, price, availability
- product status and **disapproval reasons**

Adding these needs the Merchant Center Content API and the separate
`https://www.googleapis.com/auth/content` OAuth scope — a different credential
grant than the Google Ads scope this server currently holds, which is why it is
a follow-up rather than part of this pass.

**Where it slots in:** `fetchShoppingPerformance()` in `server.js` (see the
`SHOPPING_GROUP_DIMENSIONS` block, which carries the same note). A
`fetchMerchantProducts()` would fetch feed rows and join to the product report
on `item_id`, letting `get_shopping_performance` flag products that are
disapproved or out of stock rather than just low-spend.

---

## Google Ads API v24 notes

Field availability changes between versions; verify against the resource
definitions for the pinned version before adding GAQL.

- `asset_group_asset` has **no** `performance_label`. Google removed aggregate
  asset performance labels for asset groups; in v24 `performance_label` survives
  only on `ad_group_ad_asset_view` (Search/Display RSAs), which PMax asset
  groups do not report into. `get_pmax_asset_groups` with `include_assets=true`
  returns per-asset **serving status** instead — `primary_status`,
  `primary_status_reasons` and policy `approval_status` — which answers the
  question the flag was really for: which assets are held back. The response
  carries a `note` saying labels are unavailable, and a `needs_attention` list
  of assets whose primary status is not `ELIGIBLE`.

---

## Write safety

`resolveAccount` settles which account a write lands in. Two things extend it.

**Ambiguity is an error inside the account too.** Campaign, ad group, adset and
list lookups still called `.find()` on a substring, which silently takes the
first match — `campaign_name: "Brand"` against "Brand - Search" /
"Brand - Shopping" paused whichever Google returned first. `matchByName` applies
the same rules `resolveAccount` uses to the object being mutated: prefer an
exact (case-insensitive) name, return the candidates rather than guess when
several match.

**A confirmed write must name its target exactly.** Partial names still resolve
for discovery and dry runs, but `confirm=true` requires the full name, for both
the account and the object. The dry run echoes it, so the flow is: call without
`confirm`, read the exact name back, re-run with it. This closes the path where
one call both chose the target by substring and mutated it, with no preview in
between.

Read-only tools are unchanged — partial matching is what makes them convenient,
and they cannot damage anything.

## Inactive accounts

An account we can no longer reach — cancelled, or access revoked at the MCC —
returns an error row on every pacing call. Two permanent errors train you to skim
past error rows, which is exactly when a new one needs to stand out.

Mark it in `accounts.json`:

```json
"6754409854": {
  "name": "Axis Office",
  "budget": 10000,
  "mcc": "7631184147",
  "inactive": "CUSTOMER_NOT_ENABLED — account disabled in Google Ads"
}
```

The pacing tools skip the API call and report it under a top-level `skipped`
list with its budget and reason, so the roster stays complete while `accounts`
carries only live rows. `"inactive": true` works too, with a generic reason. A
row carrying `error` is still a live row — a real failure is never filed away as
an expected skip. Remove the key when access is restored.

## Account notes

`manage_accounts` → `update` edits the known-context notes that routines read
through `action=context`. Notes are allowed on the GitHub-synced cloud server.

- `add_note` (+ optional `note_expires`, default 30 days) appends a note.
- `remove_note` takes an array of note texts and removes each note whose full
  text matches exactly (surrounding whitespace ignored). The other notes keep
  their `added` and `expires` dates. A partial text is refused, and the error
  lists the notes that contain it so the exact text can be copied. It can be
  combined with `add_note` (remove first, then add) but not with `clear_notes`.
- `clear_notes` removes every note on the account (applied before `add_note`).

## Pacing decisions

Use the server status and account tolerance (default ±5%). Historical delivery
and future funding are independent. In `daily_budget`, `needed_per_day` is raw
need. `recommended_daily_budget` is the editable daily total after an 8% cushion,
rounded down to cents, less estimated lifetime funding. It is an account or line
total, never an individual campaign instruction. Check current spend before
acting. Actual delivery can exceed the configured daily amount.

For compatibility `current_daily_budget` includes converted lifetime equivalents.
Use `editable_daily_budget` for daily funding. A lifetime-only row returns
`REVIEW_LIFETIME` and a null target. Unknown mixed commitments return
`REDUCED_CONFIDENCE`. Exhausted caps take precedence. The digest uses the same target.
`get_full_pacing.tracked_accounts` distinguishes zero enrollment from failed reads.

For Google or Meta, the local server’s `manage_accounts.pacing_steps` accepts ordered inclusive
phase allocations. Each budget is a phase total, for example

```json
[{"from":"2026-12-01","through":"2026-12-10","budget":100},
 {"from":"2026-12-11","through":"2026-12-31","budget":630}]
```

Cover one full month or flight and sum to its effective cap. Replace for the
next period or clear with []. This is separate from cap changes in
`budget_schedule`. Split accounts and campaign allocations are unsupported.
Completed days determine expected spend. Future phases remain reserved.
The phase target expires at `pacing_plan.phase_end`. Invalid plans suppress
recommendations. Monthly health checks use the same spend curve.

## Forward pacing

The Google and Meta pacing tools, account detail, health checks and morning
digest use the same forecast for active capped periods. The root spend fields
still stop at yesterday. Each eligible row and budget line has a separate
`forecast` with the reporting clock, spend today, spend to date and scenarios.

- `historical` retains the completed-day projection, including stepped plans.
- `configured` assumes current editable daily funding continues.
- `trailing_3d` and `trailing_7d` use complete calendar days only, including
  zero-spend days. A short month-to-date, flight or phase leaves unavailable
  windows null. The two windows overlap and are scenarios, not independent evidence.
- `excluding_rest_of_today` adds spend through yesterday, spend today so far
  and the rate times remaining full days. `projected_end` adds the rate times
  the fraction of the reporting day left. This uniform hourly estimate does
  not model ad schedules, delayed reporting or weekday effects. `vs_cap`
  measures the latter projection against the cap in account currency.
- A phase projects to its end and adds later allocations once as a reserve.
  NC and exact campaign lines are evaluated separately. Their parent returns
  REVIEW_LINES. Uncapped and inactive periods do not receive forward targets.
  Lifetime funding remains review-only in the forecast. Its run rates are
  illustrative and no editable funding is inferred from lifetime equivalents.

Per-account `health` overrides follow existing local configuration procedures.
`overspend_threshold` defaults to zero in account currency. One forward scenario
above cap plus threshold gives WARNING, two or more give CRITICAL. Reaching
the actual cap or phase allocation also gives CRITICAL. PCL Google uses 100 CAD.
Both trailing estimates below `forecast_under_pct` (90) indicate UNDERDELIVERY
unless higher risk takes precedence. A maximum at or above `forecast_watch_pct`
(95) gives WATCH. Remaining cases are HEALTHY or INSUFFICIENT_DATA. Lifetime
funding is marked REVIEW_LIFETIME unless exhausted. Health checks include
`forecast_risk` for actionable findings.

Google delivery ratios use the seven most recent complete days. The MCP works
back from deduplicated budget resources and change events. On an edit date it
uses the peak aggregate budget. Missing history, incompatible changes or shared
funding across allocations disable extra cuts. Ratios against current settings
are descriptive only. A sustained signal requires both averages more than
`overdelivery_pct` (5) above verified funding, at least five of seven days
above that threshold, and no budget edit today or in the previous three days.

The proposed daily amount uses the lower of the original buffered target
and remaining funds divided by remaining fractional days with the same 8%
cushion. Sustained overdelivery divides this amount by the smaller verified
ratio, rounded down to cents. Positive intervention thresholds suppress
preventive cuts below the threshold. Review final days manually. A daily spend
read failure preserves historical results and suppresses actionable recommendations.
When both actual run rates finish below the cap and no forward scenario
breaches the intervention threshold, the tool suppresses further cuts.
Changes below health.minimum_daily_change (default 2 in account currency
per day) are held for review. Cap alerts remain visible. Set protected_until
on an individual campaign_budgets line to hold its recommendations through
that date. This affects pacing advice only. Recent budget edits pause repeat recommendations. Dated trim notes from today
or the previous two days provide a fallback when provider history lags.
Trailing projections remain visible, but become WATCH if current settings are
within threshold. Exhausted caps take precedence. No forecast executes a budget change.

## Reporting and review

- For `compare_periods` choose `mtd_vs_prior_mtd` for matched completed days.
  Both windows stop at the shorter month. On day one use a rolling window.
  Unequal windows retain raw values with null change and trend.
- `get_search_terms` reads all provider pages. Use `totals` for counts and cost.
  `wasted` shows 25 candidate rows, converting and campaign lists up to 100.
  Page `all_terms` via `next_offset` with a fixed range and limit (1–500).
  Each request refreshes the source, so changing data may shift page boundaries.
- `preview_change_batch` takes 1–25 changes. Supply platform, exact account_id,
  object_id, level and updates. Google supports campaign daily_budget. Meta
  supports name, status, ad creative_id and existing budget types. Use dollars.
  Check row errors and shared budget warnings. The tool has no execution mode.
  It does not calculate cap exposure, approve writes or change existing write tools.

## MCP hardening and client compatibility

Node.js 22–24 is required. Every tool call is validated against its published
JSON schema before any provider request: confirmation must be the boolean
`true`, dates must be real and ordered, and financial inputs cannot be negative.
Unknown arguments are rejected rather than silently ignored. Tool annotations
are client hints, not a substitute for server-side validation or user approval.

Known raw Meta object references are checked against the selected ad account;
Google customer-qualified resource names must match the selected customer.
Account and named-object matching protections from the earlier release remain.

Confirmed operations reserve an atomic idempotency record **before** execution.
The store uses Postgres when `DATABASE_URL` is configured; otherwise it uses
`WRITE_STATE_DIR`, or `.mcp-write-state` beside `WRITE_LOG_FILE`. Use persistent
storage in production. Initialization status is exposed by `health_check`.
Never bypass a storage failure: writes fail closed. Postgres coordinates replicas;
filesystem storage only coordinates processes sharing the same directory.

- Reuse `idempotency_key` when retrying the same requested operation.
- Without a key, the canonical tool arguments identify the operation.
- Completed and uncertain operations do **not** automatically expire. A new
  key means a deliberately new operation, not an automatic retry workaround.
- A timeout or partial failure can mean the provider already applied some or
  all changes. Reconcile the account before authorizing another operation.
- This prevents concurrent/replayed calls with the same identity; it cannot
  provide transactional rollback across multiple Google/Meta requests.

New audit entries use an operational metadata allowlist and mode `0600`.
Audience data, media uploads, webhook secrets, targeting payloads, creative copy,
and provider error bodies are excluded. Existing historical logs are not erased
by deployment and should be reviewed separately for older sensitive entries.

Responses preserve existing data fields and add `_meta` with status, request ID,
duration, build SHA, errors, and account coverage when applicable. The MCP result
also includes `structuredContent` and sets `isError` for complete failures.
Partial failures remain usable but must not be interpreted as complete coverage.

HTTP bodies are capped at 10 MiB, malformed requests are contained, and legacy
SSE sessions use separate server instances. Upstream calls default to 30 seconds
(`MCP_UPSTREAM_TIMEOUT_MS`); a complete tool defaults to 150 seconds
(`MCP_TOOL_TIMEOUT_MS`). Configure clients for at least 180 seconds. Slow or
aborted confirmed writes must be reconciled, never blindly retried.

Google/Meta pacing uses at most five concurrent accounts per platform, isolates
row failures, and shares flight/monthly calculations with account detail.
Meta daily-budget inputs follow every page; missing budget data is reported as
`daily_budget_error` and never generates a RAISE recommendation. PMax listing
groups expose parent IDs and distinguish hierarchical metrics from additive
leaf totals. Search-term `wasted` fields are compatibility labels for review
candidates, not automatic negative-keyword instructions.

### Client credentials

Prefer a token-free `/mcp` URL with `Authorization: Bearer …`. The local Codex
plugin uses `bearer_token_env_var: "KAYCOMM_MCP_TOKEN"` and a 180-second timeout;
no secret belongs in a distributable plugin. Legacy query/path authentication
remains for existing Claude connectors. Removing a secret from a plugin does
not revoke previously exposed copies: rotate the shared server token only after
all connected clients have a coordinated migration path. Do not share old
token-bearing plugin archives, logs, or conversation links.

### Meta pixel health

`get_meta_pixel_health` (read-only) checks a Meta ad account's pixel(s) directly,
so it works when no ads are running (ad insights only count events attributed to
ads). Args: `account_name` (exact, or a partial matching one account), optional
`pixel_id` (must be shared with that account), optional `days` (1–28, default 7).

Per pixel it returns `last_fired_time`, `hours_since_last_fire` and `status`:
`ACTIVE` (≤24h), `STALE` (24–72h), `SILENT` (>72h), `NEVER_FIRED`, `UNAVAILABLE`.
Event counts come from the pixel's `stats` edge (`aggregation=event`), bucketed
by **UTC** day (`daily_totals`, and `by_day` per event). An event that fired in
the window but not in the last 48h is `GONE_SILENT`. The event list is capped
at 50 (`events_truncated`, `event_count`); `total_events` covers every event.
If one pixel's stats can't be read it carries `stats_error` and `_meta.status`
is `partial_success`.

### Meta image enhancement workflow

`manage_meta` → `get_creative_details` now returns `degrees_of_freedom_spec`,
`image_crops`, image/thumbnail URLs, and effective post identity alongside existing
placement asset rules. A missing enhancement is **unspecified**, not disabled.

`prepare_meta_image_enhancements` takes an account, a source `creative_id`, and
an `enhancements` map. Supported features are `image_uncrop` (image expansion),
`image_auto_crop`, `image_touchups`, and `image_brightness_and_contrast`, each
with `OPT_IN` or `OPT_OUT`. Omit `confirm` for a read-only payload preview.
`confirm=true` creates an **unattached replacement creative** and reads its
settings back; it never changes a live ad. Keep the returned ID if readback fails,
and reconcile rather than repeating creation. Confirmed retries are protected
by the existing persistent idempotency guard.

Preview the replacement with `preview_meta_ad` for each relevant placement.
Only after visual review, use `update_meta_object` at ad level with
`updates: {creative: {creative_id: "replacement ID"}}` to attach it. Retain the
original creative ID for rollback. Replacing a creative can create a new post
identity and trigger Meta review. Enrollment alone cannot guarantee that Meta
will generate an expanded image or that text/logos will fit every placement.

Preparation currently supports unpublished single-image link creatives only.
Video, existing-post, catalog, carousel and placement-asset creatives are rejected
rather than flattened. Their settings can still be inspected. This tool controls
Meta rendering enhancements; it does not export AI-edited bitmap files.

API references: [Meta image expansion example](https://www.postman.com/meta/facebook-marketing-api/request/f4q2498/8-creating-single-image-ad-with-image-uncrop)
and [Meta feature schema](https://github.com/facebook/facebook-python-business-sdk/blob/main/facebook_business/adobjects/adcreativefeaturesspec.py).

### Resize artwork for individual Meta placements

`prepare_meta_placement_images` creates real resized PNG assets, uploads them to
the selected account, and builds a new unattached creative with explicit
`asset_customization_rules`. Example dry-run arguments:

```json
{
  "account_name": "Summit Express",
  "creative_id": "SOURCE_CREATIVE_ID",
  "variants": [
    { "width": 1080, "height": 1350, "placements": ["instagram_feed", "facebook_feed"], "padding": 50 },
    { "width": 1080, "height": 1080, "placements": ["instagram_explore", "facebook_right_column"] },
    { "width": 1080, "height": 1920, "placements": ["instagram_stories", "instagram_reels", "facebook_stories", "facebook_reels"], "padding": 100 }
  ]
}
```

Each variant supports `fit: "contain"` (default; preserves all artwork) or
`fit: "cover"` (explicit center crop), a six-digit hex `background` (default
white), and optional pixel `padding` on all edges. Sizes are configurable from
100 to 4096 pixels per side. Placement names cannot overlap across variants.
The selected ad set must already allow the placements; this tool does not
change targeting. Story/Reel UI overlays still require visual safe-area review.

Unspecified placements use the original image. Automatic image cropping is
explicitly opted out on the new creative. Other enhancement settings are
preserved; their rendering effects should be reviewed in previews. The source
must be an unpublished single-image link creative with a headline and primary
text. Specialized CTA destinations, existing placement-asset creatives and
unsupported link fields fail closed rather than silently losing content.

`confirm=true` uploads the rendered assets and creates an unattached creative;
returned `verified` checks the image labels, placement routing, and auto-crop
opt-out returned by Meta. A partial failure includes uploaded image hashes and
any known creative ID for reconciliation. Do not blindly retry a failed write.
Use `preview_meta_ad` before attaching through `update_meta_object`; keep the
original creative ID for rollback. No live ad is modified by preparation.

The server downloads only HTTPS Meta CDN image URLs obtained from the account's
media library, rejects redirects and oversized downloads, limits decoded pixels,
and accepts only still JPEG/PNG/WebP source images. Resizing uses Sharp; it does
not invent missing text, logos or photographic content.

For recovery, a variant may include `image_hash` to reuse an existing image from
this account instead of resizing/uploading again. Its stored dimensions must
match the variant. `manage_meta` → `list_creatives` with optional `target` name
filter finds unattached creatives for reconciliation. The retired
`standard_enhancements` bundle is omitted when Meta returns individual feature
settings alongside it; those individual settings are retained. Bundle-only
legacy creatives require explicit migration.

### Copy a Meta ad into another ad set

`manage_meta` → `duplicate` with `level: "ad"` copies one ad, with the same
creative, via Graph `/copies`. Pass the exact `ad_id` (from `list_ads`) and
`destination_adset_id`; omit `destination_adset_id` to copy within the source
ad's own ad set. `target` is not used at this level, so a confirmed copy never
resolves a partial name. Both IDs must belong to the selected account
(`TARGET_ACCOUNT_MISMATCH` otherwise, on dry runs too).

- `new_name` defaults to `Copy of <source name>`; `status` defaults to `PAUSED`
  (`ACTIVE` and `INHERITED_FROM_SOURCE` are also accepted).
- The dry run shows the source ad, its creative and ad set, and the destination
  ad set and campaign. It warns when the destination is in a different campaign
  (Meta rejects creatives that don't fit that campaign's objective) or when an
  `ACTIVE` copy lands in an ad set that is not delivering.
- If the copy succeeds but the rename fails, the result is partial with
  `new_id` and `rename_error`; rename with `update_meta_object` instead of
  copying again.

### Set or replace UTM tracking on a live Meta ad

`retag_meta_ad` sets the `url_tags` (UTM) tracking on an ad that is already
running. Meta freezes `url_tags` once a creative is attached to an ad — POSTing
to the creative returns *"Please specify name, status or associated adlabels for
updating the creative"* (code 100, subcode 1815573). The tool therefore rebuilds
the creative with the new tracking and repoints the ad at the copy, which is
what Ads Manager does silently behind its URL parameters field. The ad ID, ad
set, targeting, budget and delivery history are unchanged, so learning is not
reset. Example dry-run arguments:

```json
{
  "account_name": "Summit Express",
  "ad_id": "AD_ID",
  "url_tags": "utm_source=Facebook&utm_medium=PPC&utm_campaign={{campaign.name}}&utm_content={{placement}}"
}
```

`url_tags` is validated before any provider call: it must be `key=value` pairs
joined by `&`, with no leading `?`, no whitespace and no repeated keys. Meta
macros such as `{{campaign.name}}` and `{{placement}}` pass through.

Meta **appends** `url_tags` to the destination rather than merging, so a
parameter baked into the creative's URL and also present in `url_tags` ships
twice in one click URL. The tool inspects every destination it can carry — link,
CTA, carousel child attachments and `asset_feed_spec.link_urls` — and fails with
`DUPLICATE_URL_PARAMS`, naming each colliding parameter and where it lives,
rather than producing a double-tagged URL. Pass `allow_duplicate_params: true`
only when that is genuinely intended; the better fix is removing the inline
parameters from the creative.

Ads promoting an existing Page post are refused: rebuilding would create a new
post and drop the original's likes, comments and shares. Catalog and dynamic
product creatives are refused for the same fail-closed reason. Ad label and
asset-customization label IDs are stripped so the copy matches labels by name,
read-only `asset_feed_spec` keys are dropped, and the retired
`standard_enhancements` bundle is handled as elsewhere.

`confirm=true` creates the creative and attaches it. If creation succeeds but
attachment fails, the result carries `ATTACH_FAILED` with the orphaned
`creative_id`; the ad keeps serving its original creative, so reconcile rather
than blindly retrying. On success, `verification` re-reads the creative and
compares the stored tracking. The previous creative is left in place, unattached,
for rollback via `update_meta_object`.

### Meta reporting fields

For get_meta_insights, set level to ad and include_ad_id to true to retain the exact string ID for creative joins. Use breakdown none to omit segmentation or publisher_platform for separate publisher rows. Set include_conversions to true for conversions_requested and conversions_<event> counts. Website contacts use conversions_contact_website. Omitted events are sparse. The result includes total_rows and marks truncated when more than 5,000 rows match. Request a smaller interval in that case.
