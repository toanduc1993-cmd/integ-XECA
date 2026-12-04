/**
 * YCBS-03 đợt 3, Phần 2, việc 10 (C1) — tự đóng phần đã nhập lại kho tổng còn treo trên phiếu chuyển kho (lib/close-returned.js).
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md mục 1 (tiêu chí 10.1–10.6).
 * Đi đường thật: sự kiện nhập kho trung chuyển (handleEvent -> Handler.stocked_in -> closeReturned) và "Nhập lại phần chênh" (model), trên một
 * Lilog giả có trạng thái: dòng phiếu (tách khi nhập một phần), phiếu nhập trả, hàm close_shortage làm đúng như Lilog (chỉ dòng "Đã xuất" -> huỷ;
 * kiểm quyền), lịch sử vận đơn, chuông.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {closeReturned, plan, HISTORY_OK, HISTORY_FAIL} = require('../lib/close-returned');
const {handleEvent, Handler, TP} = require('../lib/handlers');
const {LINE_STATUS} = require('../lib/payload');

const S = LINE_STATUS;
const TPID = 66;

/**
 * Lilog giả. lines: dòng phiếu chuyển kho 9 (CK32); returned: xeca_link.returned; slips: phiếu nhập trả đã có.
 * opts.on: thiết lập integ.xeca.auto_close_returned; opts.canClose: tài khoản có quyền chốt chênh lệch.
 */
function lilog({lines, returned = {}, status = 'closed', on = true, canClose = true, slips = [{code: 'NK18', reference: `XECA-NL-${TPID}-2`}]}){
    const st = {lines: lines.map(l => Object.assign({inventory: 9, org_line_id: null, quantity: l.qty_base}, l)),
        link: {tp_order: TPID, inventory: 9, leg: 1, xeca_request_id: 'r', xeca_status: status, shipped_report_no: 2, last_seq: 5, returned},
        closeCalls: [], history: [], notes: [], order: TP.PICKED, canClose, inbox: new Map()};
    let nextId = 900;
    const q = async (sql, p) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        const rows = (() => {
            if (s.startsWith('SELECT _value FROM res_setting')) return p[0] === 'integ.xeca.auto_close_returned' ? [{_value: on ? 'true' : 'false'}] : [];
            if (s.startsWith('SELECT status FROM xeca_event_inbox')){ const v = st.inbox.get(p[0]); return v ? [{status: v}] : []; }
            if (s.startsWith('INSERT INTO xeca_event_inbox')){ st.inbox.set(p[0], 'processing'); return []; }
            if (s.startsWith("UPDATE xeca_event_inbox SET status = 'done'")){ st.inbox.set(p[0], 'done'); return []; }
            if (s.startsWith("UPDATE xeca_event_inbox SET status = 'failed'")){ st.inbox.set(p[0], 'failed'); return []; }
            if (s.startsWith('SELECT * FROM xeca_link WHERE tp_order')) return [JSON.parse(JSON.stringify(st.link))];
            if (s.startsWith('UPDATE xeca_link SET last_seq')){ st.link.last_seq = p[1]; if (p[2]) st.link.xeca_status = p[2]; return []; }
            if (s.startsWith('UPDATE xeca_link SET last_error')) return [];
            if (s.startsWith('SELECT * FROM wh_inventory_line WHERE inventory = $1')) return st.lines.map(l => Object.assign({}, l));
            if (s.startsWith('SELECT * FROM wh_inventory_line WHERE id = $1')) return st.lines.filter(l => l.id === p[0]).map(l => Object.assign({}, l));
            if (s.startsWith('WITH RECURSIVE')){
                const ids = new Set([p[0]]);
                let grew = true;
                while (grew){ grew = false; for (const l of st.lines) if (ids.has(l.org_line_id) && !ids.has(l.id)){ ids.add(l.id); grew = true; } }
                return st.lines.filter(l => ids.has(l.id)).map(l => Object.assign({}, l));
            }
            if (s.startsWith('SELECT code FROM wh_inventory WHERE id')) return [{code: 'CK32'}];
            if (s.startsWith('SELECT code, reference FROM wh_inventory WHERE reference LIKE')){
                const pre = p[0].replace('%', '');
                return slips.filter(x => x.reference.startsWith(pre));
            }
            if (s.startsWith('SELECT destination FROM wh_inventory')) return [{destination: 2}];
            if (/FROM xeca_hub/.test(s)) return [{receive_location: 77}];
            if (s.startsWith('SELECT status FROM tp_order')) return [{status: st.order}];
            if (s.startsWith('SELECT count(*)::int n FROM wh_inventory_line')) return [{n: st.lines.filter(l => l.status === p[1]).length}];
            if (s.startsWith('SELECT DISTINCT l.inventory FROM tp_order_line')) return [{inventory: 9}];
            if (s.startsWith('SELECT source, owner FROM wh_inventory')) return [{source: 1, owner: 1}];
            throw new Error(`câu SQL chưa giả lập: ${s.slice(0, 90)}`);
        })();
        return {rowCount: rows.length, rows};
    };
    const db = {pool: {query: q}, getModel(name, ctx){
        if (name === 'wh.inventory') return {
            // Như Lilog wh.inventory.close_shortage: quyền, lý do bắt buộc, chỉ dòng "Đã xuất" trong danh sách -> huỷ.
            close_shortage: async (id, ids, reason) => {
                if (!st.canClose) throw new Error('Bạn không có quyền Chốt chênh lệch điều chuyển (hao hụt)');
                if (!reason) throw new Error('Phải nhập lý do chốt chênh lệch');
                const shipped = st.lines.filter(l => l.status === S.SHIPPED && (!ids.length || ids.includes(l.id)));
                if (!shipped.length) throw new Error('Không có dòng đã xuất nào chờ nhận để chốt');
                shipped.forEach(l => { l.status = S.CANCELED; });
                st.closeCalls.push({id, ids, reason, by: ctx && ctx.user && ctx.user.username});
                return {ok: true, closed: shipped.length};
            },
            // Như Lilog receive: nhập một phần thì tách dòng — phần nhận thành dòng mới "Đã nhận", dòng cũ giữ phần còn lại "Đã xuất".
            receive: async (id, rows) => {
                for (const r of rows){
                    const cur = st.lines.find(l => l.id === r.id);
                    if (r._approved < Number(cur.qty_base)){
                        cur.qty_base = Math.round((cur.qty_base - r._approved) * 1000) / 1000;
                        cur.quantity = cur.qty_base;
                        st.lines.push(Object.assign({}, cur, {id: nextId++, status: S.RECEIVED, qty_base: r._approved, quantity: r._approved, org_line_id: cur.id}));
                    } else cur.status = S.RECEIVED;
                }
            },
        };
        if (name === 'tp.order.history') return {write: async h => { st.history.push(h); }};
        if (name === 'wh.warehouse.user') return {users: async () => [{u_id: 7}]};
        if (name === 'sys.notification') return {write: async n => { st.notes.push(n.message); }};
        if (name === 'tp.order') return {_update_status: async (id, pre, target) => { st.order = target; }};
        throw new Error('model lạ ' + name);
    }};
    return {db, st};
}

