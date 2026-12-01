/**
 * Xuất HAI BẢN KÊ CHỈ ĐỌC (YCBS-03 Gói G việc 5) để BTCOM sửa dữ liệu trước khi bật chặn ở Gói A (integ.xeca.block_invalid_drop):
 *   1. <out>/ban-ke-diem-giao-sai-<ngày>.csv    — điểm giao của phiếu xuất từ kho trung chuyển thiếu / sai một trong bốn ô bắt buộc
 *   2. <out>/ban-ke-thieu-quy-cach-<ngày>.csv   — mặt hàng đang giao qua XECA thiếu quy cách đóng gói
 * Nghiệp vụ ở lib/ban-ke.js (dùng chung hàm kiểm của lib/drop-check.js).
 *
 * AN TOÀN: chỉ có câu SELECT, chạy trong giao dịch `BEGIN READ ONLY` (PostgreSQL từ chối mọi lệnh ghi), không có tham số ghi.
 * Tệp CSV mã hoá UTF-8 có BOM — mở thẳng bằng Excel. Chỉ dùng thư viện chuẩn của Node và `pg` của Lilog: chạy trên Mac và Linux.
 *
 * CHẠY (từ thư mục gốc Lilog, config chọn như app):
 *   node node_modules/@liberico-ai/integ-xeca/scripts/xuat-ban-ke.js --out /tmp/ban-ke
 *   node node_modules/@liberico-ai/integ-xeca/scripts/xuat-ban-ke.js --from 2026-09-01 --to 2026-12-31 --all --out /tmp/ban-ke
 *
 * THAM SỐ:
 *   --out <thư mục>          Nơi ghi hai tệp (mặc định thư mục hiện tại)
 *   --from <YYYY-MM-DD>      Ngày dự kiến của phiếu từ (mặc định 90 ngày trước)
 *   --to <YYYY-MM-DD>        Ngày dự kiến của phiếu đến (mặc định 30 ngày tới)
 *   --all                    Bản kê 1 lấy cả phiếu đã xuất / hoàn thành (mặc định chỉ phiếu chưa xuất xong)
 *   --config <thư mục|file>  Config của Lilog (mặc định ./config)
 */
const fs = require('fs');
const path = require('path');
const banKe = require('../lib/ban-ke');
const dropCheck = require('../lib/drop-check');

function parseArgs(argv){
    const a = {out: '.', config: 'config', all: false};
    for (let i = 0; i < argv.length; i++){
        const k = argv[i];
        if (k === '--all') a.all = true;
        else if (['--out', '--from', '--to', '--config'].includes(k)) a[k.slice(2)] = argv[++i];
        else throw new Error(`Tham số lạ: ${k} (lệnh chỉ đọc, không có chế độ ghi)`);
    }
    return a;
}

/**
 * Một ô CSV. Excel tự đổi kiểu khi mở CSV: chuỗi toàn chữ số mất số 0 đầu ("0000000000" -> 0), "+84…" thành số, ô bắt đầu bằng
 * = + - @ thành công thức. Các ô như vậy ghi dạng ="…" để Excel giữ nguyên văn (và không chạy công thức từ dữ liệu).
 */
function cell(v){
    if (v == null) return '';
    if (typeof v === 'number') return String(v);
    let s = String(v);
    const risky = /^[=+\-@\t\r]/.test(s) || (/^\d+$/.test(s) && (s.length > 1 && s[0] === '0' || s.length >= 12));
    if (risky && s !== '-') s = s.length <= 250 ? `="${s.replace(/"/g, '""')}"` : ` ${s}`;
    return /[",\r\n]/.test(s) || s.startsWith(' ') ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Nội dung một bản kê CSV (RFC 4180, dấu phẩy, xuống dòng CRLF): dòng tên bản kê, dòng điều kiện, dòng trống, hàng tiêu đề, dữ liệu.
 * Mã hoá UTF-8 có BOM (writeCsv) để Excel nhận đúng tiếng Việt.
 */
function toCsv(title, note, columns, rows){
    const lines = [cell(title), cell(note), '', columns.map(([, label]) => cell(label)).join(',')];
    for (const r of rows) lines.push(columns.map(([key]) => cell(r[key])).join(','));
    if (!rows.length) lines.push(cell('Không có dòng nào'));
    return lines.join('\r\n') + '\r\n';
}

function writeCsv(file, title, note, columns, rows){
    fs.writeFileSync(file, '\uFEFF' + toCsv(title, note, columns, rows), 'utf8');
}

async function main(){
    const opts = parseArgs(process.argv.slice(2));
    const range = banKe.dateRange(opts);
    const config = require(path.resolve(opts.config));
    const {Pool} = require('pg');
    const pool = new Pool(Object.assign({}, config.database.pg, {max: 1}));
    const client = await pool.connect();
    const db = {pool: {query: (sql, params) => client.query(sql, params)}};
    let drops, packs;
    try {
        await client.query('BEGIN READ ONLY');
        const {invalid} = await dropCheck.loadConfig(db);
        drops = await banKe.dropRows(db, await banKe.loadOuts(db, Object.assign({all: opts.all}, range)), invalid);
        packs = await banKe.packRows(db, range);
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
        await pool.end();
    }
    const stamp = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    const to = new Date(Date.parse(range.to) - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const note = `Lập lúc ${stamp} (giờ Việt Nam) · phiếu có ngày dự kiến từ ${range.from} đến ${to}` +
        `${opts.all ? ' · gồm cả phiếu đã xuất' : ' · chỉ phiếu chưa xuất xong'} · chỉ đọc`;
    fs.mkdirSync(opts.out, {recursive: true});
    const day = stamp.slice(0, 10);
    const f1 = path.join(opts.out, `ban-ke-diem-giao-sai-${day}.csv`);
    const f2 = path.join(opts.out, `ban-ke-thieu-quy-cach-${day}.csv`);
    writeCsv(f1, 'Bản kê điểm giao thiếu hoặc sai ô bắt buộc (phiếu xuất từ kho trung chuyển)', note, banKe.DROP_COLUMNS, drops);
    writeCsv(f2, 'Bản kê mặt hàng giao qua XECA thiếu quy cách đóng gói', note, banKe.PACK_COLUMNS, packs);
    console.log(`Bản kê 1: ${drops.length} phiếu có điểm giao sai → ${f1}`);
    console.log(`Bản kê 2: ${packs.length} mặt hàng thiếu quy cách → ${f2}`);
}

if (require.main === module){
    main().catch(e => { console.error('[xuat-ban-ke] Lỗi:', e.message); process.exit(1); });
}

module.exports = {parseArgs, cell, toCsv, writeCsv};
