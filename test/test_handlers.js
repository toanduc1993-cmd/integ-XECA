const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {handleEvent, Handler, distribute, sumByLine, EventError, TP} = require('../lib/handlers');
const {LINE_STATUS} = require('../lib/payload');

const EID = '5b1f0c7e-8d8e-4a53-9c1e-2f6a3b9d0a11';
function env(type, payload){
    return {event_type: type, event_id: EID, timestamp: '2026-10-01T08:00:00Z', source: 'xeca-khovan', version: 'v1',
        payload: Object.assign({source_id: '5', leg: 1, step: 7, seq: 1}, payload)};
}
/** DB giả: trả theo tiền tố câu SQL. */
function fakeDb(routes){
    const calls = [];
    return {calls, pool: {query: async (sql, params) => {
        calls.push({sql, params});
        for (const [prefix, fn] of routes){
            if (sql.trim().startsWith(prefix)){
                const rows = typeof fn === 'function' ? fn(params) : fn;
                return {rowCount: rows.length, rows};
            }
        }
        return {rowCount: 0, rows: []};
    }}};
}

describe('XECA event — kiểm tra envelope, trùng, thứ tự', () => {
    it('should reject malformed envelopes with 400', async () => {
        await assert.rejects(handleEvent(fakeDb([]), {event_type: 'x'}), e => e instanceof EventError && e.http === 400);
        await assert.rejects(handleEvent(fakeDb([]), Object.assign(env('transport_request.accepted'), {source: 'hacker'})), e => e.http === 400);
    });

    it('should ignore an event_id already processed', async () => {
        const db = fakeDb([['SELECT status FROM xeca_event_inbox', [{status: 'done'}]]]);
        assert.deepEqual(await handleEvent(db, env('transport_request.accepted')), {status: 'duplicate'});
    });

    it('should return 404 for an order never sent to XECA', async () => {
        await assert.rejects(handleEvent(fakeDb([]), env('transport_request.accepted')), e => e.code === 'UNKNOWN_ORDER' && e.http === 404);
    });

    it('should treat old seq as duplicate and a gap as 409 (XECA retries later)', async () => {
        const link = [{tp_order: 5, inventory: 9, leg: 1, last_seq: 3}];
        const db = fakeDb([['SELECT * FROM xeca_link', link]]);
        assert.deepEqual(await handleEvent(db, env('transport_request.accepted', {seq: 2})), {status: 'duplicate'});
        await assert.rejects(handleEvent(db, env('transport_request.accepted', {seq: 5})), e => e.code === 'OUT_OF_ORDER' && e.http === 409);
    });
});

describe('XECA event — tính toán số lượng', () => {
    it('should sum per inventory line across lots', () => {
        const m = sumByLine({lines: [{source_line_id: '11:501', qty: 3}, {source_line_id: '11:502', qty: 1}, {source_line_id: '12', qty: 5}]});
        assert.deepEqual([...m.entries()], [[11, 4], [12, 5]]);
    });

    it('should fill shipped lot lines in order and leave the shortage unreceived', () => {
        const parts = distribute(35, [{id: 1, quantity: 30}, {id: 2, quantity: 10}]);
        assert.deepEqual(parts.map(p => [p.line.id, p.qty]), [[1, 30], [2, 5]]);
        assert.deepEqual(distribute(0, [{id: 1, quantity: 30}]), []);
    });
});

