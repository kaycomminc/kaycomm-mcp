'use strict';

// Rule builders for Meta rule-based custom audiences (create_meta_audience).
//
// Pure functions, no credentials: the handler in server.js calls these to
// build the POST body for act_<id>/customaudiences, and tests check the JSON.
//
// Formats were checked against audiences already in our Meta accounts
// (2026-12-13): page_engaged, ig_business_profile_all, pixel ALL_VISITORS
// (url i_contains "") and pixel event filters (event eq "Lead") all read back
// in exactly this inclusions/event_sources/filter shape. Video audiences use
// the same shape with event_sources type "video"; Meta's video ads guide also
// documents an older array form ([{object_id, event_name}] + subtype
// ENGAGEMENT), which videoLegacyBody() builds as a fallback.

const DAY = 86400;

const RULE_TYPES = ['website', 'page_engagement', 'instagram_engagement', 'video'];

const MAX_RETENTION_DAYS = {
  website: 180,
  page_engagement: 365,
  instagram_engagement: 365,
  video: 365,
};

const DEFAULT_RETENTION_DAYS = {
  website: 30,
  page_engagement: 365,
  instagram_engagement: 365,
  video: 365,
};

// User-facing threshold -> Meta video event name. Meta has no separate
// "ThruPlay" rule event: ThruPlay is a 15-second view (or completion for
// shorter videos), which is video_view_15s.
const VIDEO_EVENTS = {
  '3s': 'video_watched',
  thruplay: 'video_view_15s',
  '50_percent': 'video_view_50_percent',
  '95_percent': 'video_completed',
};

function fail(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

function retentionDays(type, value) {
  const max = MAX_RETENTION_DAYS[type];
  if (value === undefined || value === null) return DEFAULT_RETENTION_DAYS[type];
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw fail(`retention_days for ${type} must be a whole number from 1 to ${max}`);
  return value;
}

function numericId(value, field) {
  const s = String(value ?? '').trim();
  if (!/^\d+$/.test(s)) throw fail(`${field} must be a numeric ID`);
  return s;
}

function rule(sources, seconds, filters, extra = {}) {
  return {
    event_sources: sources,
    retention_seconds: seconds,
    filter: { operator: 'and', filters },
    ...extra,
  };
}

function inclusions(rules) {
  return { inclusions: { operator: 'or', rules } };
}

/**
 * Build the rule object for a rule-based audience.
 * @param {string} type one of RULE_TYPES
 * @param {object} args tool arguments (pixel_id, events, page_id,
 *   instagram_account_id, video_ids, video_threshold, retention_days)
 * @returns {{ rule: object, retention_days: number, summary: string }}
 */
function buildAudienceRule(type, args = {}) {
  if (!RULE_TYPES.includes(type)) throw fail(`type must be one of ${RULE_TYPES.join(', ')}`);
  const days = retentionDays(type, args.retention_days);
  const seconds = days * DAY;

  if (type === 'website') {
    const pixel = numericId(args.pixel_id, 'pixel_id');
    const source = [{ id: pixel, type: 'pixel' }];
    const events = [...new Set((args.events || []).map(e => String(e).trim()).filter(Boolean))];
    for (const e of events) if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(e)) throw fail(`Invalid pixel event name: ${e}`);
    if (!events.length) {
      return {
        rule: inclusions([rule(source, seconds, [{ field: 'url', operator: 'i_contains', value: '' }], { template: 'ALL_VISITORS' })]),
        retention_days: days,
        summary: `All website visitors (pixel ${pixel}), last ${days} days`,
      };
    }
    return {
      rule: inclusions(events.map(e => rule(source, seconds, [{ field: 'event', operator: 'eq', value: e }]))),
      retention_days: days,
      summary: `Pixel ${pixel} events ${events.join(' OR ')}, last ${days} days`,
    };
  }

  if (type === 'page_engagement') {
    const page = numericId(args.page_id, 'page_id');
    return {
      rule: inclusions([rule([{ id: page, type: 'page' }], seconds, [{ field: 'event', operator: 'eq', value: 'page_engaged' }])]),
      retention_days: days,
      summary: `Everyone who engaged with Facebook Page ${page}, last ${days} days`,
    };
  }

  if (type === 'instagram_engagement') {
    const ig = numericId(args.instagram_account_id, 'instagram_account_id');
    return {
      rule: inclusions([rule([{ id: ig, type: 'ig_business' }], seconds, [{ field: 'event', operator: 'eq', value: 'ig_business_profile_all' }])]),
      retention_days: days,
      summary: `Everyone who engaged with Instagram account ${ig}, last ${days} days`,
    };
  }

  // video
  const threshold = args.video_threshold || '3s';
  const event = VIDEO_EVENTS[threshold];
  if (!event) throw fail(`video_threshold must be one of ${Object.keys(VIDEO_EVENTS).join(', ')}`);
  const ids = [...new Set((args.video_ids || []).map(v => numericId(v, 'video_ids[]')))];
  if (!ids.length) throw fail('video audiences need at least one video ID (video_ids, or campaign_id to use every video in that campaign)');
  return {
    rule: inclusions([rule(ids.map(id => ({ id, type: 'video' })), seconds, [{ field: 'event', operator: 'eq', value: event }])]),
    retention_days: days,
    summary: `People who watched ${threshold} of ${ids.length} video(s), last ${days} days`,
  };
}

/** POST body for act_<id>/customaudiences. */
function buildAudienceBody(type, args = {}) {
  const built = buildAudienceRule(type, args);
  const body = {
    name: args.name,
    rule: JSON.stringify(built.rule),
    prefill: args.prefill === false ? false : true,
  };
  if (args.description) body.description = args.description;
  if (type === 'video') body.subtype = 'ENGAGEMENT';
  return { body, rule: built.rule, retention_days: built.retention_days, summary: built.summary };
}

/** Meta's documented older video form, used only if the inclusions form is rejected. */
function videoLegacyBody(args, videoIds, days) {
  const event = VIDEO_EVENTS[args.video_threshold || '3s'];
  const body = {
    name: args.name,
    subtype: 'ENGAGEMENT',
    rule: JSON.stringify(videoIds.map(id => ({ object_id: id, event_name: event }))),
    retention_days: days,
    prefill: args.prefill === false ? false : true,
  };
  if (args.description) body.description = args.description;
  return body;
}

/** Video IDs used by the ads in one campaign (single video, dynamic-creative, and asset feed). */
function videoIdsFromAds(ads = []) {
  const out = new Set();
  for (const ad of ads) {
    const c = ad?.creative || {};
    if (c.video_id) out.add(String(c.video_id));
    const vd = c.object_story_spec?.video_data;
    if (vd?.video_id) out.add(String(vd.video_id));
    for (const v of c.asset_feed_spec?.videos || []) if (v?.video_id) out.add(String(v.video_id));
  }
  return [...out];
}

module.exports = {
  RULE_TYPES,
  MAX_RETENTION_DAYS,
  DEFAULT_RETENTION_DAYS,
  VIDEO_EVENTS,
  buildAudienceRule,
  buildAudienceBody,
  videoLegacyBody,
  videoIdsFromAds,
};
