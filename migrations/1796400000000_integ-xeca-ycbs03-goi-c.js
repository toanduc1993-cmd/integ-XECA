/**
 * YCBS-03 Gói C — số kiện (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-C-so-kien.md).
 * xeca_link.loose_packs: số kiện gom hàng lẻ thủ kho nhập khi "Xuất kho XECA" (không bắt buộc) — gửi kèm mọi lần báo xuất kho
 * (kể cả "Gửi lại"). Chỉ DDL, chạy lại nhiều lần không lỗi.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS loose_packs INTEGER');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS loose_packs');
};
