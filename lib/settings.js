/**
 * Khoá cấu hình (res.setting) của module integ-xeca. Thông tin kết nối (URL, tài khoản, token)
 * KHÔNG nằm ở đây mà trong Service Provider (providers/xeca-khovan.js).
 */
const KEYS = {
    PROVIDER: 'integ.xeca.provider',          // id bản ghi sys.service.provider
    SERVICE_USER: 'integ.xeca.service_user',  // username xử lý sự kiện từ XECA
    // YCBS-03 Gói H (bước 4.3, phương án A): true = chặng 1 chỉ "Xuất kho XECA" sau khi tài xế XECA nhận việc (b6). Mặc định false.
    REQUIRE_DRIVER: 'integ.xeca.require_driver_accepted',
    // YCBS-03 Gói J: tài xế XECA báo thiếu ở bước 7 — off (mặc định) / approve (thủ kho duyệt nhập lại) / auto (tự nhập lại).
    SHORTAGE_MODE: 'integ.xeca.pickup_shortage_mode',
    // YCBS-03 Gói C: ô "Tổng số kiện thực giao" khi "Xuất kho XECA" (gửi kèm báo xuất kho); chặn tạo yêu cầu khi mặt hàng thiếu quy cách.
    HANDOVER_PACKS_INPUT: 'integ.xeca.handover_packs_input',
    BLOCK_MISSING_PACK: 'integ.xeca.block_missing_pack',
    // YCBS-03 đợt 3 (Phần 2, việc 10 — C1): tự đóng phần đã nhập lại kho tổng còn treo trên phiếu chuyển kho. Mặc định false.
    AUTO_CLOSE_RETURNED: 'integ.xeca.auto_close_returned',
    // YCBS-03 đợt 3 (việc 11 — C2, C3): số kiện báo xuất kho theo dòng gốc gói lưu lúc xuất kho. Mặc định false.
    PACKS_BY_ORIGIN: 'integ.xeca.packs_by_origin',
    // YCBS-03 đợt 3 (việc 12 — C4): dòng Lilog chưa có số kiện -> gói tính từ quy cách, gửi kèm qty_box_source "package". Mặc định false.
    PACKS_FROM_PACKAGING: 'integ.xeca.packs_from_packaging',
    // YCBS-03 đợt 3, Gói I (mục 7.1–7.3): bảng chi tiết mặt hàng khi chọn phiếu xuất kho có sẵn (lệnh chặng 2). Mặc định false.
    OUT_DETAIL_TABLE: 'integ.xeca.out_detail_table',
    // YCBS-03 đợt 3, Gói D (mục 6.4): nút "Đổi người nhận" vận đơn chặng 2, gửi XECA transport_request.receiver_updated. Mặc định false.
    RECEIVER_UPDATE: 'integ.xeca.receiver_update',
    // YCBS-03 đợt 3, Gói E phần 1 (mục 9.1): menu và màn "Hàng đang đi đường". Mặc định false (bật xong khởi động lại Lilog để hiện menu).
    IN_TRANSIT_SCREEN: 'integ.xeca.in_transit_screen',
    // YCBS-03 đợt 3, Gói E phần 2 (mục 9.2): cột vị trí hàng lấy từ XECA trên màn "Hàng đang đi đường". Mặc định false.
    IN_TRANSIT_LOCATION: 'integ.xeca.in_transit_location',
    // YCBS-03 đợt 3, việc nhỏ (mục 19): "Vận đơn gửi XECA" chỉ hiện vận đơn của chủ hàng được gán cho người dùng, thêm ô lọc chủ hàng. Mặc định false.
    LINKS_BY_OWNER: 'integ.xeca.links_by_owner',
};

async function read(db, id){
    const rs = await db.pool.query('SELECT _value FROM res_setting WHERE id = $1', [id]);
    const v = rs.rowCount ? rs.rows[0]._value : null;
    return v && v !== '-' ? v : null;
}

async function readInt(db, id){
    const v = parseInt(await read(db, id), 10);
    return Number.isFinite(v) && v > 0 ? v : null;
}

const TRUE = ['true', '1', 'on', 'yes', 'bật', 'bat'];

async function readBool(db, id){
    const v = await read(db, id);
    return v != null && TRUE.includes(String(v).trim().toLowerCase());
}

module.exports = {KEYS, read, readInt, readBool};
