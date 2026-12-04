const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {shipOut, returnDiff, sendLotUpdate, lotChanges, reportLines, ShipOutError} = require('../lib/ship-out');
const {LINE_STATUS} = require('../lib/payload');

const lot = (id, location, qty, extra = {}) => Object.assign({id, location, location_name: 'VT' + location, qty_instock: qty}, extra);

/**
 * DB giả cho lib/ship-out.js. state: {link, lines, stock: {product: [tồn FEFO]}, batches: {location: batch}}.
 * ship() giả lập Lilog: xuất một phần thì dòng gốc giữ phần còn lại, phần xuất thành dòng mới (org_line_id = dòng gốc).
 */
function fakeDb(state){
    const calls = [];
    const jobs = [];
    const shipped = [];
    const written = [];
    const received = [];
    const route = (sql, params) => {
        if (sql.startsWith('SELECT * FROM xeca_link')) return state.link ? [state.link] : [];
        if (sql.startsWith('SELECT _value FROM res_setting')) return state.settings && state.settings[params[0]] ? [{_value: state.settings[params[0]]}] : [];
        if (sql.startsWith('SELECT * FROM wh_inventory WHERE')) return [{id: 9, code: 'TRF9', source: 100, owner: 1}];
        if (sql.startsWith('SELECT * FROM wh_inventory_line WHERE inventory')) return state.lines.filter(l => l.inventory === 9);
        if (sql.startsWith('SELECT l.id, l.product')) {
            return params[2].flatMap(p => (state.stock[p] || []).map(r => Object.assign({product: p}, r)));
        }
        if (sql.startsWith('SELECT id, code FROM product')) return params[0].map(id => ({id, code: 'SP' + id}));
        if (sql.startsWith("SELECT id FROM wh_warehouse WHERE type = 'blackhole'")) return [{id: 1}];
        if (sql.startsWith('SELECT code, name FROM wh_warehouse')) return [{code: 'HN', name: 'Kho tổng Hà Nội'}];
        if (sql.startsWith('SELECT id, unit, quantity FROM wh_inventory_line WHERE inventory')) {
            return written[written.length - 1].lines.map((l, i) => ({id: 5000 + i, unit: l.unit, quantity: l.quantity}));
        }
        if (sql.startsWith('UPDATE xeca_link SET shipped_report_no')){
            Object.assign(state.link, {shipped_report_no: params[1], shipped_lines: JSON.parse(params[2])});
        }
        if (sql.startsWith('UPDATE xeca_link SET returned')) state.link.returned = JSON.parse(params[1]);
        if (sql.startsWith('UPDATE xeca_link SET shipped_lines')) state.link.shipped_lines = JSON.parse(params[1]);
        return [];
    };
    const db = {
        calls, jobs, shipped, written, received,
        pool: {query: async (sql, params) => {
            calls.push({sql: sql.trim(), params});
            const rows = route(sql.trim(), params);
            return {rowCount: rows.length, rows};
        }},
        getModel(name){
            if (name === 'product') return {get_base_unit: async () => ({id: 1})};
            if (name === 'wh.inventory') return {
                ship: async (id, lines) => {
                    if (state.shipError) throw new Error(state.shipError);
                    for (const l of lines){
                        shipped.push(l);
                        const cur = state.lines.find(x => x.id === l.id);
                        const batch = (state.batches || {})[l.loc_from] || {};
                        const base = Number(cur.qty_base);
                        if (l._approved < base){
                            cur.qty_base = Math.round((base - l._approved) * 100) / 100;
                            cur.quantity = cur.qty_base;
                            state.lines.push(Object.assign({id: 1000 + state.lines.length, inventory: 9, product: cur.product, unit: cur.unit,
                                status: LINE_STATUS.SHIPPED, qty_base: l._approved, quantity: l._approved, loc_from: l.loc_from, org_line_id: cur.id}, batch));
                        } else {
                            Object.assign(cur, {status: LINE_STATUS.SHIPPED, loc_from: l.loc_from}, batch);
                        }
                    }
                },
                write: async data => { written.push(data); return {id: 700}; },
                receive: async (id, lines) => { received.push({id, lines}); },
            };
            throw new Error('unexpected model ' + name);
        },
    };
    return db;
}
const enqueue = db => async job => { db.jobs.push(job); };
// Đối tác đã xác nhận (YCBS-03 Gói H: chưa xác nhận thì không xuất kho / in tờ khai).
const baseLink = () => ({tp_order: 5, inventory: 9, leg: 1, xeca_request_id: 'r-1', shipped_report_no: 0, xeca_status: 'hn_accepted'});

