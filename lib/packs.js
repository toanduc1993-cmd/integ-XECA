/**
 * Số kiện (YCBS-03 Gói C, YC3-04). Phần thuần CHÉP NGUYÊN từ xecakhovan/modules/xeca-khovan/lib/packs.js — không sửa riêng ở đây.
 * Kiểm thử test/test_packs.js chạy cùng tệp ca mẫu test/fixtures/goi-c/packs-cases.json và (khi chạy cạnh mã XECA) so đoạn mã hai bên.
 * Số kiện = tổng số thùng nguyên + số kiện gom hàng lẻ. Quy cách theo đơn vị dòng (pack_size = items_per_box × tỉ lệ đơn vị).
 */

// ---- Phần thuần — chép sang gói integ-XECA (giữ nguyên) ----
const round3 = n => Math.round(Number(n || 0) * 1000) / 1000;
const vnQty = n => {
    const v = round3(n);
    const [i, d] = String(Math.abs(v)).split('.');
    return (v < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (d ? ',' + d : '');
};

/** Số thùng nguyên của một dòng; thiếu quy cách -> null. */
function boxesOf(qty, packSize){
    const p = Number(packSize);
    if (!(p > 0)) return null;
    return Math.floor(round3(Number(qty) / p));
}

/** Số lẻ còn lại sau các thùng nguyên (đơn vị dòng); thiếu quy cách -> null. */
function restOf(qty, packSize){
    const b = boxesOf(qty, packSize);
    return b == null ? null : round3(Number(qty) - b * Number(packSize));
}

/** "x thùng + y <đơn vị>"; thiếu quy cách -> null. */
function packText(qty, packSize, unit){
    const b = boxesOf(qty, packSize);
    if (b == null) return null;
    const rest = restOf(qty, packSize);
    if (rest <= 0) return `${b} thùng`;
    return b > 0 ? `${b} thùng + ${vnQty(rest)} ${unit || ''}`.trim() : `${vnQty(rest)} ${unit || ''}`.trim();
}

/**
 * Tổng kiện của một tập dòng.
 * @param {Array<{qty, pack_size, unit, product_code}>} lines
 * @param {{loose?: number|null, total?: number|null}} [opts] loose = kiện gom lẻ; total = tổng sửa tay (chặng 2)
 * @returns {{boxes, loose, computed, total, overridden, has_rest, missing: string[], text}}
 *   computed = thùng nguyên + kiện gom lẻ; total = tổng sửa tay nếu có, không thì computed.
 *   missing: mã hàng thiếu quy cách (không tính được thùng). has_rest: có dòng còn hàng lẻ (cần kiện gom lẻ).
 */
function summary(lines, opts = {}){
    let boxes = 0;
    let hasRest = false;
    const missing = [];
    for (const l of lines || []){
        if (!(Number(l.qty) > 0)) continue;
        const b = boxesOf(l.qty, l.pack_size);
        if (b == null){
            if (!missing.includes(l.product_code)) missing.push(l.product_code);
            continue;
        }
        boxes += b;
        if (restOf(l.qty, l.pack_size) > 0) hasRest = true;
    }
    const loose = opts.loose == null || opts.loose === '' ? null : Math.max(0, Math.floor(Number(opts.loose)));
    const computed = boxes + (loose || 0);
    const manual = opts.total == null || opts.total === '' ? null : Math.max(0, Math.floor(Number(opts.total)));
    const total = manual == null ? computed : manual;
    const parts = [`${boxes} thùng`];
    if (loose) parts.push(`${loose} kiện gom lẻ`);
    const text = manual == null ? `${total} kiện (${parts.join(' + ')})` : `${total} kiện (sửa tay; tính theo quy cách: ${computed})`;
    return {boxes, loose, computed, total, overridden: manual != null, has_rest: hasRest, missing, text};
}
// ---- Hết phần thuần ----

module.exports = {round3, vnQty, boxesOf, restOf, packText, summary};
