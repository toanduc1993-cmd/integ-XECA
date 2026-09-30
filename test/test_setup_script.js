const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {mergeGrants, parseArgs, run} = require('../scripts/setup-xeca');

describe('setup-xeca script', () => {
    it('should merge permission CSV without duplicates and keep existing order', () => {
        assert.equal(mergeGrants('a,b', ['b', 'c']), 'a,b,c');
        assert.equal(mergeGrants('', ['x']), 'x');
        assert.equal(mergeGrants(null, ['x', 'x']), 'x');
    });

    it('should default to dry-run with standard codes', () => {
        const o = parseArgs(['--hn', 'HN']);
        assert.equal(o.apply, false);
        assert.equal(o.snCode, 'XECA_SN');
        assert.equal(o.svcUser, 'svc-xeca');
        assert.deepEqual(o.opsRoles, []);
    });

    it('should stop before any write when migration is missing or --hn absent', async () => {
        const writes = [];
        const client = {query: async (sql) => {
            if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(sql);
            if (/to_regclass\('pgmigrations'\)/.test(sql)) return {rows: [{t: null}]};
            if (/to_regclass\('xeca_link'\)/.test(sql)) return {rows: [{t: null}]};
            if (/to_regclass\('xeca_lot_proposal_event_line_uniq'\)/.test(sql)) return {rows: [{t: null}]};
            return {rows: []};
        }};
        const r = await run(client, parseArgs(['--apply']), {modules: []});
        assert.ok(r.errors.some(e => /--hn/.test(e)));
        assert.ok(r.errors.some(e => /migration/.test(e) && /db --sync --module integ-xeca/.test(e)));
        assert.ok(r.warnings.some(w => /config.modules/.test(w)));
        assert.equal(writes.length, 0);
    });
});
