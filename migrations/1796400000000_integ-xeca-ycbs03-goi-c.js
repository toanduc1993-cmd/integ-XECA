/**
 * YCBS-03 Gói C — số kiện lấy từ Lilog (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-C-so-kien.md).
 * xeca_link.handover_packs: "Tổng số kiện thực giao" thủ kho nhập khi "Xuất kho XECA" (số nguyên, không bắt buộc) — gửi kèm mọi lần báo
 * xuất kho (kể cả "Gửi lại"). Chỉ DDL, chạy lại nhiều lần không lỗi.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS handover_packs INTEGER');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS handover_packs');
};