const svc = {user: {username: 'svc-xeca'}};
/** Sự kiện nhập kho trung chuyển qua handleEvent thật (Handler.init giả: tài khoản dịch vụ). */
async function stockIn(t, w, lines){
    t.mock.method(Handler.prototype, 'init', async function(){
        this.user = svc.user;
        this.ctx = svc;
        this.Inv = w.db.getModel('wh.inventory', svc);
        this.TpOrder = w.db.getModel('tp.order', svc);
        this.history = async a => { w.st.history.push({action: a}); };
        this.notify = async m => { w.st.notes.push(m); };
        return this;
    });
    t.mock.method(Handler.prototype, 'preflight', async () => {});
    return handleEvent(w.db, {event_type: 'transport_request.stocked_in', event_id: '5b1f0c7e-8d8e-4a53-9c1e-00000000c101', timestamp: '2026-12-04T03:00:00Z',
        source: 'xeca-khovan', version: 'v1', payload: {source_id: String(TPID), leg: 1, step: 12, seq: 6, status: 'closed', lines}});
}

describe('Việc 10 (C1) — kế hoạch đóng theo (dòng gốc, lô)', () => {
    const groups = lines => [{origin: lines[0], lines}];
    it('should close only when what is still "shipped" equals what was returned (đổi đơn vị dòng gốc)', () => {
        // Dòng gốc 2 thùng (24 đơn vị cơ bản), nhập lại 1 thùng; còn treo 12 đơn vị = 1 thùng -> đóng.
        const g = groups([{id: 1, quantity: 2, qty_base: 24, status: S.RECEIVED, batch_id: 5}, {id: 2, org_line_id: 1, quantity: 1, qty_base: 12, status: S.SHIPPED, batch_id: 5}]);
        assert.deepEqual(plan(g, {'1:5': 1}), {close: [{key: '1:5', line_ids: [2], qty: 1}], skip: []});
        assert.deepEqual(plan(g, {'1:5': 0.5}).skip, [{key: '1:5', returned: 0.5, hanging: 1}], 'treo nhiều hơn: không đóng');
        assert.deepEqual(plan(g, {'1:6': 1}), {close: [], skip: []}, 'lô khác: không có gì treo');
        assert.deepEqual(plan(groups([{id: 1, quantity: 2, qty_base: 2, status: S.CANCELED, batch_id: null}]), {'1:null': 2}), {close: [], skip: []}, 'đã đóng');
    });
});

