/**
 * Trạng thái phía XECA của vận đơn (xeca_link.xeca_status) — YCBS-03 Gói H (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-H-van-don-cho-xac-nhan.md).
 * Quy tắc chung cho mọi màn hình / số đếm trong mục XECA: đơn CHỜ đối tác xác nhận và đơn BỊ TỪ CHỐI không tính là đang vận chuyển.
 *
 * Tên tiếng Việt chép từ xecakhovan/modules/xeca-khovan/lib/state-machine.js STATUS_TEXT_TPL (gói không require ra ngoài) —
 * sửa bên đó thì sửa ở đây; test/test_link_status.js so khoá hai bảng khi chạy cạnh mã XECA.
 */
const STATUS_TEXT_TPL = {
    waiting_confirm: 'Chờ {p} xác nhận',
    confirmed: '{p} đã xác nhận',
    rejected: '{p} từ chối',
    scheduled: 'Đã có lịch nhận',
    hn_assigned: 'Đã phân công tài xế XECA',
    hn_accepted: 'Tài xế XECA đã nhận việc',
    picked_up: 'Đang chuyển ra bến',
    awaiting_handover: 'Chờ {p} nhận tại bến',
    handed_over: '{p} đã nhận tại bến',
    handover_refused: 'Từ chối nhận tại bến',
    in_transit: 'Đang về kho {p}',
    awaiting_stock_in: 'Chờ nhập kho',
    closed: 'Đã nhập kho {p}',
    assigned: 'Đã gán tài xế giao',
    shipped: 'Đã xuất kho – đang giao',
    delivered: 'Đã giao – chờ biên bản',
    returned: 'Trả về kho',
    completed: 'Hoàn tất',
    archived: 'Đã nhận 02 liên',
    cancelled: 'Đã huỷ',
};

const WAITING = 'waiting_confirm';
const REJECTED = 'rejected';
const CANCELLED = 'cancelled';
/** Đối tác đã xác nhận: mọi trạng thái sau "Chờ xác nhận", trừ từ chối / huỷ. */
const CONFIRMED_STATUSES = Object.keys(STATUS_TEXT_TPL).filter(s => ![WAITING, REJECTED, CANCELLED].includes(s));

/** Thẻ trên màn "Vận đơn gửi XECA" (quyết định 1: thẻ "other" không tính vào ba thẻ chính). */
const TABS = {
    waiting: {text: 'Chờ đối tác xác nhận', statuses: [WAITING]},
    rejected: {text: 'Đối tác từ chối', statuses: [REJECTED]},
    confirmed: {text: 'Đã xác nhận', statuses: CONFIRMED_STATUSES},
    other: {text: 'Chưa gửi / đã huỷ', statuses: null}, // rỗng (chưa gửi được, nháp, lỗi gửi), cancelled, trạng thái lạ
};
const DEFAULT_TAB = 'confirmed';

const ORDER_CANCELLED = 99; // tp.order Huỷ
/**
 * Thẻ của vận đơn. Vận đơn Lilog đã huỷ luôn ở "Chưa gửi / đã huỷ", kể cả khi XECA chưa nhận được sự kiện huỷ (đang gửi lại) và
 * xeca_status vẫn là rejected / waiting_confirm — không còn việc gì cho đối tác hay BTCOM ở ba thẻ chính.
 */
function tabOf(status, orderStatus){
    if (Number(orderStatus) === ORDER_CANCELLED) return 'other';
    for (const [key, t] of Object.entries(TABS)) if (t.statuses && t.statuses.includes(status)) return key;
    return 'other';
}

const isConfirmed = status => CONFIRMED_STATUSES.includes(status);

