/**
 * YCBS-03 Gói H — chép lỗi báo xuất kho cũ sang cột xeca_link.ship_report_error (chạy MỘT LẦN, sau migration
 * 1796113476493_integ-xeca-ycbs03-goi-h). Trước đây câu này nằm trong migration; migration chỉ được chứa DDL nên tách ra đây.
 *
 * Việc làm: đơn chặng 1 đã xuất kho (shipped_report_no > 0) mà lỗi gần nhất là XECA từ chối báo xuất kho
 * (last_error bắt đầu bằng "BÁO XUẤT KHO:") và chưa có ship_report_error → chép last_error sang ship_report_error, để màn
 * "Vận đơn gửi XECA" hiện cảnh báo lệch kho ngay sau khi phát hành.
 *
 * AN TOÀN:
 *  - Chỉ ghi bảng của gói (xeca_link), không đụng bảng module khác.
 *  - Mặc định CHẠY THỬ: in danh sách đơn sẽ chép, không ghi. Ghi thật cần --apply (một transaction, lỗi → rollback).
 *  - Chạy lại không đổi gì thêm (chỉ chép khi ship_report_error còn trống).
 *
 * CHẠY (từ thư mục gốc Lilog, config chọn như app):
 *   node node_modules/@liberico-ai/integ-xeca/scripts/ycbs03-goi-h-loi-bao-xuat-kho.js            # chạy thử
 *   node node_modules/@liberico-ai/integ-xeca/scripts/ycbs03-goi-h-loi-bao-xuat-kho.js --apply    # ghi thật
 *
 * THAM SỐ:
 *   --apply                  Ghi thật
 *   --config <thư mục|file>  Config của Lilog (mặc định ./config)
 */
const path = require('path');

const WHERE = `ship_report_error IS NULL AND leg = 1 AND shipped_report_no > 0 AND last_error LIKE 'BÁO XUẤT KHO:%'`;

function parseArgs(argv){
    const a = {apply: false, config: 'config'};
    for (let i = 0; i < argv.length; i++){
        const k = argv[i];
        if (k === '--apply') a.apply = true;
        else if (k === '--config') a.config = argv[++i];
        else throw new Error(`Tham số lạ: ${k}`);
    }
    return a;
}

/**
 * @param {{query: Function}} client pg client đã BEGIN
 * @param {{apply: boolean}} opts
 * @returns {Promise<{rows: Array<{tp_order: number, xeca_code: string, last_error: string}>, updated: number}>}
 */
async function run(client, opts){
    const rows = (await client.query(`SELECT tp_order, xeca_code, last_error FROM xeca_link WHERE ${WHERE} ORDER BY tp_order`)).rows;
    let updated = 0;
    if (opts.apply && rows.length){
        const rs = await client.query(`UPDATE xeca_link SET ship_report_error = last_error, updated_at = NOW() WHERE ${WHERE}`);
        updated = rs.rowCount;
    }
    return {rows, updated};
}

async function main(){
    const opts = parseArgs(process.argv.slice(2));
    const config = require(path.resolve(opts.config));
    const {Pool} = require('pg');
    const pool = new Pool(Object.assign({}, config.database.pg, {max: 1}));
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const {rows, updated} = await run(client, opts);
        await client.query(opts.apply ? 'COMMIT' : 'ROLLBACK');
        console.log(opts.apply ? '=== ĐÃ GHI ===' : '=== CHẠY THỬ — KHÔNG GHI (thêm --apply để ghi) ===');
        for (const r of rows) console.log(`vận đơn #${r.tp_order}  ${r.xeca_code || '-'}  ${String(r.last_error).slice(0, 120)}`);
        console.log(opts.apply ? `Đã chép ${updated} đơn.` : `Sẽ chép ${rows.length} đơn.`);
    } catch (e){
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
        await pool.end();
    }
}

if (require.main === module){
    main().catch(e => { console.error('[ycbs03-goi-h-loi-bao-xuat-kho] Lỗi:', e.message); process.exit(1); });
}

module.exports = {parseArgs, run, WHERE};
