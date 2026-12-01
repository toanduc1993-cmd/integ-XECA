const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const shipOut = require('../lib/ship-out');
const sh = require('../lib/shortage');
const {Handler, EVENT_TYPES} = require('../lib/handlers');
const {LINE_STATUS} = require('../lib/payload');

const EID = '5b1f0c7e-8d8e-4a53-9c1e-2f6a3b9d0a11';
// Một dòng gốc 62, xuất 72 lon lô 1 (lần báo 1).
const groups = () => [{origin: {id: 62, product: 501, unit: 1, quantity: 72, qty_base: 72},
    lines: [{id: 62, status: LINE_STATUS.SHIPPED, batch_id: 1, expired_date: null, qty_base: 72}]}];
const baseLink = (o) => Object.assign({tp_order: 5, inventory: 9, leg: 1, xeca_request_id: 'r', xeca_status: 'hn_accepted', shipped_report_no: 1,
    shipped_lines: [{source_line_id: '62', lot: '1', qty: 72}], returned: {}}, o);
const event = (o) => Object.assign({source_id: '5', leg: 1, step: 7, seq: 3, report_no: 1, actor: 'taixe.xeca', occurred_at: '2026-12-02T02:00:00Z',
    photos: [{url: 'http://xeca/attachments/a.jpg', kind: 'goods'}],
    lines: [{source_line_id: '62', lot: '1', product_code: 'BIA', product_name: 'Bia lon', unit: 'Lon', qty: 48, shipped: 72, received: 48}]}, o);

/**
 * Kho giả có trạng thái: returnDiff giả lập đúng việc Lilog làm (tạo phiếu nhập trả XECA-NL-<vđ>-<n+1>, cộng tồn, cộng dồn returned,
 * lên lần báo n+1, xếp gửi XECA). crashAfter: dừng giữa chừng để kiểm lớp 2 / 3.
 */
function world(t, {mode = 'auto', link = baseLink(), crashAfter = null} = {}){
    const st = {link, receipts: [], stock: 0, jobs: [], history: [], notes: [], returnDiffCalls: 0};
    const db = {pool: {query: async (sql, params) => {
        if (/FROM res_setting/.test(sql)) return {rowCount: 1, rows: [{_value: mode}]};
        if (/FROM wh_inventory WHERE reference/.test(sql)){
            const r = st.receipts.find(x => x.reference === params[0]);
            return {rowCount: r ? 1 : 0, rows: r ? [r] : []};
        }
        if (/UPDATE xeca_link SET shortage/.test(sql)){ st.link.shortage = JSON.parse(params[1]); return {rowCount: 1, rows: []}; }
        if (/UPDATE xeca_link SET returned/.test(sql)){ st.link.returned = JSON.parse(params[1]); return {rowCount: 1, rows: []}; }
        return {rowCount: 0, rows: []};
    }}};
    t.mock.method(shipOut, 'loadLink', async () => ({link: st.link, inv: {id: 9, source: 1}}));
    t.mock.method(shipOut, 'originLines', async () => groups());
    t.mock.method(shipOut, 'saveReport', async (d, tp, no, lines) => {
        Object.assign(st.link, {shipped_report_no: no, shipped_lines: lines});
    });
    t.mock.method(shipOut, 'returnDiff', async (d, ctx, tp, items, enqueue) => {
        st.returnDiffCalls++;
        const next = st.link.shipped_report_no + 1;
        st.receipts.push({id: 700 + st.receipts.length, code: `NK${st.receipts.length + 1}`, status: 30, reference: `XECA-NL-${tp}-${next}`});
        for (const it of items) st.stock += it.qty;
        if (crashAfter === 'receive') throw new Error('mất kết nối sau khi nhập kho');
        const returned = Object.assign({}, st.link.returned);
        for (const it of items) returned[sh.keyOf(it.source_line_id, it.lot)] = (returned[sh.keyOf(it.source_line_id, it.lot)] || 0) + it.qty;
        st.link.returned = returned;
        if (crashAfter === 'returned') throw new Error('mất kết nối trước khi lưu lần báo');
        await shipOut.saveReport(d, tp, next, shipOut.reportLines(groups(), new Map(Object.entries(returned))));
        await enqueue({kind: 'stock_shipped', tp_order: tp, report_no: next});
        return {receipt: st.receipts[st.receipts.length - 1].id, report_no: next};
    });
    const worker = require('../worker');
    t.mock.method(worker, 'enqueue', async (d, job) => { st.jobs.push(job); });
    const handle = async (payload) => {
        const h = new Handler(db, {event_id: EID, event_type: 'transport_request.pickup_shortage', payload}, JSON.parse(JSON.stringify(st.link)));
        Object.assign(h, {ctx: {user: {username: 'svc-xeca'}}, user: {username: 'svc-xeca'},
            history: async (a, i) => { st.history.push(a); }, notify: async m => { st.notes.push(m); }});
        await h.pickup_shortage();
    };
    return {st, db, handle};
}

