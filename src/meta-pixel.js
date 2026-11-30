// Meta pixel health: is the pixel firing, and which events is it sending?
//
// Ad insights only show pixel events attributed to ads, so a paused or
// unlaunched account reads as zero even when the site tag is fine. This reads
// the pixel itself: last_fired_time from {act}/adspixels and hourly event
// counts from {pixel_id}/stats (aggregation=event), bucketed per UTC day.

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 28;
const MAX_EVENTS = 50;
// An event that fired earlier in the window but not in this many hours is flagged.
const GONE_SILENT_HOURS = 48;

function clampDays(days) {
    const n = Number.isInteger(days) ? days : DEFAULT_DAYS;
    return Math.min(MAX_DAYS, Math.max(1, n));
}

// Window covers the last `days` full UTC days plus today so far.
function statsWindow(nowMs, days) {
    const d = clampDays(days);
    const todayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const startMs = todayStart - (d - 1) * DAY_MS;
    return {
        start_unix: Math.floor(startMs / 1000),
        end_unix: Math.floor(nowMs / 1000),
        start_date: new Date(startMs).toISOString().slice(0, 10),
        end_date: new Date(nowMs).toISOString().slice(0, 10),
        days: d,
    };
}

function parseTime(value) {
    if (value == null || value === '') return null;
    // Graph returns either ISO strings ("2026-11-29T10:00:00+0000") or unix seconds.
    if (typeof value === 'number' || /^\d+$/.test(String(value))) return Number(value) * 1000;
    const iso = String(value).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
}

function pixelStatus(pixel, nowMs) {
    const lastMs = parseTime(pixel.last_fired_time);
    const hoursSince = lastMs == null ? null : Math.round(((nowMs - lastMs) / HOUR_MS) * 10) / 10;
    let status;
    if (pixel.is_unavailable) status = 'UNAVAILABLE';
    else if (lastMs == null) status = 'NEVER_FIRED';
    else if (hoursSince <= 24) status = 'ACTIVE';
    else if (hoursSince <= 72) status = 'STALE';
    else status = 'SILENT';
    return {
        status,
        last_fired_time: lastMs == null ? null : new Date(lastMs).toISOString(),
        hours_since_last_fire: hoursSince,
    };
}

// statsRows: [{ start_time, data: [{ value: 'PageView', count: 12 }, ...] }, ...] (hourly buckets)
function summarizeStats(statsRows, { nowMs, days, maxEvents = MAX_EVENTS } = {}) {
    const win = statsWindow(nowMs, days);
    const dates = [];
    for (let i = 0; i < win.days; i++) dates.push(new Date(Date.parse(win.start_date + 'T00:00:00Z') + i * DAY_MS).toISOString().slice(0, 10));
    const byEvent = new Map();
    const dailyTotals = Object.fromEntries(dates.map(d => [d, 0]));
    let total = 0;
    let unparsed = 0;
    for (const bucket of statsRows || []) {
        const bucketMs = parseTime(bucket.start_time);
        if (bucketMs == null) { unparsed++; continue; }
        const date = new Date(bucketMs).toISOString().slice(0, 10);
        if (!(date in dailyTotals)) continue;
        for (const point of bucket.data || []) {
            const count = Number(point.count) || 0;
            const name = point.value || '(unknown)';
            let ev = byEvent.get(name);
            if (!ev) { ev = { event: name, total: 0, by_day: Object.fromEntries(dates.map(d => [d, 0])), lastMs: null }; byEvent.set(name, ev); }
            ev.total += count;
            ev.by_day[date] += count;
            if (count > 0 && (ev.lastMs == null || bucketMs > ev.lastMs)) ev.lastMs = bucketMs;
            dailyTotals[date] += count;
            total += count;
        }
    }
    const silentCutoff = nowMs - GONE_SILENT_HOURS * HOUR_MS;
    const canFlagSilent = win.days * 24 > GONE_SILENT_HOURS;
    const all = [...byEvent.values()].sort((a, b) => b.total - a.total || a.event.localeCompare(b.event));
    const events = all.slice(0, maxEvents).map(ev => ({
        event: ev.event,
        total: ev.total,
        last_seen_hour: ev.lastMs == null ? null : new Date(ev.lastMs).toISOString(),
        status: ev.total === 0 ? 'NO_EVENTS'
            : canFlagSilent && ev.lastMs < silentCutoff ? 'GONE_SILENT' : 'FIRING',
        by_day: dates.map(d => ({ date: d, count: ev.by_day[d] })),
    }));
    return {
        window: { start_date: win.start_date, end_date: win.end_date, days: win.days, timezone: 'UTC' },
        total_events: total,
        daily_totals: dates.map(d => ({ date: d, count: dailyTotals[d] })),
        events,
        event_count: all.length,
        events_truncated: all.length > events.length,
        ...(unparsed ? { unparsed_buckets: unparsed } : {}),
    };
}

module.exports = { statsWindow, pixelStatus, summarizeStats, parseTime, clampDays, DEFAULT_DAYS, MAX_DAYS, MAX_EVENTS, GONE_SILENT_HOURS };