describe('Xuất kho XECA (b7, SPEC-ycbs01 T8) — FEFO trên cả kho, tách theo vị trí', () => {
    // Hồi quy TRF.2610.0004: hàng không nằm ở vị trí id nhỏ nhất → trước đây "tồn kho không đủ", phiếu xuất dở.
    it('should xuất mỗi dòng tại vị trí đang có hàng và báo XECA lần 1', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20},
            {id: 12, inventory: 9, product: 502, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30},
        ], stock: {501: [lot(901, 1, 100)], 502: [lot(902, 30, 2277.96)]},
        batches: {1: {batch_id: 'A', expired_date: '2027-01-01'}, 30: {batch_id: 'B', expired_date: null}}};
        const db = fakeDb(state);
        const r = await shipOut(db, {}, 5, enqueue(db));
        assert.deepEqual(db.shipped.map(l => [l.id, l._approved, l.loc_from, l.unit]), [[11, 20, 1, 1], [12, 30, 30, 1]]);
        assert.equal(r.report_no, 1);
        assert.deepEqual(r.lines, [
            {source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 20},
            {source_line_id: '12', lot: 'B', expired_date: null, qty: 30},
        ]);
        assert.deepEqual(db.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 1}]);
        assert.equal(state.link.shipped_report_no, 1);
    });

    it('should gom nhiều vị trí theo FEFO; báo XECA gộp các vị trí cùng lô', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30},
        ], stock: {501: [lot(901, 40, 20), lot(902, 41, 15)]},
        batches: {40: {batch_id: 'A', expired_date: '2027-01-01'}, 41: {batch_id: 'A', expired_date: '2027-01-01'}}};
        const db = fakeDb(state);
        const r = await shipOut(db, {}, 5, enqueue(db));
        assert.deepEqual(db.shipped.map(l => [l._approved, l.loc_from]), [[20, 40], [10, 41]]);
        assert.deepEqual(r.lines, [{source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 30}]);
    });

    it('should KHÔNG xuất dòng nào khi một dòng thiếu tồn', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20},
            {id: 12, inventory: 9, product: 502, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30},
        ], stock: {501: [lot(901, 1, 100)], 502: [lot(902, 30, 20), lot(903, 31, 5)]}};
        const db = fakeDb(state);
        await assert.rejects(shipOut(db, {}, 5, enqueue(db)),
            e => e instanceof ShipOutError && e.code === 'STOCK_SHORT' && /SP502: cần 30, tồn khả dụng 25/.test(e.details[0]));
        assert.equal(db.shipped.length, 0, 'không xuất dở');
        assert.equal(db.jobs.length, 0);
    });

    it('should giữ vị trí người dùng đã chọn nếu đủ hàng', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10, loc_from: 41},
        ], stock: {501: [lot(901, 40, 100), lot(902, 41, 10)]}};
        const db = fakeDb(state);
        await shipOut(db, {}, 5, enqueue(db));
        assert.deepEqual(db.shipped.map(l => [l._approved, l.loc_from]), [[10, 41]]);
    });

    it('should xuất nốt phần còn lại khi lần trước xuất dở (bấm lại sau lỗi)', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10},
            {id: 13, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 20, qty_base: 20, org_line_id: 11, batch_id: 'A'},
        ], stock: {501: [lot(901, 40, 100)]}, batches: {40: {batch_id: 'A'}}};
        const db = fakeDb(state);
        const r = await shipOut(db, {}, 5, enqueue(db));
        assert.deepEqual(db.shipped.map(l => [l.id, l._approved]), [[11, 10]]);
        assert.deepEqual(r.lines.map(l => [l.lot, l.qty]), [['A', 30]]);
    });

    it('should refuse when already reported (điều chỉnh qua "Nhập lại phần chênh") or not sent to XECA', async () => {
        const db = fakeDb({link: Object.assign(baseLink(), {shipped_report_no: 1,
            shipped_lines: [{source_line_id: '11', lot: 'A', expired_date: null, qty: 10}]}), lines: []});
        await assert.rejects(shipOut(db, {}, 5, enqueue(db)), e => e.code === 'ALREADY_SHIPPED');
        const db2 = fakeDb({link: Object.assign(baseLink(), {xeca_request_id: null}), lines: []});
        await assert.rejects(shipOut(db2, {}, 5, enqueue(db2)), e => e.code === 'NOT_SENT');
        const db3 = fakeDb({link: Object.assign(baseLink(), {leg: 2}), lines: []});
        await assert.rejects(shipOut(db3, {}, 5, enqueue(db3)), e => e.code === 'LEG');
    });

    // Lỗi LAB 02/11/2026 (KV1-261102-00042): dòng gốc tự trỏ org_line_id = chính nó -> báo 0 dòng, XECA từ chối, không in được tờ khai.
    it('should báo đủ dòng khi dòng gốc tự trỏ org_line_id = chính nó', async () => {
        const state = {link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10, org_line_id: 11},
        ], stock: {501: [lot(901, 40, 100)]}, batches: {40: {batch_id: 'A', expired_date: '2027-01-01'}}};
        const db = fakeDb(state);
        const r = await shipOut(db, {}, 5, enqueue(db));
        assert.deepEqual(r.lines, [{source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 10}]);
        assert.deepEqual(state.link.shipped_lines, r.lines);
    });

    it('should lập lại báo lần 1 từ dòng đã xuất khi lần báo trước không có dòng, không xuất thêm', async () => {
        const state = {link: Object.assign(baseLink(), {shipped_report_no: 1, shipped_lines: []}), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 10, qty_base: 10, org_line_id: 11,
                batch_id: 'A', expired_date: '2027-01-01'},
        ], stock: {}};
        const db = fakeDb(state);
        const r = await shipOut(db, {}, 5, enqueue(db));
        assert.equal(db.shipped.length, 0);
        assert.deepEqual(r.lines.map(l => [l.source_line_id, l.lot, l.qty]), [['11', 'A', 10]]);
        assert.deepEqual(db.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 1}]);
    });

    it('should KHÔNG báo XECA khi phiếu không có dòng đã xuất', async () => {
        const db = fakeDb({link: baseLink(), lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.CANCELED, unit: 3, quantity: 10, qty_base: 10},
        ], stock: {}});
        await assert.rejects(shipOut(db, {}, 5, enqueue(db)), e => e.code === 'NO_LINES');
        assert.equal(db.jobs.length, 0);
    });
});