describe('YCBS-03 Gói J — gói nhận báo thiếu: số cần nhập lại', () => {
    it('should accept the new event type and compute return = shipped − received per line and lot', () => {
        assert.ok(EVENT_TYPES.includes('transport_request.pickup_shortage'));
        const p = sh.plan(baseLink(), groups(), event());
        assert.deepEqual(p.items, [{source_line_id: '62', lot: '1', qty: 24}]);
        assert.deepEqual([p.rows[0].shipped, p.rows[0].received, p.rows[0].return_qty, p.stale], [72, 48, 24, false]);
        const zero = sh.plan(baseLink(), groups(), event({lines: [Object.assign({}, event().lines[0], {qty: 0, received: 0})]}));
        assert.deepEqual(zero.items, [{source_line_id: '62', lot: '1', qty: 72}]);
    });

    it('should refuse a line that is not in the current stock report, and an event ahead of Lilog', () => {
        assert.match(sh.plan(baseLink(), groups(), event({lines: [{source_line_id: '99', lot: '1', shipped: 1, received: 0}]})).errors[0], /Dòng 99 lô 1: không có/);
        assert.match(sh.plan(baseLink(), groups(), event({report_no: 2})).errors[0], /Lilog đang ở lần báo xuất kho 1/);
    });
});

