/**
 * YCBS-03 Gói H — vận đơn chờ đối tác xác nhận (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-H-van-don-cho-xac-nhan.md §3.1).
 * xeca_link: thời điểm đối tác xác nhận / từ chối, lý do từ chối (ghi khi nhận sự kiện accepted / rejected — lib/handlers.js);
 * index theo xeca_status cho các thẻ + số đếm của màn "Vận đơn gửi XECA".
 * Bước 4.3 (phương án A, quyết định 01/12/2026 lần 2): driver_accepted_at — tài xế XECA nhận việc (sự kiện driver_accepted, xoá khi
 * driver_released / gửi sửa / huỷ); ship_report_error — XECA chưa nhận báo xuất kho (lý do), xoá khi gửi được.
 * Chạy lại nhiều lần không lỗi (IF NOT EXISTS). Không vá dữ liệu cũ, trừ một câu: đơn chặng 1 đã xuất kho mà lỗi gần nhất là XECA
 * từ chối báo xuất kho thì chép lỗi sang ship_report_error để màn hình hiện cảnh báo lệch kho ngay sau khi phát hành.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS reject_reason TEXT');
    pgm.sql('CREATE INDEX IF NOT EXISTS xeca_link_xeca_status_index ON xeca_link (xeca_status)');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS driver_accepted_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS ship_report_error TEXT');
    pgm.sql(`UPDATE xeca_link SET ship_report_error = last_error
             WHERE ship_report_error IS NULL AND leg = 1 AND shipped_report_no > 0 AND last_error LIKE 'BÁO XUẤT KHO:%'`);
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS ship_report_error');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS driver_accepted_at');
    pgm.sql('DROP INDEX IF EXISTS xeca_link_xeca_status_index');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS reject_reason');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS rejected_at');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS accepted_at');
};
