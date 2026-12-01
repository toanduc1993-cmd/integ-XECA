/**
 * YCBS-03 Gói J — kiểm thử ĐI ĐƯỜNG THẬT phía Lilog cho từng tiêu chí nghiệm thu: sự kiện do XECA sinh từ hành động thật của tài xế
 * (tệp mẫu test/fixtures/goi-j/*.json — XECA sinh trong modules/xeca-khovan/test/test_shortage_path.js) -> handleEvent (kiểm dữ liệu,
 * hộp thư, seq, bộ xử lý pickup_shortage) -> "Duyệt nhập lại" / "Không đồng ý" của màn Vận đơn gửi XECA -> lời gọi gửi XECA.
 * Ranh giới giả lập: kho dữ liệu Lilog và returnDiff (nghiệp vụ kho có sẵn của Lilog, đã chạy thật trên bộ giả lập).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const shipOut = require('../lib/ship-out');
const sh = require('../lib/shortage');
const {handleEvent, Handler, TP} = require('../lib/handlers');
const {LINE_STATUS} = require('../lib/payload');

const DIR = path.join(__dirname, 'fixtures', 'goi-j');
const fixture = name => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
let n = 0;
const send = (env) => Object.assign({}, env, {event_id: `5b1f0c7e-8d8e-4a53-9c1e-${String(++n).padStart(12, '0')}`, timestamp: '2026-12-01T12:00:01Z'});
// Báo xuất kho lần 1 trên Lilog — khớp dữ liệu XECA của từng kịch bản (dòng gốc, lô, số).
const SHIPPED = {
    tc1_mot_mat_hang_bang_0: [['101', '1', 2], ['102', '65', 48], ['103', '66', 12], ['104', '67', 20]],
    tc2_72_nhan_48: [['201', '65', 72]], tc3_24_nhan_20: [['301', '65', 24]], tc5_tat_lilog_2_nhan_1: [['501', '1', 2]],
    kdy_6_nhan_4: [['601', '66', 6]], zero_moi_dong_bang_0: [['701', '1', 1], ['702', '67', 5]],
};

/** Lilog giả có trạng thái cho một vận đơn; returnDiff giả lập đúng việc Lilog làm (phiếu nhập trả, tồn, returned, lần báo n+1). */
function world(t, name, mode = 'approve'){
    const env = fixture(name);
    const tp = Number(env.payload.source_id);
    const st = {stock: {}, receipts: [], jobs: [], inbox: new Map(), notes: [], history: [], returnDiffCalls: 0,
        link: {tp_order: tp, inventory: 9, leg: 1, xeca_request_id: 'r', xeca_status: 'hn_accepted', shipped_report_no: 1, last_seq: 2,
            shipped_lines: SHIPPED[name].map(([id, lot, qty]) => ({source_line_id: id, lot, qty})), returned: {}}};
    const groups = () => SHIPPED[name].map(([id, lot, qty]) => ({origin: {id: Number(id), quantity: qty, qty_base: qty},
        lines: [{id: Number(id), status: LINE_STATUS.SHIPPED, batch_id: Number(lot), expired_date: null, qty_base: qty}]}));
    const db = {pool: {query: async (sql, p) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/FROM res_setting/.test(s)) return {rowCount: 1, rows: [{_value: mode}]};
        if (/^SELECT status FROM xeca_event_inbox/.test(s)){ const v = st.inbox.get(p[0]); return {rowCount: v ? 1 : 0, rows: v ? [{status: v}] : []}; }
        if (/^INSERT INTO xeca_event_inbox/.test(s)){ st.inbox.set(p[0], 'processing'); return {rowCount: 1, rows: []}; }
        if (/^UPDATE xeca_event_inbox SET status = 'done'/.test(s)){ st.inbox.set(p[0], 'done'); return {rowCount: 1, rows: []}; }
        if (/^UPDATE xeca_event_inbox SET status = 'failed'/.test(s)){ st.inbox.set(p[0], 'failed'); return {rowCount: 1, rows: []}; }
        if (/^SELECT \* FROM xeca_link WHERE tp_order/.test(s)) return {rowCount: p[0] === tp ? 1 : 0, rows: p[0] === tp ? [JSON.parse(JSON.stringify(st.link))] : []};
        if (/^UPDATE xeca_link SET last_seq/.test(s)){ st.link.last_seq = Math.max(st.link.last_seq, p[1]); if (p[2]) st.link.xeca_status = p[2]; return {rowCount: 1, rows: []}; }
        if (/^UPDATE xeca_link SET last_error/.test(s)) return {rowCount: 1, rows: []};
        if (/^UPDATE xeca_link SET shortage/.test(s)){ st.link.shortage = JSON.parse(p[1]); return {rowCount: 1, rows: []}; }
        if (/^UPDATE xeca_link SET returned/.test(s)){ st.link.returned = JSON.parse(p[1]); return {rowCount: 1, rows: []}; }
        if (/FROM wh_inventory WHERE reference/.test(s)){ const r = st.receipts.find(x => x.reference === p[0]); return {rowCount: r ? 1 : 0, rows: r ? [r] : []}; }
        if (/FROM wh_warehouse_user/.test(s)) return {rowCount: 1, rows: [{x: 1}]};
        throw new Error(`câu SQL chưa giả lập: ${s.slice(0, 90)}`);
    }}};
    t.mock.method(Handler.prototype, 'init', async function(){
        Object.assign(this, {user: {username: 'svc-xeca'}, ctx: {user: {username: 'svc-xeca'}}, TpOrder: {findById: async id => ({id, status: TP.READY})},
            history: async a => { st.history.push(a); }, notify: async m => { st.notes.push(m); }});
        return this;
    });
    t.mock.method(shipOut, 'loadLink', async () => ({link: JSON.parse(JSON.stringify(st.link)), inv: {id: 9, source: 1}}));
    t.mock.method(shipOut, 'originLines', async () => groups());
    t.mock.method(shipOut, 'saveReport', async (d, id, no, lines) => { Object.assign(st.link, {shipped_report_no: no, shipped_lines: lines}); });
    t.mock.method(shipOut, 'returnDiff', async (d, ctx, id, items, enqueue) => {
        st.returnDiffCalls++;
        const next = st.link.shipped_report_no + 1;
        st.receipts.push({id: 800 + st.receipts.length, code: `NK${st.receipts.length + 1}`, status: 30, reference: `XECA-NL-${id}-${next}`, by: ctx.user.username});
        const returned = Object.assign({}, st.link.returned);
        for (const it of items){
            const k = sh.keyOf(it.source_line_id, it.lot);
            st.stock[k] = (st.stock[k] || 0) + it.qty;
            returned[k] = (returned[k] || 0) + it.qty;
        }
        st.link.returned = returned;
        await shipOut.saveReport(d, id, next, shipOut.reportLines(groups(), new Map(Object.entries(returned))));
        await enqueue({kind: 'stock_shipped', tp_order: id, report_no: next});
        return {receipt: st.receipts[st.receipts.length - 1].id, report_no: next};
    });
    t.mock.method(require('../worker'), 'enqueue', async (d, job) => { st.jobs.push(job); });
    const model = () => {
        const XecaLink = require('../models/xeca.link');
        const m = Object.create(XecaLink.prototype);
        m.db = Object.assign(db, {getModel: () => ({write: async h => { st.history.push(h.action); }})});
        m.context = {user: {username: 'admin', party_id: 1}};
        Object.defineProperty(m, 'user', {get: () => m.context.user});
        m.pool = db.pool;
        m._user_can = () => true;
        t.mock.method(m, '_check_ship', async id => Number(id));
        return m;
    };
    return {st, env, tp, db, model, event: () => send(env)};
}
const handleEventOf = w => handleEvent(w.db, w.event());