describe('Việc 10 (C1) — đi đường thật', () => {
    it('10.1 tắt: nhập kho xong không gọi hàm chốt, không ghi lịch sử tự đóng (như 2.1.1)', async t => {
        const w = lilog({on: false, returned: {'101:1': 2}, status: 'awaiting_stock_in', lines: [{id: 101, qty_base: 2, status: S.SHIPPED, batch_id: 1}]});
        assert.deepEqual(await stockIn(t, w, [{source_line_id: '101:1:2027-01-01', lot: '1', qty: 0, stock_in_status: 'missing'}]), {status: 'done'});
        assert.equal(w.st.closeCalls.length, 0);
        assert.ok(!w.st.history.some(h => h.action === HISTORY_OK));
        assert.equal(w.st.lines[0].status, S.SHIPPED, 'phần đã nhập lại vẫn treo như cũ');
        assert.match(w.st.notes[0], /THIẾU so với số đã xuất .* "Chốt chênh lệch"/);
    });

    it('10.2 bật, VD67: xuất 2 bao, nhập lại 2 (NK18), kho trung chuyển nhập 0 -> đóng, lý do có NK18, không báo "THIẾU"', async t => {
        const w = lilog({returned: {'101:1': 2}, status: 'awaiting_stock_in', lines: [{id: 101, qty_base: 2, status: S.SHIPPED, batch_id: 1}]});
        await stockIn(t, w, [{source_line_id: '101:1:2027-01-01', lot: '1', qty: 0, stock_in_status: 'missing'}]);
        assert.deepEqual(w.st.closeCalls, [{id: 9, ids: [101], reason: 'Đã nhập lại kho tổng — phiếu NK18 (XECA-NL-66-2)', by: 'svc-xeca'}]);
        assert.ok(!w.st.lines.some(l => l.status === S.SHIPPED), 'phiếu chuyển kho không còn dòng "Đã xuất"');
        const h = w.st.history.find(x => x.action === HISTORY_OK);
        assert.deepEqual([h.info.return_slips, h.info.inventory, h.who], [['NK18'], 'CK32', 'svc-xeca']);
        assert.ok(!w.st.notes.some(n => /THIẾU/.test(n)), 'đã đóng hết nên không còn lời nhắc "Chốt chênh lệch"');
    });

    it('10.3 bật: 72 lon, nhập lại 24, kho trung chuyển nhập 48 -> đóng đúng 24 còn treo', async t => {
        const w = lilog({returned: {'201:65': 24}, status: 'awaiting_stock_in', lines: [{id: 201, qty_base: 72, status: S.SHIPPED, batch_id: 65}]});
        await stockIn(t, w, [{source_line_id: '201:65:2027-06-30', lot: '65', qty: 48}]);
        assert.deepEqual(w.st.closeCalls.map(c => c.ids), [[201]]);
        assert.deepEqual(w.st.lines.map(l => [l.id, l.status, l.qty_base]), [[201, S.CANCELED, 24], [900, S.RECEIVED, 48]]);
    });

    it('10.4 bật: còn treo nhiều hơn số đã nhập lại -> không đóng cặp đó (chuông nêu rõ); cặp khác vẫn đóng', async t => {
        const w = lilog({returned: {'201:65': 24, '202:66': 6}, status: 'awaiting_stock_in', lines: [
            {id: 201, qty_base: 72, status: S.SHIPPED, batch_id: 65}, {id: 202, qty_base: 6, status: S.SHIPPED, batch_id: 66}]});
        await stockIn(t, w, [{source_line_id: '201:65:2027-06-30', lot: '65', qty: 40}, {source_line_id: '202:66:2027-09-30', lot: '66', qty: 0}]);
        assert.deepEqual(w.st.closeCalls.map(c => c.ids), [[202]]);
        assert.equal(w.st.lines.find(l => l.id === 201).status, S.SHIPPED, '32 còn treo (24 nhập lại + 8 mất thật): chốt tay');
        assert.ok(w.st.notes.some(n => /phần còn treo nhiều hơn số đã nhập lại .*201:65: treo 32, đã nhập lại 24/.test(n)));
        assert.ok(w.st.notes.some(n => /THIẾU/.test(n)), 'vẫn còn phần thiếu thật -> lời nhắc cũ');
    });

    it('10.5 bật, tài khoản dịch vụ thiếu quyền: nhập kho vẫn xong; lịch sử, chuông nêu lỗi và cách xử lý; cấp quyền rồi gọi lại thì đóng', async t => {
        const w = lilog({canClose: false, returned: {'101:1': 2}, status: 'awaiting_stock_in', lines: [{id: 101, qty_base: 2, status: S.SHIPPED, batch_id: 1}]});
        assert.deepEqual(await stockIn(t, w, [{source_line_id: '101:1:2027-01-01', lot: '1', qty: 0}]), {status: 'done'});
        assert.equal(w.st.link.xeca_status, 'closed', 'sự kiện nhập kho xử lý xong');
        assert.match(w.st.history.find(x => x.action === HISTORY_FAIL).info.error, /không có quyền Chốt chênh lệch/);
        assert.ok(w.st.notes.some(n => /Chưa tự đóng được .*wh_inv_close_shortage.*Đã nhập lại kho tổng — phiếu NK18/.test(n)));
        w.st.canClose = true;
        assert.deepEqual((await closeReturned(w.db, {user: {username: 'thukho.hn'}}, TPID)).line_ids, [101]);
    });

    it('10.6 gọi lại nhiều lần (sự kiện gửi lại, bấm lại) -> không gọi hàm chốt lần hai', async t => {
        const w = lilog({returned: {'101:1': 2}, status: 'awaiting_stock_in', lines: [{id: 101, qty_base: 2, status: S.SHIPPED, batch_id: 1}]});
        await stockIn(t, w, [{source_line_id: '101:1:2027-01-01', lot: '1', qty: 0}]);
        for (let i = 0; i < 3; i++) assert.deepEqual(await closeReturned(w.db, svc, TPID), {closed: 0, skip: []});
        assert.equal(w.st.closeCalls.length, 1);
    });

    it('nhập lại SAU khi kho trung chuyển đã nhập kho ("Nhập lại phần chênh" trên màn hình) -> đóng ngay dưới tài khoản thủ kho', async t => {
        const w = lilog({returned: {}, status: 'closed', lines: [{id: 301, qty_base: 24, status: S.SHIPPED, batch_id: 65}]});
        const shipOut = require('../lib/ship-out');
        t.mock.method(shipOut, 'returnDiff', async (d, ctx, id, items) => {
            w.st.link.returned = {'301:65': items[0].qty};
            return {report_no: 3, receipt: 801, lines: []};
        });
        const XecaLink = require('../models/xeca.link');
        const m = Object.create(XecaLink.prototype);
        Object.assign(m, {db: w.db, pool: w.db.pool, context: {user: {username: 'thukho.hn'}}});
        m._check_ship = async id => Number(id);
        m._enqueue = () => async () => {};
        await m.return_diff({tp_order: TPID, items: [{source_line_id: '301', lot: '65', qty: 24}]});
        assert.deepEqual(w.st.closeCalls.map(c => [c.ids, c.by]), [[[301], 'thukho.hn']]);
    });

    it('chưa nhập kho trung chuyển: nhập lại xong không đóng gì (hàng còn trên đường)', async () => {
        const w = lilog({returned: {'301:65': 24}, status: 'picked_up', lines: [{id: 301, qty_base: 48, status: S.SHIPPED, batch_id: 65}]});
        assert.deepEqual(await closeReturned(w.db, svc, TPID), {skipped: 'not_stocked'});
        assert.equal(w.st.closeCalls.length, 0);
    });
});
