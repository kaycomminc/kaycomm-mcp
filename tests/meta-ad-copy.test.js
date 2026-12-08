// manage_meta duplicate level=ad: copy one ad into the same or another ad set.
// Unit tests inject provider calls; integration tests mock Graph at fetch and
// go through the MCP handler (schema, ownership, write guard).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { duplicateAd } = require('../src/meta-ad-copy');
const { validateOwnership } = require('../src/mcp/ownership');

// ── unit ─────────────────────────────────────────────────────────────────────

const SRC_AD = {
    id: '11', name: 'Myopia V3-2', status: 'ACTIVE', effective_status: 'ACTIVE',
    adset: { id: '21', name: 'Prospecting', status: 'ACTIVE', effective_status: 'ACTIVE', campaign: { id: '31', name: 'Dec' } },
    creative: { id: '41', name: 'Creative V3-2' },
};
const DEST = { id: '22', name: 'Website RT', status: 'ACTIVE', effective_status: 'ACTIVE', campaign: { id: '31', name: 'Dec' } };

function deps(overrides = {}) {
    const calls = { get: [], post: [], copy: [] };
    return {
        calls,
        metaGet: async (id, q) => { calls.get.push([id, q]); return id === '11' ? SRC_AD : id === '22' ? DEST : { id }; },
        metaPost: async (id, body) => { calls.post.push([id, body]); return { success: true }; },
        metaCopyOne: async (id, status, reparent) => { calls.copy.push([id, status, reparent]); return '99'; },
        ...overrides,
    };
}

test('requires a numeric ad_id and destination_adset_id', async () => {
    const d = deps();
    assert.match((await duplicateAd({ status: 'PAUSED', confirm: false }, d)).error, /ad_id is required/);
    assert.match((await duplicateAd({ adId: 'Myopia', status: 'PAUSED' }, d)).error, /numeric/);
    assert.match((await duplicateAd({ adId: '11', destinationAdsetId: 'RT', status: 'PAUSED' }, d)).error, /numeric/);
    assert.equal(d.calls.get.length, 0);
});

test('dry run previews source, destination and name without writing', async () => {
    const d = deps();
    const r = await duplicateAd({ adId: '11', destinationAdsetId: '22', newName: 'RT | V3-2', status: 'PAUSED', confirm: false, account: 'A' }, d);
    assert.equal(r.dry_run, true);
    assert.equal(r.source.creative.id, '41');
    assert.deepEqual(r.source.adset, { id: '21', name: 'Prospecting' });
    assert.equal(r.destination_adset.id, '22');
    assert.equal(r.new_name, 'RT | V3-2');
    assert.equal(r.warnings, undefined);
    assert.equal(d.calls.copy.length + d.calls.post.length, 0);
});

test('confirmed copy reparents into the destination ad set and renames', async () => {
    const d = deps();
    const r = await duplicateAd({ adId: '11', destinationAdsetId: '22', newName: 'RT | V3-2', status: 'ACTIVE', confirm: true, account: 'A' }, d);
    assert.equal(r.success, true);
    assert.equal(r.new_id, '99');
    assert.deepEqual(d.calls.copy, [['11', 'ACTIVE', { adset_id: '22' }]]);
    assert.deepEqual(d.calls.post, [['99', { name: 'RT | V3-2' }]]);
});

test('defaults to the source ad set and "Copy of" name', async () => {
    const d = deps();
    const r = await duplicateAd({ adId: '11', status: 'PAUSED', confirm: true }, d);
    assert.equal(r.destination_adset.id, '21');
    assert.deepEqual(d.calls.copy[0][2], { adset_id: '21' });
    assert.equal(d.calls.post[0][1].name, 'Copy of Myopia V3-2');
    assert.equal(d.calls.get.length, 1); // no second lookup for the same ad set
});

test('warns on cross-campaign copy and on ACTIVE copy into a paused ad set', async () => {
    const d = deps({ metaGet: async id => id === '11' ? SRC_AD : { ...DEST, effective_status: 'PAUSED', campaign: { id: '32', name: 'Other' } } });
    const r = await duplicateAd({ adId: '11', destinationAdsetId: '22', status: 'ACTIVE', confirm: false }, d);
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings[0], /different campaign/);
    assert.match(r.warnings[1], /PAUSED/);
});

test('rename failure after copy is reported as partial with the new ID', async () => {
    const d = deps({ metaPost: async () => { throw new Error('rate limited'); } });
    const r = await duplicateAd({ adId: '11', destinationAdsetId: '22', status: 'PAUSED', confirm: true }, d);
    assert.equal(r.success, false);
    assert.equal(r.partial, true);
    assert.equal(r.new_id, '99');
    assert.match(r.rename_error, /rename failed/);
});

test('rejects a lookup that returns a different object', async () => {
    const d = deps({ metaGet: async id => id === '11' ? SRC_AD : { id: '77' } });
    const r = await duplicateAd({ adId: '11', destinationAdsetId: '22', status: 'PAUSED', confirm: true }, d);
    assert.match(r.error, /Destination ad set lookup/);
    assert.equal(d.calls.copy.length, 0);
});

