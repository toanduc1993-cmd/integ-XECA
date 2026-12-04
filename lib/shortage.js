/**
 * YCBS-03 Gói J — tài xế XECA báo thiếu ở bước 7 (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-J-bao-thieu-buoc-7.md).
 * Sự kiện transport_request.pickup_shortage {report_no, lines: [{source_line_id (dòng gốc), lot, shipped, received, …}], all_zero}.
 * (XECA không cho tài xế nhập vượt số đã xuất ở bước 7 — không có dòng "nhiều hơn".)
 * Thiết lập integ.xeca.pickup_shortage_mode:
 *   off (mặc định) — ghi lịch sử, báo thủ kho, thủ kho nhập lại tay ("Nhập lại phần chênh");
 *   approve        — chờ thủ kho kho tổng bấm "Duyệt nhập lại" (nhập lại dưới tài khoản thủ kho) hoặc "Không đồng ý" (báo XECA);
 *   auto           — nhập lại ngay dưới tài khoản dịch vụ.
 * Nhập lại luôn qua nghiệp vụ có sẵn lib/ship-out.js returnDiff. Chống nhập trùng ba lớp (plan + apply):
 *   1. theo lần báo xuất kho: Lilog đã có lần báo mới hơn report_no của sự kiện -> đã xử lý, bỏ qua;
 *   2. theo số đã nhập lại tích luỹ: số nhập lại = (số lần báo n − thực nhận) − phần đã nhập lại kể từ lần báo n;
 *   3. theo phiếu nhập trả: đã có phiếu tham chiếu XECA-NL-<vận đơn>-<n+1> (lần trước dừng giữa chừng) thì không tạo phiếu mới.
 */
const shipOut = require('./ship-out');
const settings = require('./settings');

const MODES = ['off', 'approve', 'auto'];
const STATE = {MANUAL: 'manual', PENDING: 'pending', RETURNED: 'returned', DECLINED: 'declined', DONE: 'done'};
const RECEIVED_STATUS = 30; // wh_inventory Hoàn thành
const REASON_MAX = 250;

const round3 = n => Math.round(Number(n || 0) * 1000) / 1000;
const keyOf = (line, lot) => `${line}:${lot == null || lot === '' ? null : String(lot)}`;

class ShortageError extends Error {
    constructor(details){
        const list = Array.isArray(details) ? details : [details];
        super(list.join('; '));
        this.code = 'SHORTAGE';
        this.details = list;
    }
}

function parseMode(v){
    const s = String(v == null ? '' : v).trim().toLowerCase();
    return MODES.includes(s) ? s : 'off';
}

async function readMode(db){
    return parseMode(await settings.read(db, settings.KEYS.SHORTAGE_MODE));
}

/**
 * Lớp 1 + 2: số cần nhập lại cho từng (dòng gốc, lô).
 * @param {object} link xeca_link (shipped_report_no, shipped_lines = lần báo hiện tại, returned = đã nhập lại tích luỹ)
 * @param {Array} groups lib/ship-out.js originLines (dòng gốc + dòng tách)
 * @param {{report_no, lines}} p dữ liệu sự kiện (hoặc bản ghi báo thiếu đã lưu)
 * @returns {{stale: boolean, items: Array<{source_line_id, lot, qty}>, rows: Array, errors: string[]}}
 */
function plan(link, groups, p){
    const reportNo = Number(p.report_no || 0);
    const current = Number(link.shipped_report_no || 0);
    if (current > reportNo) return {stale: true, items: [], rows: [], errors: []};
    if (current < reportNo) return {stale: false, items: [], rows: [], errors: [`Lilog đang ở lần báo xuất kho ${current}, sự kiện ghi lần ${reportNo}`]};
    const report = new Map((link.shipped_lines || []).map(l => [keyOf(l.source_line_id, l.lot), round3(l.qty)]));
    const original = new Map(shipOut.reportLines(groups).map(l => [keyOf(l.source_line_id, l.lot), round3(l.qty)]));
    const returned = link.returned || {};
    const items = [];
    const rows = [];
    const errors = [];
    for (const l of p.lines || []){
        const key = keyOf(l.source_line_id, l.lot);
        if (!report.has(key)){
            errors.push(`Dòng ${l.source_line_id} lô ${l.lot == null ? '(không lô)' : l.lot}: không có trong lần báo xuất kho ${current}`);
            continue;
        }
        const reported = report.get(key);
        const received = round3(l.received);
        if (received < 0 || received > reported) continue; // không thiếu (dòng nhiều hơn xử lý tay)
        const want = round3(reported - received);
        const returnedAtReport = round3((original.get(key) || reported) - reported);
        const since = Math.max(0, round3((Number(returned[key]) || 0) - returnedAtReport));
        const qty = round3(want - since);
        rows.push({source_line_id: String(l.source_line_id), lot: l.lot == null ? null : String(l.lot), product_code: l.product_code,
            product_name: l.product_name, unit: l.unit, shipped: reported, received, return_qty: want});
        if (qty > 0) items.push({source_line_id: String(l.source_line_id), lot: l.lot == null ? null : String(l.lot), qty});
    }
    return {stale: false, items, rows, errors};
}

