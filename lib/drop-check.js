/**
 * Kiểm người nhận tại bưu điện trước khi tạo lệnh giao chặng 2 (YCBS-03 §2.5, gói A). CÙNG QUY TẮC với XECA Kho vận
 * (xecakhovan/modules/xeca-khovan/lib/contact.js) — sửa một bên thì sửa cả hai:
 *  - bốn ô bắt buộc: tên bưu điện, địa chỉ, họ tên người nhận, số điện thoại;
 *  - giá trị giữ chỗ (thiết lập integ.xeca.invalid_values, phân cách "|", không phân biệt hoa thường) coi như trống;
 *  - số điện thoại chuẩn hoá (bỏ dấu cách, chấm, gạch; +84 / 84 -> 0) rồi kiểm chỉ chữ số, 9–11 chữ số, không lặp một chữ số.
 * Thiết lập integ.xeca.block_invalid_drop: bật = không tạo lệnh; tắt (mặc định) = vẫn tạo, trả cảnh báo.
 */
const settings = require('./settings');

const KEYS = {INVALID: 'integ.xeca.invalid_values', BLOCK: 'integ.xeca.block_invalid_drop'};
const DEFAULT_INVALID = ['Không có', 'Không', '0', 'N/A', '-', '.'];

const clean = v => (v == null ? '' : String(v).trim());
const fold = v => clean(v).toLocaleLowerCase('vi');

function parseInvalid(value){
    const v = clean(value);
    if (!v || v === '-') return DEFAULT_INVALID.slice();
    const list = v.split('|').map(s => s.trim()).filter(Boolean);
    return list.length ? list : DEFAULT_INVALID.slice();
}

function isPlaceholder(value, invalid = DEFAULT_INVALID){
    const v = fold(value);
    return !v || invalid.some(x => fold(x) === v);
}

function normalizePhone(raw){
    let s = clean(raw).replace(/[\s.\-()]/g, '');
    if (s.startsWith('+84')) s = '0' + s.slice(3);
    else if (/^84\d{9,10}$/.test(s)) s = '0' + s.slice(2);
    return s;
}

function phoneProblem(raw){
    const p = normalizePhone(raw);
    if (!/^\d+$/.test(p)) return 'chỉ gồm chữ số';
    if (p.length < 9 || p.length > 11) return 'cần 9–11 chữ số';
    if (/^(\d)\1+$/.test(p)) return 'không được lặp một chữ số';
    return null;
}

const FIX = 'sửa trên vận đơn / danh mục khách hàng, hoặc nhập đè họ tên và số điện thoại';

function fieldProblem(label, value, invalid, phone){
    const v = clean(value);
    if (!v) return `Thiếu ${label}`;
    if (isPlaceholder(v, invalid)) return `${label} không hợp lệ: "${v}"`;
    if (phone){
        const p = phoneProblem(v);
        if (p) return `${label} không hợp lệ: "${v}" (${p})`;
    }
    return null;
}

/**
 * @param {{point_name, address, address_line?, receiver_name, receiver_phone}} d — address_line: dòng số nhà / đường của res_address.
 *   Địa chỉ gửi XECA ghép "dòng, xã, huyện, tỉnh": dòng là "Không có" mà vẫn có xã / huyện / tỉnh thì chuỗi ghép không trùng giá trị
 *   giữ chỗ — kiểm riêng dòng này (Lilog thấy từng phần, XECA chỉ thấy chuỗi ghép).
 * @returns {string[]} lỗi, nêu ô và giá trị đang có
 */
function problems(d, invalid = DEFAULT_INVALID){
    // Chỉ khi chuỗi ghép KHÁC dòng số nhà / đường (có xã, huyện, tỉnh) — trùng thì fieldProblem đã báo đúng.
    const lineBad = d.address_line !== undefined && isPlaceholder(d.address_line, invalid) && clean(d.address)
        && fold(d.address) !== fold(d.address_line);
    // Không có address_line (địa chỉ nhập tay): kiểm đoạn đầu trước dấu phẩy đầu tiên — cùng quy tắc XECA (contact.addressProblem).
    const head = clean(clean(d.address).split(',')[0]);
    const headBad = !lineBad && d.address_line === undefined && clean(d.address).includes(',') && isPlaceholder(head, invalid);
    return [
        fieldProblem('Tên bưu điện', d.point_name, invalid),
        lineBad ? `Địa chỉ bưu điện không hợp lệ: "${clean(d.address)}" (số nhà / đường "${clean(d.address_line)}")`
            : headBad ? `Địa chỉ bưu điện không hợp lệ: "${clean(d.address)}" (đoạn đầu "${head}")`
                : fieldProblem('Địa chỉ bưu điện', d.address, invalid),
        fieldProblem('Họ tên người nhận', d.receiver_name, invalid),
        fieldProblem('Số điện thoại người nhận', d.receiver_phone, invalid, true),
    ].filter(Boolean);
}

async function loadConfig(db){
    const block = String((await settings.read(db, KEYS.BLOCK)) || '').trim().toLowerCase();
    return {invalid: parseInvalid(await settings.read(db, KEYS.INVALID)), block: ['1', 'true', 'bat', 'bật', 'yes', 'on'].includes(block)};
}

/**
 * Kiểm và quyết định: {errors, warnings}. Chặn bật -> errors (không tạo lệnh); tắt -> warnings (vẫn tạo, hiện cảnh báo).
 */
async function check(db, d){
    const cfg = await loadConfig(db);
    const list = problems(d, cfg.invalid);
    if (!list.length) return {errors: [], warnings: []};
    return cfg.block ? {errors: list.map(x => `${x} — ${FIX}`), warnings: []} : {errors: [], warnings: list};
}

module.exports = {KEYS, DEFAULT_INVALID, parseInvalid, isPlaceholder, normalizePhone, phoneProblem, problems, loadConfig, check, FIX};
