/**
 * YCBS-03 đợt 3, Gói D (mục 6.4) — "Đổi người nhận" của vận đơn chặng 2 chưa giao xong (quyền integ_xeca_manage).
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-D-nguoi-nhan.md mục 3.
 *  - Chỉ họ tên, số điện thoại, ghi chú; qua cùng các kiểm tra người nhận ở mục 2.5 (lib/drop-check.js).
 *  - Vận đơn còn Nháp: ghi bằng hàm của Lilog (tp.order.write). Vận đơn đã khoá (Sẵn sàng trở đi): lưu ở bảng của gói
 *    (xeca_link.receiver_override) — gói không sửa bảng của Lilog. Lịch sử vận đơn qua hàm lịch sử của Lilog (trước / sau).
 *  - Gửi XECA transport_request.receiver_updated qua hàng đợi gửi hiện có (lib/push.js), có gửi lại khi lỗi.
 *  - Chỉ khi bật integ.xeca.receiver_update (mặc định tắt). XECA Kho vận đợt 3 phải lên trước (XECA cũ không biết sự kiện này).
 */
const settings = require('./settings');
const dropCheck = require('./drop-check');

const ORDER = {DRAFT: 1, CANCELLED: 99};
// Trạng thái XECA chặng 2 đã giao xong / đóng — không đổi người nhận nữa.
const DONE = ['delivered', 'completed', 'archived', 'returned', 'cancelled', 'rejected'];

class ReceiverError extends Error {}

/** Người nhận hiện hành của vận đơn: bảng của gói (nếu đã đổi khi khoá) hoặc vận đơn Lilog. */
function current(order, link){
    const o = link && link.receiver_override;
    return o && (o.name || o.phone)
        ? {name: o.name || '', phone: o.phone || '', note: o.note || '', source: 'xeca_link'}
        : {name: order.receiver_name || '', phone: order.receiver_phone || '', note: '', source: 'tp_order'};
}

/** Lỗi khi không đổi được — null nếu đổi được (dùng cho nút trên màn hình và kiểm ở máy chủ). */
function block(link, orderStatus){
    if (!link || Number(link.leg) !== 2) return 'Chỉ đổi người nhận cho vận đơn chặng 2';
    if (!link.xeca_request_id) return 'Vận đơn chưa tới XECA';
    if (Number(orderStatus) === ORDER.CANCELLED) return 'Vận đơn đã huỷ';
    if (DONE.includes(link.xeca_status)) return 'Đơn XECA đã giao xong hoặc đã đóng — không đổi người nhận';
    return null;
}

/**
 * @param {object} db
 * @param {object} ctx context người thực hiện
 * @param {{tp_order, name, phone, note}} input
 * @param {(job) => Promise} enqueue xếp gửi XECA
 */
async function updateReceiver(db, ctx, input, enqueue){
    if (!(await settings.readBool(db, settings.KEYS.RECEIVER_UPDATE))) throw new ReceiverError('Chưa bật "Đổi người nhận" (integ.xeca.receiver_update)');
    const id = parseInt(input.tp_order, 10);
    const order = (await db.pool.query('SELECT id, code, status, drop_point, receiver_name, receiver_phone FROM tp_order WHERE id = $1', [id])).rows[0];
    if (!order) throw new ReceiverError(`Không có vận đơn ${input.tp_order}`);
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [id])).rows[0];
    const b = block(link, order.status);
    if (b) throw new ReceiverError(b);
    const name = String(input.name || '').trim();
    const phone = String(input.phone || '').trim();
    const note = String(input.note || '').trim().slice(0, 250);
    if (!name || !phone) throw new ReceiverError('Nhập họ tên và số điện thoại người nhận');
    const {dropFacts} = require('./create-request');
    const chk = await dropCheck.check(db, await dropFacts(db, order.drop_point, name, phone));
    if (chk.errors.length) throw new ReceiverError(chk.errors.join('; '));
    const before = current(order, link);
    const after = {name, phone, note};
    let stored;
    if (Number(order.status) === ORDER.DRAFT){
        // Vận đơn còn sửa được: hàm ghi của Lilog.
        await db.getModel('tp.order', ctx).write({id, receiver_name: name, receiver_phone: phone});
        stored = 'tp_order';
    } else {
        await db.pool.query('UPDATE xeca_link SET receiver_override = $2, updated_at = NOW() WHERE tp_order = $1',
            [id, JSON.stringify(Object.assign({}, after, {at: new Date().toISOString(), by: ctx.user && ctx.user.username}))]);
        stored = 'xeca_link';
    }
    await db.getModel('tp.order.history', ctx).write({tporder: id, category: 'xeca', action: 'XECA: đổi người nhận',
        who: ctx.user && ctx.user.username, info: {before, after, stored, warnings: chk.warnings.length ? chk.warnings : undefined}});
    await enqueue({kind: 'receiver_updated', tp_order: id});
    return {tp_order: id, stored, before, after, warnings: chk.warnings};
}

module.exports = {updateReceiver, current, block, ReceiverError, DONE};