/** Nhãn trạng thái; partner = đối tác của kho trung chuyển (xeca_hub.partner), không có thì "đối tác". */
function statusText(status, partner){
    if (!status) return 'Chưa gửi XECA';
    const tpl = STATUS_TEXT_TPL[status];
    if (!tpl) return status;
    const text = tpl.replace('{p}', String(partner || '').trim() || 'đối tác');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Điều kiện SQL cho một thẻ (xeca_status ở `col`, trạng thái vận đơn Lilog ở `orderCol`) — giá trị tham số trả kèm. Khớp tabOf. */
function tabWhere(tab, col = 'k.xeca_status', orderCol = 'o.status'){
    const t = TABS[tab] || TABS[DEFAULT_TAB];
    if (t.statuses) return {sql: `${col} = ANY($1::text[]) AND COALESCE(${orderCol}, 0) <> ${ORDER_CANCELLED}`, params: [t.statuses]};
    const known = [].concat(...Object.values(TABS).filter(x => x.statuses).map(x => x.statuses));
    return {sql: `(${orderCol} = ${ORDER_CANCELLED} OR ${col} IS NULL OR NOT (${col} = ANY($1::text[])))`, params: [known]};
}

/**
 * Lỗi khi thao tác cần đối tác đã xác nhận ("Xuất kho XECA", "In tờ khai") — null nếu được làm.
 * @param {{xeca_status, reject_reason?}} link
 */
function notConfirmedError(link){
    if (isConfirmed(link && link.xeca_status)) return null;
    if (link && link.xeca_status === REJECTED){
        return `Đối tác đã từ chối${link.reject_reason ? `: ${link.reject_reason}` : ''} — huỷ hoặc gửi lại vận đơn`;
    }
    if (link && link.xeca_status === CANCELLED) return 'Đơn XECA đã huỷ';
    return 'Đối tác chưa xác nhận';
}

/**
 * Chặng 1: trạng thái XECA còn "Xuất kho XECA" được — đối tác đã xác nhận, tài xế XECA CHƯA nhận hàng (XECA chỉ nhận báo xuất kho ở
 * "Tài xế XECA đã nhận việc"; sau "Đang chuyển ra bến" thì hàng đã rời kho, xuất thêm làm lệch tồn — lỗi kiểm thử lab 03/12/2026).
 */
const SHIP_OUT_STATUSES = ['confirmed', 'scheduled', 'hn_assigned', 'hn_accepted'];

/**
 * Lỗi khi "Xuất kho XECA" không còn được làm theo trạng thái XECA — null nếu được. Chưa xác nhận: như notConfirmedError; đã qua bước
 * nhận hàng: câu nêu trạng thái hiện tại.
 * @param {{xeca_status, reject_reason?, partner?}} link
 */
function shipOutBlock(link){
    const notConfirmed = notConfirmedError(link);
    if (notConfirmed) return notConfirmed;
    if (SHIP_OUT_STATUSES.includes(link.xeca_status)) return null;
    return `Đơn XECA đang ở "${statusText(link.xeca_status, link.partner)}" — tài xế XECA đã nhận hàng, không "Xuất kho XECA" được nữa`;
}

/** Chặng 1 đã "Xuất kho XECA" (có dòng đã báo): "Gửi lại" chỉ gửi lại báo xuất kho (worker.resend). */
const shipReported = link => !!link && Number(link.leg) === 1 && Number(link.shipped_report_no) > 0 && (link.shipped_lines || []).length > 0;

/**
 * Chặng 1: Kho trung chuyển đã nhập kho xong (XECA bước 12 — "Đã nhập kho"): phần đã xuất mà kho trung chuyển không nhận còn ở
 * trạng thái đã xuất trên phiếu chuyển kho, mới chốt là hao hụt được (lib/handlers.js stocked_in).
 */
const STOCKED_STATUSES = ['closed', 'completed', 'archived'];

/**
 * Lỗi khi "Chốt chênh lệch" (wh.inventory.close_shortage của Lilog) chưa được làm — null nếu được. Lỗi kiểm thử lab 03/12/2026 số 6:
 * nút hiện cả khi chưa xuất kho; hàng đang trên đường mà chốt thì thành hao hụt sai.
 * @param {object} link xeca_link
 * @param {boolean} unreceived phiếu còn dòng đã xuất chưa nhận (wh_inventory_line trạng thái đã xuất)
 */
function closeShortageBlock(link, unreceived){
    if (!link || Number(link.leg) !== 1) return 'Chỉ chốt chênh lệch cho đơn giao kho (chặng 1)';
    if (!shipReported(link)) return 'Chưa "Xuất kho XECA" — chưa có gì để chốt chênh lệch';
    if (!STOCKED_STATUSES.includes(link.xeca_status)){
        return `Đơn XECA đang ở "${statusText(link.xeca_status, link.partner)}" — chỉ chốt chênh lệch sau khi kho trung chuyển nhập kho xong (bước 12)`;
    }
    if (!unreceived) return 'Không có dòng đã xuất nào chờ nhận để chốt';
    return null;
}

/** Lệch kho (bước 4.3): Lilog đã xuất kho, XECA chưa nhận báo xuất kho — lý do ở ship_report_error. */
const shipReportPending = link => shipReported(link) && !!link.ship_report_error;

/**
 * "Gửi lại" (YCBS-03 Gói H, quyết định 01/12/2026 lần 2) — null nếu được gửi lại, không thì câu giải thích.
 *  - Chỉ khi lần gửi gần nhất bị lỗi (last_error; chặng 1 đã xuất kho: báo xuất kho chưa tới XECA).
 *  - Đơn đối tác đã xác nhận mà vận đơn còn Sẵn sàng: gửi lại thành transport_request.updated, XECA đưa đơn về "Chờ đối tác xác nhận"
 *    và gỡ tài xế — từ chối. Lỗi của sự kiện XECA gửi sang (vd nhận hàng) do XECA tự gửi lại, không cần nút này.
 *  - Huỷ (vận đơn Lilog đã huỷ) vẫn gửi lại được dù đối tác đã xác nhận.
 * @param {object} link xeca_link
 * @param {number} orderStatus tp_order.status
 */
function resendBlock(link, orderStatus){
    if (!link) return 'Vận đơn chưa gửi sang XECA';
    if (shipReported(link)){
        return link.last_error || link.ship_report_error ? null : 'XECA đã nhận báo xuất kho — không cần gửi lại';
    }
    if (link.xeca_status === REJECTED) return 'Đối tác đã từ chối — dùng "Gửi lại không sửa" (nhập lý do) hoặc "Sửa và gửi lại"';
    if (!link.last_error) return 'Lần gửi gần nhất không lỗi — không cần gửi lại';
    if (Number(orderStatus) !== ORDER_CANCELLED && link.xeca_request_id && isConfirmed(link.xeca_status)){
        return 'Đối tác đã xác nhận — gửi lại sẽ đưa đơn XECA về "Chờ đối tác xác nhận" và gỡ tài xế, nên không gửi lại. ' +
            'Lỗi khi nhận sự kiện của XECA: XECA tự gửi lại sự kiện đó';
    }
    return null;
}

module.exports = {STATUS_TEXT_TPL, CONFIRMED_STATUSES, TABS, DEFAULT_TAB, WAITING, REJECTED, CANCELLED, ORDER_CANCELLED, tabOf, isConfirmed,
    statusText, tabWhere, notConfirmedError, SHIP_OUT_STATUSES, shipOutBlock, STOCKED_STATUSES, closeShortageBlock, shipReported, shipReportPending, resendBlock};