describe('Nhập lại phần chênh (b7, YCBS-01 §5.3) — báo XECA lần n+1', () => {
    const shippedState = () => ({
        link: Object.assign(baseLink(), {shipped_report_no: 1, shipped_lines: [
            {source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 20},
            {source_line_id: '11', lot: 'B', expired_date: '2027-03-01', qty: 10},
        ]}),
        lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 20, qty_base: 20, loc_from: 40,
                batch_id: 'A', expired_date: '2027-01-01', price: 1000},
            {id: 14, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 10, qty_base: 10, loc_from: 41,
                batch_id: 'B', expired_date: '2027-03-01', org_line_id: 11},
        ],
        stock: {},
    });

    it('should nhập lại đúng vị trí, giữ lô / HSD gốc, ghi nhận ngay và báo số đã xuất thực', async () => {
        const state = shippedState();
        const db = fakeDb(state);
        const r = await returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'B', qty: 3}], enqueue(db));
        assert.equal(db.written.length, 1);
        const rec = db.written[0];
        assert.equal(rec.destination, 100, 'về kho tổng');
        assert.equal(rec.reference, 'XECA-NL-5-2');
        assert.deepEqual(rec.lines.map(l => [l.product, l.quantity, l.location, l.batch_id, l.expired_date]), [[501, 3, 41, 'B', '2027-03-01']]);
        assert.equal(db.received.length, 1, 'nhập kho ngay, không để nháp');
        assert.deepEqual(db.received[0].lines.map(l => [l._approved, l.location, l.batch_id]), [[3, 41, 'B']]);
        assert.equal(r.report_no, 2);
        assert.deepEqual(r.lines.map(l => [l.lot, l.qty]), [['A', 20], ['B', 7]]);
        assert.deepEqual(db.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 2}]);
        assert.deepEqual(state.link.returned, {'11:B': 3});
    });

    it('should cộng dồn phần đã nhập lại ở lần sau', async () => {
        const state = shippedState();
        const db = fakeDb(state);
        await returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'B', qty: 3}], enqueue(db));
        const r = await returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'B', qty: 2}], enqueue(db));
        assert.equal(r.report_no, 3);
        assert.deepEqual(r.lines.map(l => [l.lot, l.qty]), [['A', 20], ['B', 5]]);
    });

    it('should reject a quantity above the last report or an unknown lot, without writing anything', async () => {
        const db = fakeDb(shippedState());
        await assert.rejects(returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'A', qty: 21}], enqueue(db)),
            e => e.code === 'VALIDATION' && /\(0, 20\]/.test(e.details[0]));
        await assert.rejects(returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'Z', qty: 1}], enqueue(db)), e => e.code === 'VALIDATION');
        assert.equal(db.written.length, 0);
        assert.equal(db.jobs.length, 0);
    });

    it('should refuse before "Xuất kho XECA"', async () => {
        const db = fakeDb({link: baseLink(), lines: []});
        await assert.rejects(returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'A', qty: 1}], enqueue(db)), e => e.code === 'NOT_SHIPPED');
    });
});