describe('YCBS-03 Gói J — chống nhập lại hai lần: từng lớp', () => {
    it('lớp 1 — Lilog đã có lần báo xuất kho mới hơn: bỏ qua, không nhập', async t => {
        const w = world(t, {link: baseLink({shipped_report_no: 2, shipped_lines: [{source_line_id: '62', lot: '1', qty: 48}], returned: {'62:1': 24}})});
        assert.equal(sh.plan(w.st.link, groups(), event()).stale, true);
        await w.handle(event());
        assert.deepEqual([w.st.returnDiffCalls, w.st.stock, w.st.receipts.length], [0, 0, 0]);
        assert.match(w.st.history[0], /đã được xử lý, bỏ qua/);
    });

    it('lớp 2 — đã cộng số nhập lại nhưng chưa lên lần báo (dừng giữa chừng): không nhập thêm', () => {
        const link = baseLink({returned: {'62:1': 24}});
        assert.deepEqual(sh.plan(link, groups(), event()).items, []);
        // Lần nhập lại trước đã có từ lần báo cũ (24 ở lần 1 -> lần 2 còn 48): chỉ trừ phần nhập lại kể từ lần báo đang đối chiếu.
        const link2 = baseLink({shipped_report_no: 2, shipped_lines: [{source_line_id: '62', lot: '1', qty: 48}], returned: {'62:1': 24}});
        assert.deepEqual(sh.plan(link2, groups(), event({report_no: 2, lines: [{source_line_id: '62', lot: '1', shipped: 48, received: 40}]})).items,
            [{source_line_id: '62', lot: '1', qty: 8}]);
    });

    it('lớp 3 — đã có phiếu nhập trả XECA-NL-<vđ>-<n+1> nhưng chưa ghi số: không tạo phiếu mới, chỉ làm nốt', async t => {
        const w = world(t);
        w.st.receipts.push({id: 701, code: 'NK1', status: 30, reference: 'XECA-NL-5-2'});
        w.st.stock = 24; // phiếu lần trước đã nhập kho
        const r = await sh.apply(w.db, {}, 5, [{source_line_id: '62', lot: '1', qty: 24}], {enqueue: async j => w.st.jobs.push(j)});
        assert.deepEqual([r.resumed, r.receipt, r.report_no], [true, 701, 2]);
        assert.deepEqual([w.st.returnDiffCalls, w.st.receipts.length, w.st.stock], [0, 1, 24]);
        assert.deepEqual(w.st.link.returned, {'62:1': 24});
        assert.deepEqual(w.st.link.shipped_lines, [{source_line_id: '62', lot: '1', expired_date: null, qty: 48}]);
        assert.deepEqual(w.st.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 2}]);
    });

    it('lớp 3 — phiếu lần trước chưa nhập kho xong: dừng, báo thủ kho kiểm', async t => {
        const w = world(t);
        w.st.receipts.push({id: 701, code: 'NK1', status: 1, reference: 'XECA-NL-5-2'});
        await assert.rejects(sh.apply(w.db, {}, 5, [{source_line_id: '62', lot: '1', qty: 24}], {enqueue: async () => {}}), /NK1 của lần trước chưa nhập kho xong/);
    });

    it('gửi cùng sự kiện ba lần (tự động): tồn kho chỉ tăng một lần, chỉ một phiếu nhập trả, một lần báo xuất kho mới', async t => {
        const w = world(t);
        for (let i = 0; i < 3; i++) await w.handle(event());
        assert.deepEqual([w.st.stock, w.st.receipts.length, w.st.returnDiffCalls], [24, 1, 1]);
        assert.deepEqual(w.st.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 2}]);
        assert.equal(w.st.link.shipped_report_no, 2);
        assert.equal(w.st.link.shortage.state, 'returned');
    });

    it('gửi lại sau khi dừng giữa chừng (đã nhập kho, chưa ghi gì): tồn vẫn chỉ tăng một lần', async t => {
        const w = world(t, {crashAfter: 'receive'});
        await assert.rejects(w.handle(event()), /mất kết nối/);
        t.mock.method(shipOut, 'returnDiff', async () => { throw new Error('không được gọi lại'); });
        await w.handle(event());
        assert.deepEqual([w.st.stock, w.st.receipts.length, w.st.link.shipped_report_no], [24, 1, 2]);
        assert.deepEqual(w.st.link.returned, {'62:1': 24});
    });

    it('gửi lại sau khi dừng giữa chừng (đã ghi số nhập lại, chưa lên lần báo): không nhập thêm, lên lần báo 2', async t => {
        const w = world(t, {crashAfter: 'returned'});
        await assert.rejects(w.handle(event()), /mất kết nối/);
        t.mock.method(shipOut, 'returnDiff', async () => { throw new Error('không được gọi lại'); });
        await w.handle(event());
        assert.deepEqual([w.st.stock, w.st.receipts.length, w.st.link.shipped_report_no], [24, 1, 2]);
    });
});

