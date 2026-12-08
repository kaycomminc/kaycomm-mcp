'use strict';

// manage_meta duplicate at level=ad: copy one ad (same creative) into the same
// or another ad set via Graph /copies. Targets are raw IDs only, so a
// confirmed write never resolves a partial name. Ownership of ad_id and
// destination_adset_id is checked by src/mcp/ownership.js before this runs.
// Provider calls are injected so tests can run without credentials.

const AD_FIELDS = 'id,name,status,effective_status,adset{id,name,status,effective_status,campaign{id,name}},creative{id,name}';
const ADSET_FIELDS = 'id,name,status,effective_status,campaign{id,name}';

const ID_RE = /^\d+$/;

function shapeAdset(s) {
    if (!s) return null;
    return {
        id: s.id, name: s.name || null,
        status: s.status || null, effective_status: s.effective_status || null,
        campaign: s.campaign ? { id: s.campaign.id, name: s.campaign.name || null } : null,
    };
}

function planWarnings(source, dest, status) {
    const warnings = [];
    if (source.adset && dest.id !== source.adset.id && source.adset.campaign?.id !== dest.campaign?.id) {
        warnings.push('Destination ad set is in a different campaign. Meta rejects the copy if the creative does not fit that campaign\'s objective or optimization goal.');
    }
    if (status === 'ACTIVE' && dest.effective_status && dest.effective_status !== 'ACTIVE') {
        warnings.push(`The copy will be ACTIVE, but the destination ad set is ${dest.effective_status}, so it will not deliver until the ad set does.`);
    }
    return warnings;
}

/**
 * @param {object} p
 * @param {string} p.adId                 Source ad ID (required).
 * @param {string} [p.destinationAdsetId] Ad set to copy into (default: source's ad set).
 * @param {string} [p.newName]            Name for the copy (default: "Copy of <source>").
 * @param {string} p.status               PAUSED | ACTIVE | INHERITED_FROM_SOURCE.
 * @param {boolean} p.confirm
 * @param {string} p.account              Account display name.
 * @param {object} deps { metaGet, metaPost, metaCopyOne }
 */
async function duplicateAd(p, deps) {
    const { adId, destinationAdsetId, newName, status, confirm, account } = p;
    if (!adId) {
        return { error: "ad_id is required for duplicate at level=ad (exact ad ID). Run list_ads to find it." };
    }
    if (!ID_RE.test(String(adId))) return { error: 'ad_id must be a numeric Meta ad ID.' };
    if (destinationAdsetId !== undefined && !ID_RE.test(String(destinationAdsetId))) {
        return { error: 'destination_adset_id must be a numeric Meta ad set ID.' };
    }

    const src = await deps.metaGet(String(adId), { fields: AD_FIELDS });
    if (!src || String(src.id) !== String(adId)) return { error: 'Source ad lookup did not return the requested ad.' };
    const sourceAdset = shapeAdset(src.adset);
    const destId = String(destinationAdsetId || sourceAdset?.id || '');
    if (!destId) return { error: 'Could not determine the source ad\'s ad set. Pass destination_adset_id.' };

    let dest;
    if (sourceAdset && destId === String(sourceAdset.id)) {
        dest = sourceAdset;
    } else {
        const d = await deps.metaGet(destId, { fields: ADSET_FIELDS });
        if (!d || String(d.id) !== destId) return { error: 'Destination ad set lookup did not return the requested ad set.' };
        dest = shapeAdset(d);
    }

    const copyName = newName || `Copy of ${src.name}`;
    const warnings = planWarnings({ adset: sourceAdset }, dest, status);
    const preview = {
        account,
        source: {
            id: String(src.id), name: src.name, status: src.status || null,
            adset: sourceAdset ? { id: sourceAdset.id, name: sourceAdset.name } : null,
            campaign: sourceAdset?.campaign || null,
            creative: src.creative ? { id: src.creative.id, name: src.creative.name || null } : null,
        },
        destination_adset: dest,
        new_name: copyName,
        new_status: status,
        ...(warnings.length ? { warnings } : {}),
    };

    if (!confirm) {
        return { dry_run: true, message: 'DRY RUN — set confirm=true to copy the ad', ...preview };
    }

    const newId = await deps.metaCopyOne(String(src.id), status, { adset_id: destId });
    if (!newId) return { error: 'Meta did not return an ID for the copied ad. Check the destination ad set before retrying.', ...preview };
    try {
        await deps.metaPost(String(newId), { name: copyName });
    } catch (e) {
        return {
            success: false, partial: true, ...preview, new_id: String(newId),
            rename_error: `Ad copied but rename failed: ${e.message}. Rename it with update_meta_object (level=ad).`,
        };
    }
    return { success: true, ...preview, new_id: String(newId) };
}

module.exports = { duplicateAd, AD_FIELDS, ADSET_FIELDS };
