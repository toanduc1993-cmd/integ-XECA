/**
 * YCBS-03 đợt 3, Phần 2, việc 11 (C2, C3) — xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md mục 2.
 * xeca_link.ship_origins: ảnh chụp dòng gốc của phiếu chuyển kho lúc "Xuất kho XECA" (số lượng, số kiện Lilog TRƯỚC khi tách) và danh sách
 * dòng tách thuộc dòng gốc. Dữ liệu nội bộ của gói. Chỉ DDL, chạy lại nhiều lần không lỗi.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS ship_origins JSONB');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS ship_origins');
};