describe('YCBS-03 Gói J — chế độ off / approve / auto, mọi dòng bằng 0', () => {
    it('off: chỉ ghi lịch sử và báo thủ kho nhập lại tay; approve: chờ duyệt — không nhập', async t => {
        for (const [mode, state, note] of [['off', 'manual', /Nhập lại phần chênh/], ['approve', 'pending', /Duyệt nhập lại hoặc Không đồng ý/]]){
            const w = world(t, {mode});
            await w.handle(event());
            assert.deepEqual([w.st.returnDiffCalls, w.st.stock, w.st.link.shortage.state, w.st.link.shortage.mode], [0, 0, state, mode]);
            assert.match(w.st.notes[0], note);
            assert.deepEqual(w.st.link.shortage.lines.map(l => [l.product_code, l.shipped, l.received, l.return_qty]), [['BIA', 72, 48, 24]]);
            assert.equal(w.st.link.shortage.photos[0].url, 'http://xeca/attachments/a.jpg');
        }
    });

    it('approve: báo thiếu lại (đếm lại) khi chưa duyệt thì thay bản ghi, vẫn chỉ chờ duyệt', async t => {
        const w = world(t, {mode: 'approve'});
        await w.handle(event());
        await w.handle(event({lines: [Object.assign({}, event().lines[0], {qty: 60, received: 60})]}));
        assert.deepEqual([w.st.returnDiffCalls, w.st.link.shortage.lines[0].return_qty], [0, 12]);
    });

    it('mọi dòng bằng 0 (tự động): nhập lại toàn bộ nhưng KHÔNG báo xuất kho mới sang XECA (XECA chờ BTCOM huỷ đơn)', async t => {
        const w = world(t);
        await w.handle(event({all_zero: true, lines: [Object.assign({}, event().lines[0], {qty: 0, received: 0})]}));
        assert.deepEqual([w.st.stock, w.st.jobs.length], [72, 0]);
        assert.match(w.st.notes[0], /BTCOM huỷ vận đơn/);
        assert.equal(sh.label(w.st.link).text, 'Tài xế báo không có hàng nào, đã nhập lại toàn bộ — BTCOM huỷ vận đơn');
    });

    it('should label rows: pending / returned / manual / declined; pending only for the current report', () => {
        const rec = (o) => Object.assign({report_no: 1, mode: 'approve', state: 'pending'}, o);
        assert.equal(sh.label(baseLink({shortage: rec()})).kind, 'pending');
        assert.equal(sh.isPending(baseLink({shortage: rec(), shipped_report_no: 2})), false);
        assert.equal(sh.label(baseLink({shortage: rec({state: 'returned'}), shipped_report_no: 2})).text, 'Tài xế báo thiếu, đã nhập lại — in tờ khai mới');
        assert.equal(sh.label(baseLink({shortage: rec({state: 'returned', mode: 'auto'}), shipped_report_no: 2})).text, 'Tài xế báo thiếu, đã tự nhập lại — in tờ khai mới');
        assert.match(sh.label(baseLink({shortage: rec({state: 'declined', declined_reason: 'Đã giao đủ'})})).text, /không đồng ý.*Đã giao đủ/);
        assert.equal(sh.label(baseLink({xeca_status: 'picked_up', shortage: rec({state: 'declined', declined_reason: 'Đã giao đủ'})})), null, 'đã nhận hàng');
        assert.equal(sh.label(baseLink({shortage: rec({state: 'done'}), shipped_report_no: 2})), null, 'đã in tờ khai mới');
        assert.deepEqual(['', 'AUTO', 'approve', 'lạ'].map(sh.parseMode), ['off', 'auto', 'approve', 'off']);
    });
});

