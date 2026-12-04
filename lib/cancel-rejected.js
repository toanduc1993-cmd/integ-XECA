/**
 * Vận đơn bị đối tác từ chối — "Huỷ", "Sửa và gửi lại", "Gửi lại không sửa" (YCBS-03 Gói H §3.5, quyết định 2, 3, 7; kiểm trên bộ giả lập
 * §10 — xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-H-van-don-cho-xac-nhan.md).
 *
 * Chỉ dùng hàm có sẵn của Lilog: tp.order.reset_status / cancel, wh.inventory.release / cancel, tp.order.history.write. Mỗi hàm tự commit
 * riêng nên "Huỷ" là chuỗi bước, mỗi bước đọc trạng thái hiện tại và BỎ QUA nếu đã xong (hàm của Lilog báo lỗi khi chạy lại):
 *   1. vận đơn Sẵn sàng → Nháp      (reset_status)      chỉ khi 20
 *   2. vận đơn Nháp → Huỷ            (cancel)            chỉ khi 1 — push.js gửi transport_request.cancelled, XECA đóng đơn
 *   3. nhả dòng đang giữ             (release)           chỉ dòng trạng thái 9; KHÔNG gọi với danh sách rỗng (lỗi khoá ngoại)
 *   4. phiếu do gói tạo: huỷ dòng    (wh.inventory.cancel) chỉ dòng 1 / 11; phiếu xuất kho có sẵn (b14) giữ nguyên
 * Nhả lô SAU khi huỷ vận đơn: dừng giữa chừng thì vận đơn không còn "Sẵn sàng" mà không giữ lô. Bấm lại "Huỷ" làm tiếp bước còn thiếu.
 */
const R = require('./request');
const {REJECTED} = require('./link-status');

const TP = {DRAFT: 1, READY: 20, CANCELLED: 99};
const LINE = {NEW: 1, SHIPPABLE: 11, ON_HOLD: 9};
const LOCK_NS = 842031; // pg_try_advisory_lock(LOCK_NS, tp_order): hai lần bấm cùng lúc không chạy chồng
const REASON_MAX = 250;

class RejectedError extends Error {}

/**
 * Vận đơn gửi XECA bị lỗi, CHƯA tới XECA (không có xeca_request_id, có last_error), vận đơn còn Nháp / Sẵn sàng — vd mặt hàng thiếu
 * khối lượng (lỗi kiểm thử lab 03/12/2026 số 5). "Huỷ" ở đây như đơn bị từ chối; huỷ vận đơn chưa tới XECA thì không gửi gì sang XECA
 * (lib/push.js: huỷ chỉ gửi khi đã có xeca_request_id).
 */
const unsentFailed = (link, orderStatus) => !!link && !link.xeca_request_id && !!link.last_error &&
    [TP.DRAFT, TP.READY].includes(Number(orderStatus));

/** Giữ khoá theo vận đơn trong lúc chạy fn (khoá trên một kết nối riêng; các hàm Lilog dùng kết nối của chúng). */
async function withOrderLock(db, tpOrderId, fn){
    const client = await db.pool.connect();
    try {
        const got = (await client.query('SELECT pg_try_advisory_lock($1, $2) AS ok', [LOCK_NS, tpOrderId])).rows[0].ok;
        if (!got) throw new RejectedError('Vận đơn đang được xử lý — thử lại sau ít giây');
        try {
            return await fn();
        } finally {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NS, tpOrderId]).catch(() => {});
        }
    } finally {
        client.release();
    }
}

async function load(db, tpOrderId){
    const row = (await db.pool.query(
        `SELECT k.*, o.status AS order_status, o.code AS order_code, i.reference AS inv_reference, i.code AS inv_code
         FROM xeca_link k JOIN tp_order o ON o.id = k.tp_order LEFT JOIN wh_inventory i ON i.id = k.inventory
         WHERE k.tp_order = $1`, [tpOrderId])).rows[0];
    if (!row) throw new RejectedError(`Vận đơn ${tpOrderId} chưa gửi XECA`);
    return row;
}

const orderStatus = async (db, id) => (await db.pool.query('SELECT status FROM tp_order WHERE id = $1', [id])).rows[0].status;
const linesWith = async (db, inv, statuses) => (await db.pool.query(
    'SELECT id FROM wh_inventory_line WHERE inventory = $1 AND status = ANY($2::int[]) ORDER BY id', [inv, statuses])).rows;
/** Phiếu do gói tạo riêng cho lệnh ("Tạo yêu cầu XECA" — reference XECA-REQ-…); phiếu xuất kho có sẵn (b14) mang mã của BTCOM. */
const ownInventory = row => String(row.inv_reference || '').startsWith(R.REF_PREFIX);

async function history(db, ctx, tpOrderId, action, info){
    await db.getModel('tp.order.history', ctx).write({tporder: tpOrderId, category: 'xeca', action,
        who: ctx.user && ctx.user.username, info: info || {}});
}

function cleanReason(reason, required){
    const r = String(reason == null ? '' : reason).trim();
    if (required && !r) throw new RejectedError('Nhập lý do');
    if (r.length > REASON_MAX) throw new RejectedError(`Lý do tối đa ${REASON_MAX} ký tự`);
    return r;
}