describe('Gửi lại lô / HSD (L4)', () => {
    it('should list expiry changes and lot changes against the last report', () => {
        const before = [
            {source_line_id: '11', lot: 'A', expired_date: null, qty: 20},
            {source_line_id: '12', lot: 'B', expired_date: '2027-01-01', qty: 5},
            {source_line_id: '13', lot: 'C', expired_date: '2027-01-01', qty: 5},
        ];
        const now = [
            {source_line_id: '11', lot: 'A', expired_date: '2027-05-01', qty: 20},
            {source_line_id: '12', lot: 'B2', expired_date: '2027-02-01', qty: 5},
            {source_line_id: '13', lot: 'C', expired_date: '2027-01-01', qty: 5},
        ];
        assert.deepEqual(lotChanges(before, now), [
            {source_line_id: '11', old_lot: 'A', lot: 'A', expired_date: '2027-05-01'},
            {source_line_id: '12', old_lot: 'B', lot: 'B2', expired_date: '2027-02-01'},
        ]);
    });

    it('should send old_lot "" for a line reported without lot', () => {
        assert.deepEqual(lotChanges([{source_line_id: '11', lot: null, expired_date: null}], [{source_line_id: '11', lot: 'A', expired_date: '2027-01-01'}]),
            [{source_line_id: '11', old_lot: '', lot: 'A', expired_date: '2027-01-01'}]);
    });

    it('should enqueue only when something changed and remember the new state', async () => {
        const state = {link: Object.assign(baseLink(), {shipped_report_no: 1, shipped_lines: [{source_line_id: '11', lot: 'A', expired_date: null, qty: 20}]}),
            lines: [{id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, quantity: 20, qty_base: 20, batch_id: 'A', expired_date: '2027-05-01'}]};
        const db = fakeDb(state);
        const r = await sendLotUpdate(db, 5, enqueue(db));
        assert.equal(r.changes.length, 1);
        assert.equal(db.jobs[0].kind, 'lot_updated');
        assert.equal(state.link.shipped_lines[0].expired_date, '2027-05-01');
        const again = await sendLotUpdate(db, 5, enqueue(db));
        assert.equal(again.changes.length, 0);
        assert.equal(db.jobs.length, 1);
    });
});

describe('reportLines', () => {
    it('should convert to the unit of the origin line and skip lines not shipped', () => {
        const groups = [{origin: {id: 11, quantity: 2, qty_base: 24}, lines: [
            {status: LINE_STATUS.SHIPPED, qty_base: 12, batch_id: 7, expired_date: null},
            {status: LINE_STATUS.NEW, qty_base: 12, batch_id: null, expired_date: null},
        ]}];
        assert.deepEqual(reportLines(groups), [{source_line_id: '11', lot: '7', expired_date: null, qty: 1}]);
    });
});

