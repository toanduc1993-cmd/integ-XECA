/**
 * YCBS-03 đợt 3, Phần 2, việc 10 (C1) — tự đóng phần đã nhập lại kho tổng còn treo trên phiếu chuyển kho.
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md mục 1.
 *
 * Sau "Duyệt nhập lại" (Gói J) hoặc "Nhập lại phần chênh", hàng đã về kho tổng bằng phiếu nhập trả (XECA-NL-<vận đơn>-<n>) nhưng phiếu chuyển kho
 * vẫn giữ phần đó ở trạng thái "Đã xuất". Khi kho trung chuyển nhập kho xong (bước 12), gói gọi hàm chốt chênh lệch có sẵn của Lilog
 * (wh.inventory.close_shortage) cho đúng các dòng còn treo, lý do ghi mã phiếu nhập trả.
 *  - Chỉ khi bật integ.xeca.auto_close_returned (mặc định tắt).
 *  - Theo từng (dòng gốc, lô): chỉ đóng khi số còn treo BẰNG số đã nhập lại; còn treo nhiều hơn (có hàng mất thật) thì để người dùng chốt tay.
 *  - Gọi lại nhiều lần không làm gì thêm (dòng đã đóng không còn "Đã xuất").
 *  - Lỗi (vd tài khoản dịch vụ thiếu quyền wh_inv_close_shortage) không ném ra ngoài: ghi lịch sử, báo chuông.
 * Hạn chế đã biết: lịch sử phiếu Lilog vẫn ghi "Chốt chênh lệch (hao hụt)" (mã Lilog).
 * Gói chỉ đọc bảng Lilog; mọi thay đổi qua hàm của Lilog (close_shortage, tp.order.history, sys.notification).
 */
const settings = require('./settings');
const {LINE_STATUS} = require('./payload');
const linkStatus = require('./link-status');

const EPS = 0.001;
const round3 = n => Math.round(Number(n) * 1000) / 1000;
const HISTORY_OK = 'XECA: tự đóng phần đã nhập lại kho tổng trên phiếu chuyển kho';
const HISTORY_FAIL = 'XECA: chưa tự đóng được phần đã nhập lại kho tổng trên phiếu chuyển kho';

/** "dòng gốc:lô" -> {origin, lot} (lô "null" = không lô). */
function splitKey(key){
    const i = String(key).indexOf(':');
    return {origin: String(key).slice(0, i), lot: String(key).slice(i + 1)};
}

/**
 * Kế hoạch đóng (thuần — kiểm thử). groups: lib/ship-out.js originLines; returned: xeca_link.returned ("dòng gốc:lô" -> số theo đơn vị dòng gốc).
 * @returns {{close: {key, line_ids: number[], qty: number}[], skip: {key, returned: number, hanging: number}[]}}
 */
function plan(groups, returned){
    const close = [];
    const skip = [];
    for (const [key, raw] of Object.entries(returned || {})){
        const qty = round3(raw);
        if (!(qty > EPS)) continue;
        const {origin, lot} = splitKey(key);
        const g = groups.find(x => String(x.origin.id) === origin);
        if (!g) continue;
        const o = g.origin;
        const ratio = Number(o.qty_base) > 0 ? Number(o.quantity) / Number(o.qty_base) : 1;
        const lines = g.lines.filter(l => l.status === LINE_STATUS.SHIPPED && String(l.batch_id == null ? null : l.batch_id) === lot);
        const hanging = round3(lines.reduce((s, l) => s + Number(l.qty_base) * ratio, 0));
        if (hanging <= EPS) continue; // đã đóng (hoặc chưa có gì treo)
        if (Math.abs(hanging - qty) <= EPS) close.push({key, line_ids: lines.map(l => l.id), qty});
        else skip.push({key, returned: qty, hanging});
    }
    return {close, skip};
}

async function history(db, ctx, tpOrderId, action, info){
    await db.getModel('tp.order.history', ctx).write({tporder: tpOrderId, category: 'xeca', action,
        who: ctx && ctx.user && ctx.user.username, info: info || {}});
}

/**
 * Đóng phần đã nhập lại còn treo của một vận đơn chặng 1.
 * @param {object} db
 * @param {object} ctx context người thực hiện (tài khoản dịch vụ khi nhận sự kiện nhập kho; thủ kho khi nhập lại)
 * @param {number} tpOrderId
 * @param {{stocked?: boolean}} [opts] stocked = gọi ngay sau khi xử lý sự kiện nhập kho trung chuyển (trạng thái chưa kịp cập nhật)
 * @returns {Promise<{skipped?: string, closed?: number, line_ids?: number[], skip?: Array, failed?: string}>}
 */
async function closeReturned(db, ctx, tpOrderId, opts = {}){
    if (!(await settings.readBool(db, settings.KEYS.AUTO_CLOSE_RETURNED))) return {skipped: 'off'};
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [tpOrderId])).rows[0];
    if (!link || Number(link.leg) !== 1 || !link.inventory) return {skipped: 'leg'};
    if (!Object.keys(link.returned || {}).length) return {skipped: 'no_return'};
    if (!opts.stocked && !linkStatus.STOCKED_STATUSES.includes(link.xeca_status)) return {skipped: 'not_stocked'};
    const shipOut = require('./ship-out');
    const p = plan(await shipOut.originLines(db, link.inventory), link.returned);
    const push = require('./push');
    const inv = (await db.pool.query('SELECT code FROM wh_inventory WHERE id = $1', [link.inventory])).rows[0] || {};
    if (p.skip.length){
        await push.notifyUsers(db, tpOrderId, `[XECA] Phiếu ${inv.code || link.inventory}: phần còn treo nhiều hơn số đã nhập lại kho tổng ` +
            `(${p.skip.map(s => `dòng ${s.key}: treo ${s.hanging}, đã nhập lại ${s.returned}`).join('; ')}) — kiểm hàng rồi bấm "Chốt chênh lệch"`)
            .catch(() => {});
    }
    if (!p.close.length) return {closed: 0, skip: p.skip};
    const slips = (await db.pool.query(
        "SELECT code, reference FROM wh_inventory WHERE reference LIKE $1 ORDER BY id", [`XECA-NL-${tpOrderId}-%`])).rows;
    const reason = `Đã nhập lại kho tổng — phiếu ${slips.map(s => `${s.code} (${s.reference})`).join(', ') || 'nhập trả XECA'}`;
    const lineIds = p.close.flatMap(c => c.line_ids);
    const info = {inventory: inv.code, lines: p.close, return_slips: slips.map(s => s.code), reason};
    try {
        await db.getModel('wh.inventory', ctx).close_shortage(link.inventory, lineIds, reason);
    } catch (e){
        const msg = String((e && e.message) || e);
        await history(db, ctx, tpOrderId, HISTORY_FAIL, Object.assign(info, {error: msg})).catch(() => {});
        await push.notifyUsers(db, tpOrderId, `[XECA] Chưa tự đóng được phần đã nhập lại kho tổng trên phiếu ${inv.code || link.inventory}: ${msg}` +
            ' — cấp quyền "Chốt chênh lệch" (wh_inv_close_shortage) cho tài khoản dịch vụ, hoặc bấm "Chốt chênh lệch" với lý do: ' + reason)
            .catch(() => {});
        return {failed: msg, skip: p.skip};
    }
    await history(db, ctx, tpOrderId, HISTORY_OK, info).catch(() => {});
    return {closed: lineIds.length, line_ids: lineIds, reason, skip: p.skip};
}

module.exports = {closeReturned, plan, HISTORY_OK, HISTORY_FAIL};