describe('YCBS-03 Gói J — đường thật phía Lilog: sự kiện XECA -> bộ xử lý -> thủ kho', () => {
    it('tệp mẫu sự kiện giống hệt bản XECA sinh (khi chạy cạnh mã XECA)', {skip: !fs.existsSync(path.resolve(__dirname, '../../../modules/xeca-khovan/test/fixtures/goi-j'))
        && 'không có mã XECA cạnh gói'}, () => {
        const xeca = path.resolve(__dirname, '../../../modules/xeca-khovan/test/fixtures/goi-j');
        const names = fs.readdirSync(xeca).sort();
        assert.deepEqual(fs.readdirSync(DIR).sort(), names);
        for (const f of names) assert.equal(fs.readFileSync(path.join(DIR, f), 'utf8'), fs.readFileSync(path.join(xeca, f), 'utf8'), f);
    });

    it('tiêu chí 1: DAU1L = 0 -> chờ duyệt, chuông thủ kho; duyệt -> nhập lại 12 đúng lô 66, báo XECA lần 2 (DAU1L còn 0)', async t => {
        const w = world(t, 'tc1_mot_mat_hang_bang_0');
        assert.deepEqual(await handleEventOf(w), {status: 'done'});
        assert.equal(w.st.link.shortage.state, 'pending');
        assert.deepEqual(w.st.link.shortage.lines.map(l => [l.product_code, l.lot, l.shipped, l.received, l.return_qty]), [['DAU1L', '66', 12, 0, 12]]);
        assert.match(w.st.notes[0], /Duyệt nhập lại hoặc Không đồng ý/);
        assert.equal(w.st.returnDiffCalls, 0);
        const r = await w.model().approve_shortage(w.tp);
        assert.deepEqual([r.report_no, w.st.stock['103:66'], w.st.receipts.length, w.st.receipts[0].by], [2, 12, 1, 'admin']);
        assert.deepEqual(w.st.jobs, [{kind: 'stock_shipped', tp_order: w.tp, report_no: 2}]);
        assert.deepEqual(w.st.link.shipped_lines.map(l => [l.source_line_id, l.qty]), [['101', 2], ['102', 48], ['103', 0], ['104', 20]]);
    });

    it('tiêu chí 2: 72 nhận 48 -> duyệt nhập lại 24, báo XECA số 48', async t => {
        const w = world(t, 'tc2_72_nhan_48');
        await handleEventOf(w);
        await w.model().approve_shortage(w.tp);
        assert.deepEqual([w.st.stock['201:65'], w.st.link.shipped_lines[0].qty], [24, 48]);
    });

    it('tiêu chí 3: cùng sự kiện gửi ba lần (sau khi duyệt) -> tồn tăng một lần, một phiếu nhập trả', async t => {
        const w = world(t, 'tc3_24_nhan_20');
        const ev = w.event();
        assert.deepEqual(await handleEvent(w.db, ev), {status: 'done'});
        await w.model().approve_shortage(w.tp);
        // Lần 2: hộp thư Lilog đã "done" -> trùng.
        assert.deepEqual(await handleEvent(w.db, ev), {status: 'duplicate'});
        // Lần 3: hộp thư bị xoá, seq lùi lại -> bộ xử lý chạy lại thật; lớp "theo lần báo" bỏ qua.
        w.st.inbox.delete(ev.event_id);
        w.st.link.last_seq = ev.payload.seq - 1;
        assert.deepEqual(await handleEvent(w.db, ev), {status: 'done'});
        assert.deepEqual([w.st.stock['301:65'], w.st.receipts.length, w.st.returnDiffCalls], [4, 1, 1]);
        assert.match(w.st.history[w.st.history.length - 1], /đã được xử lý, bỏ qua/);
    });

    it('tiêu chí 5: Lilog tắt (off) -> không nhập lại, nhãn "nhập lại tay", chuông thủ kho', async t => {
        const w = world(t, 'tc5_tat_lilog_2_nhan_1', 'off');
        await handleEventOf(w);
        assert.deepEqual([w.st.returnDiffCalls, w.st.link.shortage.state, sh.label(w.st.link).kind], [0, 'manual', 'manual']);
        assert.match(w.st.notes[0], /Nhập lại phần chênh/);
        await assert.rejects(w.model().approve_shortage(w.tp), /Không có báo thiếu chờ duyệt/);
    });

    it('chế độ auto (mã viết sẵn cho sau này): cùng sự kiện tiêu chí 2 -> tự nhập lại dưới tài khoản dịch vụ', async t => {
        const w = world(t, 'tc2_72_nhan_48', 'auto');
        await handleEventOf(w);
        assert.deepEqual([w.st.stock['201:65'], w.st.receipts[0].by, w.st.link.shortage.state], [24, 'svc-xeca', 'returned']);
    });

    it('kịch bản "Không đồng ý": lý do bắt buộc; không đổi tồn; gửi XECA shortage_declined kèm lý do', async t => {
        const w = world(t, 'kdy_6_nhan_4');
        await handleEventOf(w);
        const m = w.model();
        await assert.rejects(m.decline_shortage({tp_order: w.tp, reason: ''}), /Phải nhập lý do/);
        await m.decline_shortage({tp_order: w.tp, reason: 'Đã giao đủ, tài xế đếm nhầm'});
        assert.deepEqual([w.st.returnDiffCalls, w.st.link.shortage.state], [0, 'declined']);
        assert.deepEqual(w.st.jobs, [{kind: 'shortage_declined', tp_order: w.tp, report_no: 1, reason: 'Đã giao đủ, tài xế đếm nhầm', by: 'admin'}]);
    });

    it('kịch bản "mọi dòng bằng 0": duyệt -> nhập lại toàn bộ, KHÔNG báo xuất kho mới sang XECA', async t => {
        const w = world(t, 'zero_moi_dong_bang_0');
        await handleEventOf(w);
        assert.equal(w.st.link.shortage.all_zero, true);
        await w.model().approve_shortage(w.tp);
        assert.deepEqual([w.st.stock['701:1'], w.st.stock['702:67'], w.st.jobs.length], [1, 5, 0]);
        assert.match(sh.label(w.st.link).text, /đã nhập lại toàn bộ — BTCOM huỷ vận đơn/);
    });
});