describe('YCBS-03 Gói H — chưa có xác nhận của đối tác thì không xuất kho, không gửi lô, không nhập lại', () => {
    const lines = () => [{id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20}];
    for (const [status, re] of [['waiting_confirm', /^Đối tác chưa xác nhận$/], [null, /^Đối tác chưa xác nhận$/],
        ['rejected', /^Đối tác đã từ chối: Kho không đủ xe/], ['cancelled', /^Đơn XECA đã huỷ$/]]){
        it(`should block "Xuất kho XECA" when xeca_status = ${status} and leave stock untouched`, async () => {
            const state = {link: Object.assign(baseLink(), {xeca_status: status, reject_reason: 'Kho không đủ xe'}), lines: lines(),
                stock: {501: [lot(901, 1, 100)]}};
            const db = fakeDb(state);
            await assert.rejects(shipOut(db, {}, 5, enqueue(db)), e => e instanceof ShipOutError && e.code === 'NOT_CONFIRMED' && re.test([].concat(e.details)[0]));
            assert.equal(db.shipped.length, 0, 'không xuất kho — tồn kho không đổi');
            assert.equal(db.jobs.length, 0, 'không báo XECA');
        });
    }

    it('should allow every status from confirmed until the XECA driver picks up', async () => {
        for (const status of ['confirmed', 'scheduled', 'hn_assigned', 'hn_accepted']){
            const state = {link: Object.assign(baseLink(), {xeca_status: status}), lines: lines(), stock: {501: [lot(901, 1, 100)]},
                batches: {1: {batch_id: 'A'}}};
            const db = fakeDb(state);
            await shipOut(db, {}, 5, enqueue(db));
            assert.equal(db.shipped.length, 1, status);
        }
    });

    it('should block "Gửi lại lô / HSD" and "Nhập lại phần chênh" through the same check', async () => {
        const db = fakeDb({link: Object.assign(baseLink(), {xeca_status: 'waiting_confirm', shipped_report_no: 1}), lines: []});
        await assert.rejects(sendLotUpdate(db, 5, enqueue(db)), e => e.code === 'NOT_CONFIRMED');
        await assert.rejects(returnDiff(db, {}, 5, [{source_line_id: '11', lot: 'A', qty: 1}], enqueue(db)), e => e.code === 'NOT_CONFIRMED');
    });
});

describe('YCBS-03 Gói H — thủ kho chưa được gán kho tổng: câu báo nói rõ kho và cách gán', () => {
    it('should name the warehouse when Lilog refuses for lack of the ship permission, and not report to XECA', async () => {
        const state = {link: baseLink(), lines: [{id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 2, qty_base: 2}],
            stock: {501: [lot(901, 1, 100)]}, shipError: 'Bạn không có quyền Xác nhận ship'};
        const db = fakeDb(state);
        await assert.rejects(shipOut(db, {}, 5, enqueue(db)), e => e instanceof ShipOutError && e.code === 'WAREHOUSE_PERMISSION'
            && /^Bạn không có quyền Xác nhận ship tại kho HN \(Kho tổng Hà Nội\) — nhờ quản trị gán tài khoản vào kho này/.test(e.details[0]));
        assert.equal(db.jobs.length, 0, 'không báo XECA');
        const other = fakeDb(Object.assign({}, state, {link: baseLink(), shipError: 'lỗi khác'}));
        await assert.rejects(shipOut(other, {}, 5, enqueue(other)), e => !(e instanceof ShipOutError) && e.message === 'lỗi khác');
    });
});