/** Handler với phụ thuộc giả (không gọi init()). Đơn vị trong test: hệ số 1 (số theo dòng = số cơ bản). */
function makeHandler(type, payload, state){
    const db = fakeDb([
        ['SELECT * FROM wh_inventory WHERE', [{id: 9, source: 100, owner: 1, code: 'PCK9'}]],
        ['SELECT * FROM wh_inventory_line WHERE id', p => state.lines.filter(l => l.id === p[0])],
        ['WITH RECURSIVE', p => state.lines.filter(l => l.id === p[0] || l.org === p[0])],
        ['SELECT status FROM tp_order', () => [{status: state.order}]],
        ['SELECT id FROM wh_location', [{id: 55}]],
        ['SELECT id, code FROM product', p => p[0].map(id => ({id, code: 'SP' + id}))],
        ['SELECT count(*)::int n', [{n: 0}]],
    ]);
    const h = new Handler(db, env(type, payload), {tp_order: 5, inventory: 9, leg: 1});
    h.user = {username: 'svc-xeca'};
    h.shippedLines = [];
    h.transitions = [];
    // Giả lập ship() của Lilog: xuất một phần thì dòng gốc giữ phần còn lại, phần xuất thành dòng mới (org = dòng gốc).
    h.Inv = {ship: async (id, lines) => {
        for (const l of lines){
            h.shippedLines.push(l);
            const cur = state.lines.find(x => x.id === l.id);
            const base = Number(cur.qty_base ?? cur.quantity);
            if (cur.status !== LINE_STATUS.PROPOSAL && l._approved < base){
                cur.qty_base = Math.round((base - l._approved) * 100) / 100;
                cur.quantity = cur.qty_base;
                state.lines.push({id: 1000 + state.lines.length, inventory: 9, product: cur.product, status: LINE_STATUS.SHIPPED,
                    qty_base: l._approved, quantity: l._approved, loc_from: l.loc_from, org: cur.id});
            } else {
                cur.status = LINE_STATUS.SHIPPED;
                cur.loc_from = l.loc_from;
            }
        }
    }};
    h.TpOrder = {_update_status: async (id, pre, target) => { h.transitions.push([pre, target]); state.order = target; }};
    h.toBase = async (unit, qty) => Number(qty);
    h.baseUnit = async () => 1;
    h.stockByProduct = async () => new Map(Object.entries(state.stock || {}).map(([k, v]) => [Number(k), v.map(r => Object.assign({}, r))]));
    h.history = async (action, info) => { h.historyInfo = info; };
    h.notify = async msg => { h.notified = msg; };
    return h;
}

describe('XECA event b7 picked_up (chặng 1) — FEFO trên cả kho, tách theo vị trí', () => {
    const lot = (id, location, qty, extra = {}) => Object.assign({id, location, location_name: 'VT' + location, qty_instock: qty}, extra);

    // Hồi quy TRF.2610.0004: dòng 2 chưa có vị trí, hàng không nằm ở vị trí id nhỏ nhất ("Tạm") → trước đây "tồn kho không đủ",
    // phiếu xuất dở 1/2 dòng. Giờ chọn đúng vị trí đang có hàng.
    it('should xuất mỗi dòng tại vị trí đang có hàng, không phải vị trí đầu tiên của kho', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20, loc_from: null},
            {id: 12, inventory: 9, product: 502, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30, loc_from: null},
        ], stock: {501: [lot(901, 1, 100)], 502: [lot(902, 30, 2277.96)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 20}, {source_line_id: '12', qty: 30}]}, state);
        await h.picked_up();
        assert.deepEqual(h.shippedLines.map(l => [l.id, l._approved, l.loc_from, l.unit]), [[11, 20, 1, 1], [12, 30, 30, 1]]);
        assert.deepEqual(h.transitions, [[TP.READY, TP.PICKED]]);
        assert.equal(h.notified, undefined);
    });

    it('should gom nhiều vị trí theo FEFO khi một vị trí không đủ', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30, loc_from: null},
        ], stock: {501: [lot(901, 40, 20), lot(902, 41, 15), lot(903, 40, 50)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 30}]}, state);
        await h.picked_up();
        assert.deepEqual(h.shippedLines.map(l => [l.id, l._approved, l.loc_from]), [[11, 20, 40], [11, 10, 41]],
            'lô 901 (vị trí 40) hết trước, phần còn lại lấy lô kế tiếp theo FEFO ở vị trí 41');
        assert.equal(state.lines.find(l => l.id === 11).status, LINE_STATUS.SHIPPED, 'lần cuối xuất đúng phần còn lại → dòng gốc Đã xuất');
    });

    it('should KHÔNG xuất dòng nào khi một dòng thiếu tồn, báo tồn từng vị trí', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 20, qty_base: 20},
            {id: 12, inventory: 9, product: 502, status: LINE_STATUS.NEW, unit: 3, quantity: 30, qty_base: 30},
        ], stock: {501: [lot(901, 1, 100)], 502: [lot(902, 30, 20), lot(903, 31, 5)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 20}, {source_line_id: '12', qty: 30}]}, state);
        await assert.rejects(h.picked_up(), e => e.code === 'STOCK_SHORT' && e.http === 409 &&
            /SP502 \(dòng 12\): cần 30, tồn khả dụng kho nguồn 25 — VT30: 20, VT31: 5/.test(e.details[0]));
        assert.equal(h.shippedLines.length, 0, 'không xuất dở');
        assert.deepEqual(h.transitions, []);
    });

    it('should giữ vị trí người dùng đã chọn nếu đủ hàng', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10, loc_from: 41},
        ], stock: {501: [lot(901, 40, 100), lot(902, 41, 10)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 10}]}, state);
        await h.picked_up();
        assert.deepEqual(h.shippedLines.map(l => [l._approved, l.loc_from]), [[10, 41]]);
    });

    it('should xuất số thực nhận khi nhận thiếu và báo BTCOM', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10},
        ], stock: {501: [lot(901, 40, 100)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 9}]}, state);
        await h.picked_up();
        assert.deepEqual(h.shippedLines.map(l => [l._approved, l.loc_from]), [[9, 40]]);
        assert.match(h.notified, /THIẾU 1 dòng/);
        assert.deepEqual(h.historyInfo.shortages, [{line: 11, planned_base: 10, picked_base: 9}]);
    });

    it('should xuất nốt phần còn lại khi lần trước xuất dở (gửi lại sau lỗi)', async () => {
        const state = {order: TP.READY, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.NEW, unit: 3, quantity: 10, qty_base: 10},
            {id: 13, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 1, quantity: 20, qty_base: 20, org: 11},
        ], stock: {501: [lot(901, 40, 100)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 30}]}, state);
        await h.picked_up();
        assert.deepEqual(h.shippedLines.map(l => [l.id, l._approved]), [[11, 10]]);
    });

    it('should not ship again when the event is replayed', async () => {
        const state = {order: TP.PICKED, lines: [
            {id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 39, qty_base: 39},
        ], stock: {501: [lot(901, 40, 100)]}};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 39}]}, state);
        await h.picked_up();
        assert.equal(h.shippedLines.length, 0);
        assert.deepEqual(h.transitions, []);
    });

    it('should refuse a line of another inventory', async () => {
        const state = {order: TP.READY, lines: [{id: 11, inventory: 99, status: LINE_STATUS.NEW, quantity: 1}]};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 1}]}, state);
        await assert.rejects(h.picked_up(), e => e.code === 'LINE_MISMATCH');
    });
});

