const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {mergeGrants, parseArgs, run, SVC_GRANTS} = require('../scripts/setup-xeca');

/** Client giả: DB đã có bảng, kho HN/HCM, kho trung chuyển XECA_SN, hub XECA_SN + XECA_VM, tài khoản svc-xeca. */
function fakeDb({hubPartner = 'Sao Nghệ', newSn = false, hubLocation = 200, providerSetting = null} = {}){
    const writes = [];
    const WH = {
        HN: {id: 10, code: 'HN', name: 'Kho tổng HN', type: 'warehouse'},
        HCM: {id: 11, code: 'HCM', name: 'Kho HCM', type: 'warehouse'},
        XECA_SN: {id: 20, code: 'XECA_SN', name: 'Kho Sao Nghệ', type: 'warehouse'},
    };
    const routes = [
        [/to_regclass\('pgmigrations'\)/, () => [{t: 'pgmigrations'}]],
        [/FROM pgmigrations/, () => [{}]],
        [/to_regclass\('xeca_link'\)/, () => [{t: 'xeca_link'}]],
        [/to_regclass\('xeca_lot_proposal_event_line_uniq'\)/, () => [{t: 'x'}]],
        [/to_regclass\('xeca_hub'\)/, () => [{ok: true}]],
        [/FROM wh_storer WHERE/, () => [{id: 1, name: 'BTCOM'}]],
        [/FROM wh_warehouse WHERE code/, p => (WH[p[0]] && !(newSn && p[0] === 'XECA_SN') ? [WH[p[0]]] : [])],
        [/FROM wh_location WHERE code/, () => (newSn ? [] : [{id: 200, name: 'XECA_SN-01', warehouse: 20}])],
        [/FROM tp_carrier/, () => [{id: 1, name: 'XECA Kho vận'}]],
        [/FROM role WHERE name/, () => [{id: 5, granted: SVC_GRANTS.join(',')}]],
        [/FROM account WHERE username/, () => [{id: 7, party_id: 70, admin: false, active: true}]],
        [/FROM account_role/, () => [{}]],
        [/FROM xeca_hub h JOIN wh_warehouse/, () => [WH.XECA_SN, {id: 30, code: 'XECA_VM', name: 'Kho Văn Minh'}]],
        [/FROM wh_warehouse_user/, () => []],
        [/FROM wh_storer_user/, () => [{}]],
        [/FROM xeca_hub WHERE warehouse/, p => {
            // Postgres từ chối chữ trong cột INTEGER — tái hiện lỗi "(mới)" khi dry-run.
            if (typeof p[0] !== 'number') throw new Error(`invalid input syntax for type integer: "${p[0]}"`);
            return [{id: 'h1', receive_location: hubLocation, partner: hubPartner}];
        }],
        [/FROM res_setting WHERE id = 'integ.xeca.provider'/, () => (providerSetting ? [{_value: providerSetting}] : [])],
        [/FROM res_setting/, () => []],
        [/SELECT 1 FROM sys_service_provider/, p => (p[0] === 'xecakv' ? [{}] : [])],
        [/FROM sys_service_provider/, p => (p[0] === 'xecakv' || p[0] === 'xeca-khovan' ? [{provider_class: 'xeca-khovan'}] : [])],
    ];
    const client = {query: async (sql, params) => {
        if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)){
            writes.push({sql, params});
            return {rows: []};
        }
        const r = routes.find(([re]) => re.test(sql));
        return {rows: r ? r[1](params || []) : []};
    }};
    return {client, writes};
}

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
        assert.deepEqual(o.hn, ['HN']);
        assert.equal(o.partner, 'Sao Nghệ');
    });

    it('should accept --hn many times without duplicates', () => {
        assert.deepEqual(parseArgs(['--hn', 'HN', '--hn', 'HCM', '--hn', 'HN']).hn, ['HN', 'HCM']);
    });

    it('should grant svc-xeca on every source warehouse and every existing hub warehouse', async () => {
        const {client, writes} = fakeDb();
        const r = await run(client, parseArgs(['--hn', 'HN', '--hn', 'HCM', '--apply']), {modules: ['integ-xeca']});
        assert.deepEqual(r.errors, []);
        const granted = writes.filter(w => /INSERT INTO wh_warehouse_user/.test(w.sql)).map(w => w.params[0]);
        assert.deepEqual(granted, [10, 11, 20, 30]);
        assert.ok(writes.filter(w => /INSERT INTO wh_warehouse_user/.test(w.sql)).every(w => w.params[1] === 70 && w.params[2] === 5));
    });

    it('should not write anything in dry-run', async () => {
        const {client, writes} = fakeDb();
        const r = await run(client, parseArgs(['--hn', 'HN']), {modules: ['integ-xeca']});
        assert.deepEqual(r.errors, []);
        assert.equal(writes.length, 0);
        assert.ok(r.plan.some(p => p.step === 'Gán kho Kho Văn Minh' && p.status === 'create'));
    });

    it('should dry-run without querying by placeholder id when the transit warehouse does not exist yet', async () => {
        const {client, writes} = fakeDb({newSn: true});
        const r = await run(client, parseArgs(['--hn', 'HN']), {modules: ['integ-xeca']});
        assert.deepEqual(r.errors, []);
        assert.equal(writes.length, 0);
        assert.ok(r.plan.some(p => p.step === 'Kho trung chuyển' && p.status === 'create'));
        assert.ok(r.plan.some(p => p.step === 'Hub XECA' && p.status === 'create'));
    });

    it('should reject an unknown source warehouse code', async () => {
        const {client, writes} = fakeDb();
        const r = await run(client, parseArgs(['--hn', 'HN', '--hn', 'KHONGCO', '--apply']), {modules: ['integ-xeca']});
        assert.ok(r.errors.some(e => /KHONGCO/.test(e)));
        assert.equal(writes.length, 0);
    });

    it('should warn but NOT change the partner of an existing hub', async () => {
        const {client, writes} = fakeDb({hubPartner: 'Sao Nghệ'});
        const r = await run(client, parseArgs(['--hn', 'HN', '--partner', 'Văn Minh', '--apply']), {modules: ['integ-xeca']});
        assert.ok(r.warnings.some(w => /Sao Nghệ/.test(w) && /Văn Minh/.test(w)));
        assert.equal(writes.filter(w => /xeca_hub/.test(w.sql)).length, 0);
    });

    it('should keep the configured provider id instead of overwriting it with the default', async () => {
        const {client, writes} = fakeDb({providerSetting: 'xecakv'});
        const r = await run(client, parseArgs(['--hn', 'HN', '--apply']), {modules: ['integ-xeca']});
        assert.deepEqual(r.errors, []);
        const providerWrites = writes.filter(w => /res_setting/.test(w.sql) && w.params.includes('integ.xeca.provider'));
        assert.ok(providerWrites.every(w => w.params.includes('xecakv')));
        assert.ok(!writes.some(w => /res_setting/.test(w.sql) && w.params.includes('xeca-khovan')));
        assert.ok(r.next.some(n => /\/integ\/xeca\/xecakv\/events/.test(n)));
    });

    it('should use --provider-id when given explicitly', async () => {
        const {client, writes} = fakeDb({providerSetting: 'xecakv'});
        await run(client, parseArgs(['--hn', 'HN', '--provider-id', 'xeca-khovan', '--apply']), {modules: ['integ-xeca']});
        assert.ok(writes.some(w => /res_setting/.test(w.sql) && w.params.includes('xeca-khovan')));
    });

    it('should warn but NOT change the receive location of an existing hub', async () => {
        const {client, writes} = fakeDb({hubLocation: 154});
        const r = await run(client, parseArgs(['--hn', 'HN', '--apply']), {modules: ['integ-xeca']});
        assert.ok(r.warnings.some(w => /#154/.test(w) && /XECA_SN-01/.test(w)));
        assert.equal(writes.filter(w => /xeca_hub/.test(w.sql)).length, 0);
    });

    it('should fill created_at/updated_at in every INSERT (old DBs have NOT NULL without DEFAULT)', async () => {
        const writes = [];
        const client = {query: async (sql) => {
            if (/^\s*INSERT/i.test(sql)){
                writes.push(sql);
                return {rows: [{id: 900 + writes.length, party_id: 950, name: 'x'}]};
            }
            if (/to_regclass\('pgmigrations'\)/.test(sql)) return {rows: [{t: 'pgmigrations'}]};
            if (/FROM pgmigrations/.test(sql)) return {rows: [{}]};
            if (/to_regclass/.test(sql)) return {rows: [{t: 'x', ok: true}]};
            if (/FROM wh_storer WHERE/.test(sql)) return {rows: [{id: 1, name: 'BTCOM'}]};
            if (/FROM wh_warehouse WHERE code = \$1/.test(sql) && !/XECA/.test(sql)) return {rows: []};
            return {rows: []};
        }};
        // Kho nguồn có, mọi thứ khác chưa có -> script phải INSERT đủ loại bản ghi.
        const orig = client.query;
        client.query = async (sql, params) => (/FROM wh_warehouse WHERE code/.test(sql) && params[0] === 'HN'
            ? {rows: [{id: 10, code: 'HN', name: 'HN', type: 'warehouse'}]} : orig(sql, params));
        const r = await run(client, parseArgs(['--hn', 'HN', '--apply']), {modules: ['integ-xeca'], newPassword: () => 'x', hash: async () => 'h'});
        assert.deepEqual(r.errors, []);
        const tables = writes.map(sql => sql.match(/INSERT INTO (\w+)/)[1]);
        for (const t of ['wh_warehouse', 'wh_location', 'tp_carrier', 'role', 'res_party', 'account', 'account_role',
            'wh_warehouse_user', 'wh_storer_user', 'res_setting', 'xeca_hub']){
            assert.ok(tables.includes(t), `thiếu INSERT ${t}`);
        }
        for (const sql of writes) assert.match(sql, /created_at, updated_at\)/, sql.split('\n')[0]);
    });

    it('should name the XECA role for the Lilog ingest account in next steps', async () => {
        const {client} = fakeDb();
        const r = await run(client, parseArgs(['--hn', 'HN']), {modules: ['integ-xeca']});
        assert.ok(r.next.some(n => /XECA - Lilog BTCOM/.test(n) && /kv_b01_ingest/.test(n)));
    });

    it('should stop before any write when migration is missing or --hn absent', async () => {
        const writes = [];
        const client = {query: async (sql) => {
            if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(sql);
            if (/to_regclass\('pgmigrations'\)/.test(sql)) return {rows: [{t: null}]};
            if (/to_regclass\('xeca_link'\)/.test(sql)) return {rows: [{t: null}]};
            if (/to_regclass\('xeca_lot_proposal_event_line_uniq'\)/.test(sql)) return {rows: [{t: null}]};
            if (/to_regclass\('xeca_hub'\)/.test(sql)) return {rows: [{ok: false}]};
            return {rows: []};
        }};
        const r = await run(client, parseArgs(['--apply']), {modules: []});
        assert.ok(r.errors.some(e => /--hn/.test(e)));
        assert.ok(r.errors.some(e => /migration/.test(e) && /db --sync --module integ-xeca/.test(e)));
        assert.ok(r.warnings.some(w => /config.modules/.test(w)));
        assert.equal(writes.length, 0);
    });

    it('should accept the module listed as package @liberico-ai/integ-xeca or as integ-xeca', async () => {
        const client = {query: async () => ({rows: [{t: null, ok: false}]})};
        for (const entry of ['@liberico-ai/integ-xeca', 'integ-xeca']){
            const r = await run(client, parseArgs([]), {modules: ['transport', entry]});
            assert.ok(!r.warnings.some(w => /config.modules/.test(w)), entry);
        }
        const r = await run(client, parseArgs([]), {modules: ['@liberico-ai/other']});
        assert.ok(r.warnings.some(w => /config.modules chưa có '@liberico-ai\/integ-xeca'/.test(w)));
    });

    it('should read the Lilog config from --config, default ./config', () => {
        assert.equal(parseArgs([]).config, 'config');
        assert.equal(parseArgs(['--config', '/srv/lilog/config']).config, '/srv/lilog/config');
    });
});
