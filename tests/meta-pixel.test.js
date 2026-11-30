const test = require('node:test');
const assert = require('node:assert/strict');
const { statsWindow, pixelStatus, summarizeStats, parseTime } = require('../src/meta-pixel');

const NOW = Date.parse('2026-11-30T15:30:00Z');

test('parseTime: Graph ISO offset, plain ISO and unix seconds', () => {
    assert.equal(parseTime('2026-11-29T10:00:00+0000'), Date.parse('2026-11-29T10:00:00Z'));
    assert.equal(parseTime('2026-11-29T10:00:00Z'), Date.parse('2026-11-29T10:00:00Z'));
    assert.equal(parseTime(1764410400), 1764410400 * 1000);
    assert.equal(parseTime(null), null);
    assert.equal(parseTime('garbage'), null);
});

test('statsWindow: includes today, clamps days to 1..28', () => {
    const w = statsWindow(NOW, 7);
    assert.equal(w.start_date, '2026-11-24');
    assert.equal(w.end_date, '2026-11-30');
    assert.equal(w.end_unix, Math.floor(NOW / 1000));
    assert.equal(statsWindow(NOW, 99).days, 28);
    assert.equal(statsWindow(NOW, 0).days, 1);
    assert.equal(statsWindow(NOW, undefined).days, 7);
});

test('pixelStatus: ACTIVE / STALE / SILENT / NEVER_FIRED / UNAVAILABLE', () => {
    assert.equal(pixelStatus({ last_fired_time: '2026-11-30T12:00:00+0000' }, NOW).status, 'ACTIVE');
    assert.equal(pixelStatus({ last_fired_time: '2026-11-30T12:00:00+0000' }, NOW).hours_since_last_fire, 3.5);
    assert.equal(pixelStatus({ last_fired_time: '2026-11-28T18:00:00+0000' }, NOW).status, 'STALE');
    assert.equal(pixelStatus({ last_fired_time: '2026-11-20T00:00:00+0000' }, NOW).status, 'SILENT');
    const never = pixelStatus({}, NOW);
    assert.equal(never.status, 'NEVER_FIRED');
    assert.equal(never.last_fired_time, null);
    assert.equal(pixelStatus({ is_unavailable: true, last_fired_time: '2026-11-30T12:00:00+0000' }, NOW).status, 'UNAVAILABLE');
});

test('summarizeStats: per-day event totals, GONE_SILENT, ignores out-of-window buckets', () => {
    const rows = [
        { start_time: '2026-11-24T05:00:00+0000', data: [{ value: 'PageView', count: 10 }, { value: 'Lead', count: 2 }] },
        { start_time: '2026-11-25T05:00:00+0000', data: [{ value: 'Lead', count: 1 }] },
        { start_time: '2026-11-30T14:00:00+0000', data: [{ value: 'PageView', count: 5 }] },
        { start_time: '2026-11-10T05:00:00+0000', data: [{ value: 'PageView', count: 999 }] },
    ];
    const s = summarizeStats(rows, { nowMs: NOW, days: 7 });
    assert.equal(s.total_events, 18);
    assert.equal(s.daily_totals.length, 7);
    assert.deepEqual(s.daily_totals[0], { date: '2026-11-24', count: 12 });
    assert.deepEqual(s.daily_totals[6], { date: '2026-11-30', count: 5 });
    const pv = s.events.find(e => e.event === 'PageView');
    const lead = s.events.find(e => e.event === 'Lead');
    assert.equal(pv.total, 15);
    assert.equal(pv.status, 'FIRING');
    assert.equal(lead.total, 3);
    assert.equal(lead.status, 'GONE_SILENT');
    assert.equal(lead.last_seen_hour, '2026-11-25T05:00:00.000Z');
    assert.equal(s.events_truncated, false);
});

test('summarizeStats: no buckets → zero totals and no events', () => {
    const s = summarizeStats([], { nowMs: NOW, days: 3 });
    assert.equal(s.total_events, 0);
    assert.equal(s.events.length, 0);
    assert.equal(s.daily_totals.length, 3);
});

test('summarizeStats: truncates event list but totals cover every event', () => {
    const rows = [{ start_time: '2026-11-30T10:00:00+0000', data: [
        { value: 'A', count: 3 }, { value: 'B', count: 2 }, { value: 'C', count: 1 },
    ] }];
    const s = summarizeStats(rows, { nowMs: NOW, days: 1, maxEvents: 2 });
    assert.deepEqual(s.events.map(e => e.event), ['A', 'B']);
    assert.equal(s.event_count, 3);
    assert.equal(s.events_truncated, true);
    assert.equal(s.total_events, 6);
});

test('summarizeStats: 1-day window never flags GONE_SILENT', () => {
    const rows = [{ start_time: '2026-11-30T00:00:00+0000', data: [{ value: 'Lead', count: 1 }] }];
    assert.equal(summarizeStats(rows, { nowMs: NOW, days: 1 }).events[0].status, 'FIRING');
});