describe('XECA event b17 shipped (chặng 2)', () => {
    it('should refuse partial shipping of a held line', async () => {
        const state = {order: TP.READY, lines: [{id: 21, inventory: 9, status: LINE_STATUS.PROPOSAL, unit: 3, quantity: 4}]};
        const h = makeHandler('transport_request.shipped', {leg: 2, step: 17, lines: [{source_line_id: '21:501', qty: 3}]}, state);
        h.link.leg = 2;
        await assert.rejects(h.shipped(), e => e.code === 'QTY_MISMATCH');
    });

    it('should ship full held lines summed across lots', async () => {
        const state = {order: TP.READY, lines: [{id: 21, inventory: 9, status: LINE_STATUS.PROPOSAL, unit: 3, quantity: 4, loc_from: 60}]};
        const h = makeHandler('transport_request.shipped', {leg: 2, step: 17, lines: [{source_line_id: '21:501', qty: 3}, {source_line_id: '21:502', qty: 1}]}, state);
        h.link.leg = 2;
        await h.shipped();
        assert.deepEqual(h.shippedLines.map(l => [l.id, l._approved]), [[21, 4]]);
        assert.deepEqual(h.transitions, [[TP.READY, TP.PICKED]]);
    });
});

describe('XECA event — nhật ký inbox và kiểm tra trước khi xuất/nhập kho', () => {
    const link = [{tp_order: 5, inventory: 9, leg: 1, last_seq: 1}];
    const picked = () => env('transport_request.picked_up', {seq: 2, lines: [{source_line_id: '11', qty: 3}]});
    /** Handler giả: tp.order của svc-xeca thấy/không thấy vận đơn; ghi lại lần gọi ship. */
    function stubHandler(t, {visible}){
        const shipped = [];
        t.mock.method(Handler.prototype, 'init', async function(){
            this.user = {username: 'svc-xeca'};
            this.TpOrder = {findById: async id => {
                if (!visible) throw new Error(`Cannot find tp.order with id ${id}`);
                return {id, status: TP.READY};
            }, _update_status: async () => {}};
            this.Inv = {ship: async (id, lines) => shipped.push(lines)};
            this.history = async () => {};
            return this;
        });
        return shipped;
    }
    const sqlOf = db => db.calls.map(c => c.sql.trim().split(/\s+/).slice(0, 4).join(' '));

    // Hồi quy TO.2609.0001: vận đơn không có chủ hàng → trước đây xuất kho xong mới lỗi 500, không để lại dấu vết.
    it('should NOT ship when svc-xeca cannot see the order, and record the error', async t => {
        const shipped = stubHandler(t, {visible: false});
        const db = fakeDb([['SELECT * FROM xeca_link', link]]);
        await assert.rejects(handleEvent(db, picked()), e => e.code === 'ORDER_NOT_VISIBLE' && e.http === 503);
        assert.equal(shipped.length, 0, 'không được xuất kho');
        const failed = db.calls.find(c => /SET status = 'failed'/.test(c.sql));
        assert.ok(failed && /ORDER_NOT_VISIBLE/.test(failed.params[1]));
        const linkErr = db.calls.find(c => /UPDATE xeca_link SET last_error/.test(c.sql));
        assert.match(linkErr.params[1], /^transport_request\.picked_up: ORDER_NOT_VISIBLE/);
        const order = sqlOf(db);
        assert.ok(order.indexOf('INSERT INTO xeca_event_inbox (event_id,') < order.findIndex(s => s.startsWith('UPDATE xeca_event_inbox')),
            'ghi processing trước khi xử lý');
    });

    it('should reprocess a failed event on retry and mark it done', async t => {
        stubHandler(t, {visible: true});
        // Lần trước đã xuất đủ (dòng Đã xuất) — lần này chỉ cần đánh dấu xong, không xuất lại.
        const line = {id: 11, inventory: 9, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 3, qty_base: 3};
        t.mock.method(Handler.prototype, 'lineOf', async () => line);
        t.mock.method(Handler.prototype, 'descendants', async () => [line]);
        t.mock.method(Handler.prototype, 'toBase', async (unit, qty) => Number(qty));
        const db = fakeDb([
            ['SELECT status FROM xeca_event_inbox', [{status: 'failed'}]],
            ['SELECT * FROM xeca_link', link],
            ['SELECT * FROM wh_inventory', [{id: 9, source: 2}]],
            ['SELECT status FROM tp_order', [{status: TP.READY}]],
        ]);
        assert.deepEqual(await handleEvent(db, picked()), {status: 'done'});
        assert.ok(db.calls.some(c => /SET status = 'done'/.test(c.sql)));
        assert.ok(!db.calls.some(c => /SET status = 'failed'/.test(c.sql)));
    });
});