/**
 * Lớp 3 + nhập lại. ctx = tài khoản thực hiện (thủ kho khi duyệt, tài khoản dịch vụ khi tự động).
 * report = false (mọi dòng bằng 0): không báo xuất kho lần mới sang XECA (XECA chờ BTCOM huỷ đơn).
 * @returns {{receipt, report_no, resumed?: boolean, nothing?: boolean}}
 */
async function apply(db, ctx, tpOrderId, items, {enqueue, report = true}){
    const q = (sql, params) => db.pool.query(sql, params).then(r => r.rows);
    const {link, inv} = await shipOut.loadLink(db, tpOrderId);
    const next = Number(link.shipped_report_no) + 1;
    const send = report ? enqueue : async () => {};
    const existing = (await q('SELECT id, code, status FROM wh_inventory WHERE reference = $1 ORDER BY id LIMIT 1',
        [`XECA-NL-${tpOrderId}-${next}`]))[0];
    if (!existing){
        if (!items.length) return {nothing: true, report_no: Number(link.shipped_report_no)};
        const r = await shipOut.returnDiff(db, ctx, tpOrderId, items, send);
        return {receipt: r.receipt, report_no: r.report_no};
    }
    // Lần trước dừng giữa chừng sau khi đã tạo và nhập phiếu: làm nốt, không tạo phiếu mới.
    if (Number(existing.status) !== RECEIVED_STATUS){
        throw new ShortageError(`Phiếu nhập trả ${existing.code} của lần trước chưa nhập kho xong — thủ kho kiểm phiếu trên Lilog`);
    }
    const returned = new Map(Object.entries(link.returned || {}));
    for (const it of items) returned.set(keyOf(it.source_line_id, it.lot), round3((Number(returned.get(keyOf(it.source_line_id, it.lot))) || 0) + it.qty));
    const ri = await shipOut.reportInputs(db, inv.id, link);
    const lines = shipOut.reportLines(ri.groups, returned, ri.opts);
    await db.pool.query('UPDATE xeca_link SET returned = $2, updated_at = NOW() WHERE tp_order = $1',
        [tpOrderId, JSON.stringify(Object.fromEntries(returned))]);
    await shipOut.saveReport(db, tpOrderId, next, lines);
    await send({kind: 'stock_shipped', tp_order: tpOrderId, report_no: next});
    return {receipt: existing.id, report_no: next, resumed: true};
}

async function save(db, tpOrderId, rec){
    await db.pool.query('UPDATE xeca_link SET shortage = $2, updated_at = NOW() WHERE tp_order = $1', [tpOrderId, JSON.stringify(rec)]);
}

/** Báo thiếu đang chờ thủ kho duyệt (chế độ approve) cho đúng lần báo xuất kho hiện tại. */
function isPending(link){
    const s = link && link.shortage;
    return !!s && s.state === STATE.PENDING && Number(s.report_no) === Number(link.shipped_report_no || 0);
}

/** Nhãn trên dòng vận đơn (null = không có gì để hiện). */
function label(link){
    const s = link && link.shortage;
    if (!s) return null;
    if (isPending(link)) return {kind: 'pending', text: s.all_zero ? 'Tài xế báo không có hàng nào — chờ duyệt nhập lại' : 'Tài xế báo thiếu — chờ duyệt nhập lại'};
    if (s.state === STATE.RETURNED){
        return {kind: 'returned', text: s.all_zero ? 'Tài xế báo không có hàng nào, đã nhập lại toàn bộ — BTCOM huỷ vận đơn'
            : `Tài xế báo thiếu, đã ${s.mode === 'auto' ? 'tự ' : ''}nhập lại — in tờ khai mới`};
    }
    // Nhãn "nhập lại tay" / "không đồng ý" chỉ còn ý nghĩa khi tài xế chưa nhận hàng (XECA còn ở "Tài xế XECA đã nhận việc").
    const beforePickup = !link.xeca_status || link.xeca_status === 'hn_accepted';
    if (!beforePickup) return null;
    if (s.state === STATE.MANUAL && Number(s.report_no) === Number(link.shipped_report_no || 0)) return {kind: 'manual', text: 'Tài xế báo thiếu — thủ kho nhập lại tay ("Nhập lại phần chênh")'};
    if (s.state === STATE.DECLINED && Number(s.report_no) === Number(link.shipped_report_no || 0)){
        return {kind: 'declined', text: `Thủ kho không đồng ý số báo thiếu: ${s.declined_reason || ''}`.trim()};
    }
    return null;
}

module.exports = {MODES, STATE, REASON_MAX, ShortageError, parseMode, readMode, plan, apply, save, isPending, label, keyOf};
