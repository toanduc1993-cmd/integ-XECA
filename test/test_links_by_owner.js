/**
 * YCBS-03 đợt 3, việc nhỏ (mục 19) — "Vận đơn gửi XECA" theo chủ hàng được gán (models/xeca.link.js _ownerScope, owners; views/links.pug).
 * Thiết lập integ.xeca.links_by_owner mặc định tắt: câu truy vấn, tham số và màn hình như 2.1.1.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const XecaLink = require('../models/xeca.link');

function model(on, mine = [{id: 3, code: 'BTCOM', name: 'BTCOM'}, {id: 7, code: 'VM', name: 'Văn Minh'}]){
    const calls = [];
    const m = Object.create(XecaLink.prototype);
    m.pool = {query: async (sql, params) => {
        calls.push({sql, params});
        if (/FROM res_setting/.test(sql)) return {rowCount: 1, rows: [{_value: params[0] === 'integ.xeca.links_by_owner' ? String(on) : 'false'}]};
        return {rowCount: 0, rows: /count\(\*\)::int AS n FROM xeca_link k LEFT/.test(sql) ? [{n: 0}] : []};
    }};
    m.db = {getModel: name => { assert.equal(name, 'wh.storer.user'); return {mine: async () => mine}; }};
    m.context = {};
    return {m, calls: () => calls.filter(c => !/res_setting/.test(c.sql))};
}

describe('Việc nhỏ — Vận đơn gửi XECA theo chủ hàng', () => {
    it('tắt (mặc định): không lọc chủ hàng — câu truy vấn và tham số như 2.1.1, ô lọc không hiện', async () => {
        const {m, calls} = model(false);
        await m.list_tab({tab: 'confirmed', filter: '1', owner: '3'});
        await m.tab_counts({filter: '1', owner: '3'});
        for (const c of calls()) assert.doesNotMatch(c.sql, /o\.owner/);
        assert.deepEqual(calls()[0].params.slice(-1), [1]);
        assert.deepEqual(await m.owners(), {enabled: false, owners: []});
    });

    it('bật: chỉ vận đơn của chủ hàng được gán (danh sách, số đếm thẻ, số báo thiếu chờ duyệt)', async () => {
        const {m, calls} = model(true);
        await m.list_tab({tab: 'confirmed', filter: '2'});
        await m.tab_counts({filter: '2'});
        const [list, counts, pending] = calls();
        assert.match(list.sql, /AND k\.leg = \$2 AND o\.owner = ANY\(\$3::int\[\]\)/);
        assert.deepEqual(list.params.slice(1), [2, [3, 7]]);
        assert.match(counts.sql, /AND o\.owner = ANY\(\$2::int\[\]\)/);
        assert.match(pending.sql, /LEFT JOIN tp_order o ON o\.id = k\.tp_order[\s\S]*AND o\.owner = ANY\(\$2::int\[\]\)/);
        assert.deepEqual(await m.owners(), {enabled: true, owners: [{id: 3, code: 'BTCOM', name: 'BTCOM'}, {id: 7, code: 'VM', name: 'Văn Minh'}]});
    });

    it('bật, chọn một chủ hàng: chỉ chủ hàng đó; chủ hàng không được gán hoặc người chưa gán chủ hàng nào: danh sách trống', async () => {
        const one = model(true);
        await one.m.list_tab({tab: 'confirmed', owner: '7'});
        assert.deepEqual(one.calls()[0].params.slice(-1), [[7]]);
        const other = model(true);
        await other.m.list_tab({tab: 'confirmed', owner: '99'});
        assert.deepEqual(other.calls()[0].params.slice(-1), [[]]);
        const none = model(true, []);
        await none.m.list_tab({tab: 'confirmed'});
        assert.deepEqual(none.calls()[0].params.slice(-1), [[]]);
    });

    it('quyền: owners như danh sách; trang: ô lọc chỉ khi bật và từ hai chủ hàng, tắt thì gửi đúng tham số cũ', () => {
        const m = Object.create(XecaLink.prototype);
        assert.equal(m.permissions().owners, m.permissions().list_tab);
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /select\.form-control\.form-control-sm\.mr-2\(v-if="ownerScope\.enabled && ownerScope\.owners\.length > 1"/);
        assert.match(pug, /var a = \{tab: vm\.tab, filter: vm\.filter\}, c = \{filter: vm\.filter\};\n\s+if \(vm\.ownerScope\.enabled\)\{ a\.owner = vm\.owner; c\.owner = vm\.owner; \}/);
    });
});
