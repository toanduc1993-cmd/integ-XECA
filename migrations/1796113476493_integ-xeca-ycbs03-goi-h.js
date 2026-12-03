/**
 * YCBS-03 Gói H — vận đơn chờ đối tác xác nhận (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-H-van-don-cho-xac-nhan.md §3.1).
 * xeca_link: thời điểm đối tác xác nhận / từ chối, lý do từ chối (ghi khi nhận sự kiện accepted / rejected — lib/handlers.js);
 * index theo xeca_status cho các thẻ + số đếm của màn "Vận đơn gửi XECA".
 * Bước 4.3 (phương án A, quyết định 01/12/2026 lần 2): driver_accepted_at — tài xế XECA nhận việc (sự kiện driver_accepted, xoá khi
 * driver_released / gửi sửa / huỷ); ship_report_error — XECA chưa nhận báo xuất kho (lý do), xoá khi gửi được.
 * Chạy lại nhiều lần không lỗi (IF NOT EXISTS). Chỉ DDL, không vá dữ liệu: chép lỗi báo xuất kho cũ sang ship_report_error
 * (đơn chặng 1 đã xuất kho mà XECA từ chối báo xuất kho) chạy riêng bằng scripts/ycbs03-goi-h-loi-bao-xuat-kho.js.
 * DB đã chạy bản cũ của migration này (có câu UPDATE) không cần làm gì thêm: script chỉ chép khi ship_report_error còn trống.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS reject_reason TEXT');
    pgm.sql('CREATE INDEX IF NOT EXISTS xeca_link_xeca_status_index ON xeca_link (xeca_status)');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS driver_accepted_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS ship_report_error TEXT');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS ship_report_error');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS driver_accepted_at');
    pgm.sql('DROP INDEX IF EXISTS xeca_link_xeca_status_index');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS reject_reason');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS rejected_at');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS accepted_at');
};
