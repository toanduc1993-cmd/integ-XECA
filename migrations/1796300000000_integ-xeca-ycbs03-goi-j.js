/**
 * YCBS-03 Gói J — tài xế XECA báo thiếu ở bước 7 (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-J-bao-thieu-buoc-7.md).
 * xeca_link.shortage: bản ghi báo thiếu gần nhất {report_no, event_id, at, driver, mode, state, lines, over_lines, photos, all_zero, …}
 * (lib/shortage.js). Chỉ DDL, chạy lại nhiều lần không lỗi.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link ADD COLUMN IF NOT EXISTS shortage JSONB');
};

exports.down = (pgm) => {
    pgm.sql('ALTER TABLE xeca_link DROP COLUMN IF EXISTS shortage');
};
