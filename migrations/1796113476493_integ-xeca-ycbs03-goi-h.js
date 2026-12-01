/**
 * YCBS-03 Gói H — vận đơn chờ đối tác xác nhận (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-H-van-don-cho-xac-nhan.md §3.1).
 * xeca_link: thời điểm đối tác xác nhận / từ chối, lý do từ chối (ghi khi nhận sự kiện accepted / rejected — lib/handlers.js);
 * index theo xeca_status cho các thẻ + số đếm của màn "Vận đơn gửi XECA".
 * Chỉ DDL, chạy lại nhiều lần không lỗi (IF NOT EXISTS). Không vá dữ liệu cũ: thẻ tính theo xeca_status đã có.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ');
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS reject_reason TEXT');
    pgm.sql('CREATE INDEX IF NOT EXISTS xeca_link_xeca_status_index ON xeca_link (xeca_status)');
};

exports.down = (pgm) => {
    pgm.sql('DROP INDEX IF EXISTS xeca_link_xeca_status_index');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS reject_reason');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS rejected_at');
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS accepted_at');
};