/**
 * "Huỷ": vận đơn đối tác đã từ chối, vận đơn gửi XECA bị lỗi chưa tới XECA (unsentFailed) — hoặc làm tiếp lần huỷ trước bị dừng giữa
 * chừng (vận đơn đã huỷ mà còn dòng giữ / dòng chưa huỷ).
 * @returns {{tp_order, steps: string[], inventory_kept: boolean}}
 */
async function cancelRejected(db, ctx, tpOrderId, reason){
    const why = cleanReason(reason, false);
    return withOrderLock(db, tpOrderId, async () => {
        const row = await load(db, tpOrderId);
        const unsent = unsentFailed(row, row.order_status);
        if (row.xeca_status !== REJECTED && row.order_status !== TP.CANCELLED && !unsent){
            throw new RejectedError('Chỉ huỷ ở đây vận đơn đối tác đã từ chối, hoặc vận đơn gửi XECA bị lỗi chưa tới XECA');
        }
        const TpOrder = db.getModel('tp.order', ctx);
        const Inv = db.getModel('wh.inventory', ctx);
        const steps = [];
        if (await orderStatus(db, tpOrderId) === TP.READY){
            await TpOrder.reset_status(tpOrderId);
            steps.push('draft');
        }
        if (await orderStatus(db, tpOrderId) === TP.DRAFT){
            await TpOrder.cancel(tpOrderId);
            steps.push('cancel');
        }
        if (row.inventory){
            const held = await linesWith(db, row.inventory, [LINE.ON_HOLD]);
            if (held.length){
                await Inv.release(held.map(l => ({id: l.id})));
                steps.push('release');
            }
            if (ownInventory(row)){
                const open = await linesWith(db, row.inventory, [LINE.NEW, LINE.SHIPPABLE]);
                if (open.length){
                    await Inv.cancel(row.inventory, open.map(l => ({id: l.id})));
                    steps.push('cancel_inventory');
                }
            }
        }
        if (steps.length){
            await history(db, ctx, tpOrderId, unsent ? 'XECA: huỷ vận đơn gửi XECA bị lỗi (chưa tới XECA)' : 'XECA: huỷ vận đơn bị đối tác từ chối',
                {reason: why || undefined, steps, inventory: row.inv_code, inventory_kept: !ownInventory(row),
                    reject_reason: row.reject_reason || undefined, send_error: unsent ? row.last_error : undefined});
        }
        return {tp_order: tpOrderId, steps, inventory_kept: !ownInventory(row)};
    });
}

/** "Sửa và gửi lại": vận đơn về Nháp, GIỮ LÔ; người dùng sửa trên form vận đơn của Lilog rồi bấm "Thử lại" (continue_request). */
async function reopenRejected(db, ctx, tpOrderId){
    return withOrderLock(db, tpOrderId, async () => {
        const row = await load(db, tpOrderId);
        if (row.xeca_status !== REJECTED) throw new RejectedError('Chỉ sửa và gửi lại vận đơn đối tác đã từ chối');
        if (row.order_status === TP.READY){
            await db.getModel('tp.order', ctx).reset_status(tpOrderId);
            await history(db, ctx, tpOrderId, 'XECA: về Nháp để sửa và gửi lại sau khi đối tác từ chối', {reject_reason: row.reject_reason || undefined});
        } else if (row.order_status !== TP.DRAFT){
            throw new RejectedError('Vận đơn không còn ở trạng thái sửa được');
        }
        return {tp_order: tpOrderId, status: 'draft'};
    });
}

/**
 * "Gửi lại không sửa": bắt buộc lý do, ghi lịch sử, gửi lại XECA (transport_request.updated kèm lý do — XECA đưa đơn về "Chờ đối tác
 * xác nhận", đối tác thấy lý do ở điểm kiểm source_update).
 * @param {(db, tpOrderId, opts) => Promise} resend worker.resend
 */
async function resendRejected(db, ctx, tpOrderId, reason, resend){
    const why = cleanReason(reason, true);
    return withOrderLock(db, tpOrderId, async () => {
        const row = await load(db, tpOrderId);
        if (row.xeca_status !== REJECTED) throw new RejectedError('Chỉ gửi lại vận đơn đối tác đã từ chối');
        if (row.order_status !== TP.READY){
            throw new RejectedError(row.order_status === TP.DRAFT ? 'Vận đơn đang Nháp — sửa xong bấm "Thử lại"' : 'Vận đơn không còn Sẵn sàng');
        }
        await history(db, ctx, tpOrderId, 'XECA: gửi lại không sửa sau khi đối tác từ chối', {reason: why, reject_reason: row.reject_reason || undefined});
        await resend(db, tpOrderId, {reason: why});
        return {tp_order: tpOrderId, queued: true};
    });
}

module.exports = {cancelRejected, reopenRejected, resendRejected, withOrderLock, ownInventory, unsentFailed, RejectedError, TP, LINE, LOCK_NS, REASON_MAX};
