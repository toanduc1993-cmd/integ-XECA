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
    return problemList(d, invalid).map(x => x.text);
}

/** Như problems, kèm ô bị lỗi: [{field: 'point_name' | 'address' | 'receiver_name' | 'receiver_phone', text}]. */
function problemList(d, invalid = DEFAULT_INVALID){
    // Chỉ khi chuỗi ghép KHÁC dòng số nhà / đường (có xã, huyện, tỉnh) — trùng thì fieldProblem đã báo đúng.
    const lineBad = d.address_line !== undefined && isPlaceholder(d.address_line, invalid) && clean(d.address)
        && fold(d.address) !== fold(d.address_line);
    // Không có address_line (địa chỉ nhập tay): kiểm đoạn đầu trước dấu phẩy đầu tiên — cùng quy tắc XECA (contact.addressProblem).
    const head = clean(clean(d.address).split(',')[0]);
    const headBad = !lineBad && d.address_line === undefined && clean(d.address).includes(',') && isPlaceholder(head, invalid);
    return [
        ['point_name', fieldProblem('Tên bưu điện', d.point_name, invalid)],
        ['address', lineBad ? `Địa chỉ bưu điện không hợp lệ: "${clean(d.address)}" (số nhà / đường "${clean(d.address_line)}")`
            : headBad ? `Địa chỉ bưu điện không hợp lệ: "${clean(d.address)}" (đoạn đầu "${head}")`
                : fieldProblem('Địa chỉ bưu điện', d.address, invalid)],
        ['receiver_name', fieldProblem('Họ tên người nhận', d.receiver_name, invalid)],
        ['receiver_phone', fieldProblem('Số điện thoại người nhận', d.receiver_phone, invalid, true)],
    ].filter(([, text]) => text).map(([field, text]) => ({field, text}));
}

/** Ô người nhập đè được trên màn "Tạo yêu cầu XECA" chặng 2 (chỉ ghi vào vận đơn). Tên / địa chỉ bưu điện: sửa ở phiếu hoặc danh mục. */
const OVERRIDABLE = ['receiver_name', 'receiver_phone'];

/**
 * Câu báo lỗi kèm cách xử lý cho màn "Tạo yêu cầu XECA" chặng 2 (YCBS-03 Gói A, góp ý bấm thử lần 2): chỉ tới khối nhập đè khi ô
 * nhập đè được, chỉ tới phiếu / danh mục khi không.
 */
function outMessage(p){
    const text = p.text.replace(/\.$/, '');
    return OVERRIDABLE.includes(p.field)
        ? `${text}. Nhập họ tên và số điện thoại ở khối «Người nhận tại bưu điện» ngay dưới danh sách phiếu xuất kho (nhập đè cho lệnh này), hoặc sửa danh mục khách hàng.`
        : `${text}. Sửa ${p.field === 'address' ? 'địa chỉ giao' : 'tên điểm giao'} trên phiếu xuất kho hoặc danh mục khách hàng — ô này không nhập đè được.`;
}

async function loadConfig(db){
    const block = String((await settings.read(db, KEYS.BLOCK)) || '').trim().toLowerCase();
    return {invalid: parseInvalid(await settings.read(db, KEYS.INVALID)), block: ['1', 'true', 'bat', 'bật', 'yes', 'on'].includes(block)};
}

/**
 * Kiểm và quyết định: {errors, warnings}. Chặn bật -> errors (không tạo lệnh); tắt -> warnings (vẫn tạo, hiện cảnh báo).
 */
async function check(db, d, opts = {}){
    const cfg = await loadConfig(db);
    const list = problemList(d, cfg.invalid);
    if (!list.length) return {errors: [], warnings: []};
    // opts.out: lệnh từ phiếu xuất kho có sẵn (màn hình có khối nhập đè) — câu chỉ tới đúng chỗ sửa.
    const errors = opts.out ? list.map(outMessage) : list.map(x => `${x.text} — ${FIX}`);
    return cfg.block ? {errors, warnings: []} : {errors: [], warnings: list.map(x => x.text)};
}

module.exports = {KEYS, DEFAULT_INVALID, parseInvalid, isPlaceholder, normalizePhone, phoneProblem, problems, problemList, outMessage,
    OVERRIDABLE, loadConfig, check, FIX};