describe('YCBS-03 Gói H (bước 4.3, phương án A) — chỉ xuất kho khi tài xế XECA đã nhận việc (thiết lập bật)', () => {
    const lines = () => [{id: 11, inventory: 9, product: 501, unit: 1, status: LINE_STATUS.NEW, qty_base: 3, quantity: 3}];
    const REQUIRE = {'integ.xeca.require_driver_accepted': 'true'};

    it('should refuse before touching stock when the setting is on and no driver accepted yet', async () => {
        const state = {link: Object.assign(baseLink(), {xeca_status: 'hn_assigned', xeca_code: 'KV1-261201-00170'}), lines: lines(),
            stock: {501: [lot(901, 1, 100)]}, settings: REQUIRE};
        const db = fakeDb(state);
        await assert.rejects(shipOut(db, {}, 5, enqueue(db)),
            e => e instanceof ShipOutError && e.code === 'DRIVER_NOT_ACCEPTED' && /^Chờ tài xế XECA nhận việc — .*KV1-261201-00170/.test(e.details[0]));
        assert.deepEqual([db.shipped.length, db.jobs.length], [0, 0]);
        assert.ok(!db.calls.some(c => /FROM wh_inventory_line|UPDATE/.test(c.sql)), 'không đọc / ghi dòng phiếu, không đổi tồn');
    });

    it('should ship once the driver accepted (setting on), and as before when the setting is off', async () => {
        for (const [settings, accepted] of [[REQUIRE, '2026-12-01T05:00:00Z'], [{'integ.xeca.require_driver_accepted': 'false'}, null], [undefined, null]]){
            const state = {link: Object.assign(baseLink(), {driver_accepted_at: accepted}), lines: lines(), stock: {501: [lot(901, 1, 100)]}, settings};
            const db = fakeDb(state);
            const r = await shipOut(db, {}, 5, enqueue(db));
            assert.equal(r.report_no, 1, JSON.stringify(settings));
            assert.equal(db.shipped.length, 1);
        }
    });
});

// Lỗi kiểm thử lab 03/12/2026 số 4: nút "Xuất kho XECA" hiện với đơn chặng 1 đã qua bước nhận hàng (chưa có báo xuất kho có dòng).
describe('Lỗi lab 03/12 số 4 — tài xế XECA đã nhận hàng thì không "Xuất kho XECA" nữa', () => {
    const linkStatus = require('../lib/link-status');
    const PAST = linkStatus.CONFIRMED_STATUSES.filter(s => !linkStatus.SHIP_OUT_STATUSES.includes(s));
    const lines = () => [{id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20}];

    it('should cover every confirmed status after pickup (from "Đang chuyển ra bến")', () => {
        assert.deepEqual(linkStatus.SHIP_OUT_STATUSES, ['confirmed', 'scheduled', 'hn_assigned', 'hn_accepted']);
        assert.ok(PAST.includes('picked_up') && PAST.includes('in_transit') && PAST.includes('closed'));
    });

    for (const status of PAST){
        it(`should refuse when xeca_status = ${status}, before touching stock, and not report to XECA`, async () => {
            // Lần báo trước không có dòng (XECA từ chối) — trường hợp làm hiện lại nút.
            const state = {link: Object.assign(baseLink(), {xeca_status: status, shipped_report_no: 1, shipped_lines: []}), lines: lines(),
                stock: {501: [lot(901, 1, 100)]}};
            const db = fakeDb(state);
            await assert.rejects(shipOut(db, {}, 5, enqueue(db)),
                e => e instanceof ShipOutError && e.code === 'PAST_PICKUP' && /tài xế XECA đã nhận hàng/.test([].concat(e.details)[0]));
            assert.equal(db.shipped.length, 0, 'không xuất kho — tồn kho không đổi');
            assert.equal(db.jobs.length, 0, 'không báo XECA');
            assert.ok(!db.calls.some(c => /^UPDATE/.test(c.sql)), 'không ghi gì');
        });
    }

    it('should not save "Tổng số kiện thực giao" for an order past pickup (model ship_out)', async () => {
        const XecaLink = require('../models/xeca.link');
        const m = Object.create(XecaLink.prototype);
        const state = {link: Object.assign(baseLink(), {xeca_status: 'picked_up'}), lines: lines(), stock: {}, settings: {'integ.xeca.handover_packs_input': 'true'}};
        const db = fakeDb(state);
        m.db = db; m.pool = db.pool; m.context = {};
        m._check_ship = async id => Number(id);
        await assert.rejects(m.ship_out(5, {handover_packs: 3}), /tài xế XECA đã nhận hàng/);
        assert.ok(!db.calls.some(c => /^UPDATE xeca_link SET handover_packs/.test(c.sql)), 'không ghi số kiện');
    });
});