test('ownership checks both the ad and the destination ad set', async () => {
    const base = { metaAccounts: { act_a: { name: 'A' } }, resolveAccount: () => ({ match: ['act_a', { name: 'A' }] }) };
    const args = { account_name: 'A', action: 'duplicate', level: 'ad', ad_id: '11', destination_adset_id: '22', confirm: true };
    const ok = await validateOwnership('manage_meta', args, { ...base, metaGet: async id => ({ id, account_id: 'act_a' }) });
    assert.equal(ok.ok, true);
    for (const foreign of ['11', '22']) {
        const r = await validateOwnership('manage_meta', { ...args, confirm: false },
            { ...base, metaGet: async id => ({ id, account_id: id === foreign ? 'act_b' : 'act_a' }) });
        assert.equal(r.ok, false);
        assert.equal(r.code, 'TARGET_ACCOUNT_MISMATCH');
    }
});

// ── integration through the MCP handler ──────────────────────────────────────

const root = path.resolve(__dirname, '..');
const serverFilename = path.join(root, 'server.js');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaycomm-meta-ad-copy-'));
Object.assign(process.env, {
    MCP_TEST: '1', DIGEST_ENABLED: '0', ARCHIVE_ENABLED: '0',
    META_ACCESS_TOKEN: 'synthetic-meta-token',
    WRITE_LOG_FILE: path.join(tempDir, 'write-log.jsonl'),
    WRITE_STATE_DIR: path.join(tempDir, 'write-state'),
});
delete process.env.PORT;
delete process.env.ACCOUNTS_GITHUB_TOKEN;

const accounts = { google: {}, meta: { act_syn: { name: 'Synthetic Eyecare', budget: 700 } } };
const calls = [];
const json = (payload, status = 200) => ({ ok: status < 300, status, headers: { get: () => 'application/json' }, json: async () => payload });
global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : null;
    const params = Object.fromEntries(url.searchParams);
    calls.push({ method, path: url.pathname, params, body });
    const id = url.pathname.split('/').filter(Boolean)[1];
    if (method === 'GET') {
        const owner = id === '666' ? 'act_other' : 'act_syn';
        if (params.fields === 'id,account_id') return json({ id, account_id: owner });
        if (id === '11') return json(SRC_AD);
        if (id === '22') return json(DEST);
        return json({ id });
    }
    if (url.pathname.endsWith('/copies')) return json({ copied_ad_id: '99' });
    return json({ success: true });
};

const fakeFs = {
    ...fs,
    readFileSync(file, ...args) {
        if (String(file) === path.join(root, 'accounts.json')) return JSON.stringify(accounts);
        return fs.readFileSync(file, ...args);
    },
    writeFileSync(file, data, ...args) {
        if (String(file) === path.join(root, 'accounts.json')) return;
        return fs.writeFileSync(file, data, ...args);
    },
};
const serverModule = new Module(serverFilename, module);
serverModule.filename = serverFilename;
serverModule.paths = Module._nodeModulePaths(root);
const originalRequire = serverModule.require.bind(serverModule);
serverModule.require = name => (name === 'fs' ? fakeFs : originalRequire(name));
serverModule._compile(fs.readFileSync(serverFilename, 'utf8'), serverFilename);
const callHandler = serverModule.exports.makeServer()._requestHandlers.get('tools/call');
async function invoke(name, args) {
    const wire = await callHandler({ method: 'tools/call', params: { name, arguments: args } }, {});
    return JSON.parse(wire.content[0].text);
}
const posts = () => calls.filter(c => c.method === 'POST');
const base = { account_name: 'Synthetic Eyecare', action: 'duplicate', level: 'ad', ad_id: '11', destination_adset_id: '22', new_name: 'RT | V3-2' };

test('handler: dry run makes no POST', async () => {
    calls.length = 0;
    const r = await invoke('manage_meta', base);
    assert.equal(r.dry_run, true);
    assert.equal(r.destination_adset.name, 'Website RT');
    assert.equal(posts().length, 0);
});

test('handler: non-numeric ad_id is rejected by the schema', async () => {
    const r = await invoke('manage_meta', { ...base, ad_id: 'Myopia' });
    assert.equal(r._meta.status, 'error');
    assert.equal(r._meta.errors[0].code, 'INVALID_ARGUMENT');
});

test('handler: destination ad set from another account is refused before any write', async () => {
    calls.length = 0;
    const r = await invoke('manage_meta', { ...base, destination_adset_id: '666', confirm: true, idempotency_key: 'ad-copy-foreign' });
    assert.equal(r._meta.errors[0].code, 'TARGET_ACCOUNT_MISMATCH');
    assert.equal(posts().length, 0);
});

test('handler: confirmed copy posts /copies with adset_id then renames; retry is blocked', async () => {
    calls.length = 0;
    const args = { ...base, status: 'ACTIVE', confirm: true, idempotency_key: 'ad-copy-v3-2' };
    const r = await invoke('manage_meta', args);
    assert.equal(r.success, true);
    assert.equal(r.new_id, '99');
    const [copy, rename] = posts();
    assert.ok(copy.path.endsWith('/11/copies'));
    assert.equal(copy.body.adset_id, '22');
    assert.equal(copy.body.status_option, 'ACTIVE');
    assert.ok(rename.path.endsWith('/99'));
    assert.equal(rename.body.name, 'RT | V3-2');
    const retry = await invoke('manage_meta', args);
    assert.equal(retry._meta.errors[0].code, 'DUPLICATE_WRITE_BLOCKED');
    assert.equal(posts().length, 2);
});