// Sự cố TRF.2610.0004: b7 xuất 1/2 dòng rồi lỗi; các sự kiện sau b7 không được xử lý khi phiếu chưa xuất xong.
describe('XECA event — chặn sự kiện sau b7 khi chưa xuất kho xong (chặng 1)', () => {
    for (const type of ['transport_request.handed_over', 'transport_request.handover_refused', 'transport_request.stocked_in']){
        it(`should reject ${type} với NOT_SHIPPED (409) khi vận đơn chưa tới PICKED`, async () => {
            const h = makeHandler(type, {step: 9, seq: undefined}, {lines: [], order: TP.READY});
            await assert.rejects(h.requireShipped(), e => e instanceof EventError && e.code === 'NOT_SHIPPED' && e.http === 409);
        });
    }

    it('should cho qua khi b7 đã xuất xong (vận đơn PICKED trở đi)', async () => {
        for (const order of [TP.PICKED, TP.DELIVERED, TP.COMPLETED]){
            await makeHandler('transport_request.stocked_in', {step: 12}, {lines: [], order}).requireShipped();
        }
    });

    it('should chặn khi vận đơn đã huỷ', async () => {
        const h = makeHandler('transport_request.stocked_in', {step: 12}, {lines: [], order: TP.CANCELLED});
        await assert.rejects(h.requireShipped(), e => e.code === 'NOT_SHIPPED');
    });

    it('should NOT chặn b3, b7 và sự kiện chặng 2', async () => {
        await makeHandler('transport_request.accepted', {step: 3}, {lines: [], order: TP.READY}).requireShipped();
        await makeHandler('transport_request.picked_up', {step: 7}, {lines: [], order: TP.READY}).requireShipped();
        const h2 = makeHandler('transport_request.stocked_in', {leg: 2, step: 12}, {lines: [], order: TP.READY});
        h2.link = {tp_order: 5, inventory: 9, leg: 2};
        await h2.requireShipped();
    });
});
