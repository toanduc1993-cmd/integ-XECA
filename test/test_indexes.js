const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {INDEXES, indexName, indexSql, withIndexes} = require('../lib/indexes');

describe('xeca_* indexes', () => {
    it('should name indexes like node-pg-migrate so the migration does not duplicate them', () => {
        assert.equal(indexName('xeca_link', {columns: ['inventory']}), 'xeca_link_inventory_index');
        assert.equal(indexName('xeca_lot_proposal', {columns: ['status', 'created_at']}), 'xeca_lot_proposal_status_created_at_index');
    });

    it('should keep the UNIQUE index required by the lot proposal ON CONFLICT', () => {
        const u = INDEXES.xeca_lot_proposal.find(i => i.unique);
        assert.deepEqual(u.columns, ['event_id', 'inventory_line', 'line_source']);
        assert.match(indexSql('xeca_lot_proposal', u), /^CREATE UNIQUE INDEX IF NOT EXISTS "xeca_lot_proposal_event_line_uniq"/);
    });

    it('should create indexes after sync() and init(), but not during --dryrun', async () => {
        class Fake {
            constructor(dryrun){ this.tableName = 'xeca_link'; this.db = {dryrun}; this.calls = []; this.pool = {query: async s => this.calls.push(s)}; }
            async sync(){ this.calls.push('base-sync'); }
            async init(){ this.calls.push('base-init'); }
        }
        withIndexes(Fake);
        const a = new Fake(false); await a.sync();
        assert.deepEqual(a.calls.slice(0, 1), ['base-sync']);
        assert.equal(a.calls.filter(c => /CREATE INDEX IF NOT EXISTS/.test(c)).length, INDEXES.xeca_link.length);
        const b = new Fake(true); await b.sync();
        assert.deepEqual(b.calls, ['base-sync']);
        const c = new Fake(false); await c.init();
        assert.equal(c.calls.length, 1 + INDEXES.xeca_link.length);
    });
});
