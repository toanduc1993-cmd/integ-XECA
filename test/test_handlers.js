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

    // YCBS-03 Gói H: mã vận đơn không phải số (vd "VD-2001" của dữ liệu thử XECA) trước đây ra NaN -> lỗi SQL -> 500, XECA gửi lại mãi.
    it('should answer 404 "không có vận đơn" for an invalid order id, without querying', async () => {
        for (const id of ['VD-2001', 'VD-APP', '0', '-5', '5.5', '12abc', '99999999999']){
            const db = fakeDb([['SELECT * FROM xeca_link', () => { throw new Error('không được truy vấn'); }]]);
            await assert.rejects(handleEvent(db, env('transport_request.accepted', {source_id: id})),
                e => e instanceof EventError && e.code === 'UNKNOWN_ORDER' && e.http === 404 && /Không có vận đơn/.test(e.details[0]), id);
            assert.ok(!db.calls.some(c => /FROM xeca_link/.test(c.sql)), id);
        }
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

// YCBS-01 (SPEC-ycbs01 T8): xuất kho chuyển sang nút "Xuất kho XECA" (test_ship_out.js); picked_up chỉ cập nhật vận đơn.
describe('XECA event b7 picked_up (chặng 1) — chỉ cập nhật trạng thái vận đơn', () => {
    it('should đưa vận đơn tới PICKED, không xuất kho, khi Lilog đã báo xuất kho', async () => {
        const state = {order: TP.READY, lines: [{id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, quantity: 20, qty_base: 20}]};
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11:LOT1:2027-01-01', qty: 20}], tokhai_no: 'TK-KV1'}, state);
        h.link.shipped_report_no = 2;
        await h.picked_up();
        assert.equal(h.shippedLines.length, 0);
        assert.deepEqual(h.transitions, [[TP.READY, TP.PICKED]]);
        assert.equal(h.historyInfo.tokhai_no, 'TK-KV1');
        assert.equal(h.historyInfo.report_no, 2);
    });

    it('should reject NOT_SHIPPED (409) when the warehouse keeper has not pressed "Xuất kho XECA"', async () => {
        const h = makeHandler('transport_request.picked_up', {lines: [{source_line_id: '11', qty: 1}]}, {order: TP.READY, lines: []});
        await assert.rejects(h.picked_up(), e => e.code === 'NOT_SHIPPED' && e.http === 409);
        assert.deepEqual(h.transitions, []);
    });

    it('should not move the order again when the event is replayed', async () => {
        const h = makeHandler('transport_request.picked_up', {lines: []}, {order: TP.PICKED, lines: []});
        h.link.shipped_report_no = 1;
        await h.picked_up();
        assert.deepEqual(h.transitions, []);
    });
});

describe('XECA event b12 stocked_in (chặng 1) — nhập theo lô gốc của phiếu chuyển kho', () => {
    function stockedHandler(lines, payloadLines){
        const state = {order: TP.PICKED, lines};
        const h = makeHandler('transport_request.stocked_in', {step: 12, lines: payloadLines, bbcl_no: 'BBCL-1'}, state);
        h.received = [];
        h.Inv.receive = async (id, rows) => { h.received.push(...rows); };
        h.db.pool.query = (orig => async (sql, params) => sql.includes('FROM xeca_hub') ? {rowCount: 1, rows: [{receive_location: 77}]}
            : sql.startsWith('SELECT destination') ? {rowCount: 1, rows: [{destination: 200}]} : orig(sql, params))(h.db.pool.query);
        return h;
    }
    // Dòng gốc 11 đã xuất thành 2 dòng lô (A ở 2 vị trí, B).
    const shippedLines = () => [
        {id: 11, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 5, batch_id: 'A', expired_date: '2027-01-01'},
        {id: 21, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 3, batch_id: 'A', expired_date: '2027-01-01', org: 11},
        {id: 22, inventory: 9, product: 501, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 4, batch_id: 'B', expired_date: '2027-03-01', org: 11},
    ];

    it('should receive each lot into the lines of that lot, keeping batch_id', async () => {
        const h = stockedHandler(shippedLines(), [
            {source_line_id: '11:A:2027-01-01', lot: 'A', qty: 8}, {source_line_id: '11:B:2027-03-01', lot: 'B', qty: 4}]);
        await h.stocked_in();
        assert.deepEqual(h.received.map(r => [r.id, r._approved, r.batch_id, r.location]).sort((x, y) => x[0] - y[0]),
            [[11, 5, 'A', 77], [21, 3, 'A', 77], [22, 4, 'B', 77]]);
        assert.deepEqual(h.transitions.map(t => t[1]), [TP.DELIVERED, TP.COMPLETED]);
    });

    it('should skip lines not stocked (qty 0: expired / damaged) and receive a short lot partly', async () => {
        const h = stockedHandler(shippedLines(), [
            {source_line_id: '11:A:2027-01-01', lot: 'A', qty: 6}, {source_line_id: '11:B:2027-03-01', lot: 'B', qty: 0, stock_in_status: 'damaged'}]);
        await h.stocked_in();
        assert.deepEqual(h.received.map(r => [r.id, r._approved]).sort((x, y) => x[0] - y[0]), [[11, 5], [21, 1]]);
        assert.equal(h.historyInfo.not_stocked.length, 1);
        assert.equal(h.historyInfo.bbcl_no, 'BBCL-1');
    });

    it('should not receive again when the event is replayed', async () => {
        const lines = shippedLines().map(l => Object.assign(l, {status: LINE_STATUS.RECEIVED}));
        const h = stockedHandler(lines, [{source_line_id: '11:A:2027-01-01', lot: 'A', qty: 8}]);
        await h.stocked_in();
        assert.equal(h.received.length, 0);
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
    const link = [{tp_order: 5, inventory: 9, leg: 1, last_seq: 1, shipped_report_no: 1}];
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
        // Lần trước lỗi sau khi đã chuyển PICKED — lần này chỉ cần đánh dấu xong.
        const line = {id: 11, inventory: 9, status: LINE_STATUS.SHIPPED, unit: 3, quantity: 3, qty_base: 3};
        t.mock.method(Handler.prototype, 'lineOf', async () => line);
        t.mock.method(Handler.prototype, 'descendants', async () => [line]);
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

describe('YCBS-03 Gói H — ghi thời điểm xác nhận / từ chối và lý do vào xeca_link', () => {
    const link2 = [{tp_order: 5, inventory: 9, leg: 2, last_seq: 0}];
    function stub(t){
        t.mock.method(Handler.prototype, 'init', async function(){
            this.TpOrder = {findById: async id => ({id, status: TP.READY})};
            this.history = async () => {};
            this.notify = async () => {};
            return this;
        });
    }
    const finalUpdate = db => db.calls.find(c => /UPDATE xeca_link SET last_seq/.test(c.sql));

    it('should store rejected_at and the reason on rejected, keeping accepted_at', async t => {
        stub(t);
        const db = fakeDb([['SELECT * FROM xeca_link', link2]]);
        const e = env('transport_request.rejected', {leg: 2, step: 15, status: 'rejected', reason: 'Kho không đủ xe', occurred_at: '2026-12-01T03:00:00Z'});
        assert.deepEqual(await handleEvent(db, e), {status: 'done'});
        const u = finalUpdate(db);
        assert.deepEqual(u.params, [5, 1, 'rejected', false, true, '2026-12-01T03:00:00Z', 'Kho không đủ xe', null]);
        assert.match(u.sql, /accepted_at = CASE WHEN \$4 THEN \$6::timestamptz ELSE accepted_at END/);
    });

    it('should store accepted_at on accepted and keep the previous rejection reason (shown after a resend)', async t => {
        stub(t);
        const db = fakeDb([['SELECT * FROM xeca_link', link2]]);
        await handleEvent(db, env('transport_request.accepted', {leg: 2, step: 15, status: 'confirmed', occurred_at: '2026-12-01T04:00:00Z'}));
        const u = finalUpdate(db);
        assert.deepEqual(u.params.slice(2), ['confirmed', true, false, '2026-12-01T04:00:00Z', null, null]);
        assert.match(u.sql, /reject_reason = CASE WHEN \$5 THEN \$7 ELSE reject_reason END/, 'không xoá lý do lần trước');
    });
});

describe('YCBS-03 Gói H (bước 4.3, phương án A) — tài xế XECA nhận việc / bị gỡ', () => {
    const finalUpdate = db => db.calls.find(c => /UPDATE xeca_link SET last_seq/.test(c.sql));
    function stub(t, seen){
        t.mock.method(Handler.prototype, 'init', async function(){
            this.TpOrder = {findById: async id => ({id, status: TP.READY})};
            this.history = async (action, info) => { seen.push(['history', action, info]); };
            this.notify = async m => { seen.push(['notify', m]); };
            return this;
        });
    }

    it('should accept both event types, store driver_accepted_at, clear it on release', async t => {
        const seen = [];
        stub(t, seen);
        const link = [{tp_order: 5, inventory: 9, leg: 1, last_seq: 1}];
        const db = fakeDb([['SELECT * FROM xeca_link', link]]);
        await handleEvent(db, env('transport_request.driver_accepted', {step: 6, seq: 2, status: 'hn_accepted', actor: 'taixe.xeca', occurred_at: '2026-12-01T05:00:00Z'}));
        const u = finalUpdate(db);
        assert.deepEqual([u.params[2], u.params[5], u.params[7]], ['hn_accepted', '2026-12-01T05:00:00Z', 'accepted']);
        assert.match(u.sql, /driver_accepted_at = CASE WHEN \$8 = 'accepted' THEN \$6::timestamptz WHEN \$8 = 'released' THEN NULL ELSE driver_accepted_at END/);
        assert.deepEqual(seen[0], ['history', 'XECA: Tài xế XECA đã nhận việc — thủ kho xuất kho được', {driver: 'taixe.xeca'}]);

        const db2 = fakeDb([['SELECT * FROM xeca_link', link]]);
        await handleEvent(db2, env('transport_request.driver_released', {step: 5, seq: 2, status: 'hn_assigned'}));
        assert.equal(finalUpdate(db2).params[7], 'released');
        assert.match(seen.find(x => x[0] === 'notify')[1], /chờ XECA phân công và tài xế nhận lại/);

        const db3 = fakeDb([['SELECT * FROM xeca_link', link]]);
        await handleEvent(db3, env('transport_request.accepted', {step: 3, seq: 2, status: 'confirmed'}));
        assert.equal(finalUpdate(db3).params[7], null, 'sự kiện khác không đổi');
    });

    it('should resend the stock report when Lilog shipped before b6, as soon as the driver accepts', async t => {
        const seen = [];
        stub(t, seen);
        const jobs = [];
        const link = [{tp_order: 5, inventory: 9, leg: 1, last_seq: 1, shipped_report_no: 1, shipped_lines: [{source_line_id: '11', lot: 'A', qty: 3}],
            ship_report_error: 'BÁO XUẤT KHO: LOCKED'}];
        const db = Object.assign(fakeDb([['SELECT * FROM xeca_link', link]]), {
            queue: name => ({name}), addJob: async (q, data, opts) => { jobs.push({q: q.name, data, opts}); }});
        await handleEvent(db, env('transport_request.driver_accepted', {step: 6, seq: 2, status: 'hn_accepted'}));
        assert.deepEqual(jobs.map(j => [j.q, j.data]), [['xeca-push', {kind: 'stock_shipped', tp_order: 5, report_no: 1}]]);
        assert.match(jobs[0].opts.jobId, /^xeca-stock_shipped-5-driver-accepted-/);

        // Chưa xuất kho: không có gì để gửi.
        const none = Object.assign(fakeDb([['SELECT * FROM xeca_link', [Object.assign({}, link[0], {shipped_report_no: 0, shipped_lines: null})]]]), {
            queue: name => ({name}), addJob: async () => { throw new Error('không được gửi'); }});
        await handleEvent(none, env('transport_request.driver_accepted', {step: 6, seq: 2, status: 'hn_accepted'}));

        // Hàng đợi lỗi: sự kiện vẫn xong, thủ kho bấm "Gửi lại báo xuất kho".
        const broken = Object.assign(fakeDb([['SELECT * FROM xeca_link', link]]), {queue: () => { throw new Error('redis'); }});
        assert.deepEqual(await handleEvent(broken, env('transport_request.driver_accepted', {step: 6, seq: 2, status: 'hn_accepted'})), {status: 'done'});
    });
});
