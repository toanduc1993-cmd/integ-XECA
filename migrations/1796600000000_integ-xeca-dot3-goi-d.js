/**
 * YCBS-03 đợt 3, Gói D — xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-D-nguoi-nhan.md.
 * xeca_link.receiver_override: người nhận hiện hành do "Đổi người nhận" ghi khi vận đơn Lilog đã khoá (không sửa được bằng hàm của Lilog):
 * {name, phone, note, at, by}. Chỉ DDL, chạy lại nhiều lần không lỗi.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS receiver_override JSONB');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS receiver_override');
};
