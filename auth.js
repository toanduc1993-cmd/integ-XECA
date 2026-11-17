/**
 * Quyền module tích hợp XECA Kho vận. id duy nhất toàn hệ thống — prefix integ_xeca_.
 */
const arr = {
    VIEW: {text: 'XECA - Xem trạng thái tích hợp', id: 'integ_xeca_view'},
    CREATE: {text: 'XECA - Tạo yêu cầu xuất kho + vận đơn gửi XECA', id: 'integ_xeca_create'},
    MANAGE: {text: 'XECA - Gửi lại yêu cầu, xử lý lỗi tích hợp', id: 'integ_xeca_manage'},
    LOT_APPROVE: {text: 'XECA - Duyệt đề xuất đổi lô', id: 'integ_xeca_lot_approve'},
    // YCBS-01 b7 (SPEC-ycbs01 T8): thủ kho kho tổng xuất phiếu chuyển kho, in tờ khai, nhập lại phần chênh, gửi lại lô / HSD.
    SHIP: {text: 'XECA - Xuất kho, in tờ khai (thủ kho kho tổng)', id: 'integ_xeca_ship'},
};
module.exports = arr;