describe('YCBS-03 Gói J — "Duyệt nhập lại", "Không đồng ý" trên màn Vận đơn gửi XECA', () => {
    const XecaLink = require('../models/xeca.link');
    const auth = require('../auth');
    function model(t, w, {assigned = true, allWarehouses = false} = {}){
        const m = Object.create(XecaLink.prototype);
        const histories = [];
        m.db = Object.assign(w.db, {getModel: () => ({write: async h => { histories.push(h); }})});
        m.context = {user: {username: 'thukho.hn', party_id: 7}};
        Object.defineProperty(m, 'user', {get: () => m.context.user});
        m.pool = {query: async (sql, params) => {
            if (/FROM wh_warehouse_user/.test(sql)) return {rowCount: assigned ? 1 : 0, rows: assigned ? [{x: 1}] : []};
            if (/FROM wh_warehouse WHERE id/.test(sql)) return {rowCount: 1, rows: [{code: 'HN', name: 'Kho tổng Hà Nội'}]};
            return w.db.pool.query(sql, params);
        }};
        t.mock.method(m, '_check_ship', async id => Number(id));
        m._user_can = perm => perm === 'wh_all_warehouse' && allWarehouses;
        return {m, histories};
    }

    it('should need the ship permission (integ_xeca_ship) for both buttons', () => {
        const p = XecaLink.prototype.permissions.call({});
        assert.deepEqual([p.approve_shortage, p.decline_shortage], [auth.SHIP.id, auth.SHIP.id]);
    });

    it('should approve once under the storekeeper account: return, new stock report, history; a second click is refused', async t => {
        const w = world(t, {mode: 'approve'});
        await w.handle(event());
        const {m, histories} = model(t, w);
        const r = await m.approve_shortage(5);
        assert.deepEqual([r.report_no, w.st.stock, w.st.link.shortage.state, w.st.link.shortage.returned_by], [2, 24, 'returned', 'thukho.hn']);
        assert.deepEqual(w.st.jobs, [{kind: 'stock_shipped', tp_order: 5, report_no: 2}]);
        assert.match(histories[0].action, /thủ kho duyệt nhập lại/);
        await assert.rejects(m.approve_shortage(5), /Không có báo thiếu chờ duyệt/);
        assert.equal(w.st.stock, 24);
    });

    it('should refuse a storekeeper not assigned to the source warehouse', async t => {
        const w = world(t, {mode: 'approve'});
        await w.handle(event());
        await assert.rejects(model(t, w, {assigned: false}).m.approve_shortage(5), /chưa được gán kho HN \(Kho tổng Hà Nội\)/);
        assert.equal(w.st.stock, 0);
        // Quyền "Gắn tất cả các kho" của Lilog: coi như được gán.
        await model(t, w, {assigned: false, allWarehouses: true}).m.approve_shortage(5);
        assert.equal(w.st.stock, 24);
    });

    it('should require a reason to decline, keep stock unchanged, tell XECA and write history', async t => {
        const w = world(t, {mode: 'approve'});
        await w.handle(event());
        const {m, histories} = model(t, w);
        await assert.rejects(m.decline_shortage({tp_order: 5, reason: '  '}), /Phải nhập lý do/);
        await m.decline_shortage({tp_order: 5, reason: 'Đã giao đủ, tài xế đếm nhầm'});
        assert.deepEqual([w.st.stock, w.st.link.shortage.state, w.st.link.shortage.declined_reason], [0, 'declined', 'Đã giao đủ, tài xế đếm nhầm']);
        assert.deepEqual(w.st.jobs, [{kind: 'shortage_declined', tp_order: 5, report_no: 1, reason: 'Đã giao đủ, tài xế đếm nhầm', by: 'thukho.hn'}]);
        assert.match(histories[0].action, /không đồng ý/);
    });

    it('should send the decline to XECA as transport_request.shortage_declined', async () => {
        const push = require('../lib/push');
        const sent = [];
        const db = {pool: {query: async sql => (/FROM tp_order/.test(sql) ? {rows: [{id: 5, code: 'VD5'}]} : {rows: []})}};
        const r = await push.run(db, {kind: 'shortage_declined', tp_order: 5, report_no: 1, reason: 'Đếm nhầm', by: 'thukho.hn'},
            {provider: {ingest: async e => { sent.push(e); return {}; }}});
        assert.equal(r.sent, 'transport_request.shortage_declined');
        assert.deepEqual(sent[0].payload, {source_id: '5', report_no: 1, reason: 'Đếm nhầm', by: 'thukho.hn'});
    });
});
