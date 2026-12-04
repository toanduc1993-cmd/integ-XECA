/**
 * Tra tồn kho trung chuyển cho XECA (YCBS-01 §11.3, SPEC-ycbs01 §11.3): GET /integ/xeca/:provider/stock?warehouse=<mã kho>.
 * Lilog giữ sổ tồn (ADR XK-0002); XECA chỉ đọc qua REST, cache tối đa 5 phút. Chỉ trả kho đang khai báo là kho trung chuyển
 * (xeca_hub) — không mở tra cứu tồn của kho khác qua webhook token.
 */
const moment = require('moment');
const {listHubs} = require('./hubs');

const LINE_RECEIVED = 3;
const LINE_HELD = 9; // dòng xuất đã giữ lô, chưa xuất

class StockError extends Error {
    constructor(code, message, http){
        super(message);
        this.code = code;
        this.http = http;
    }
}

/** @returns {{warehouse: {code, name}, fetched_at, lines: [{owner_code, product_code, product_name, lot, expired_date, receive_date, available, unit}]}} */
async function hubStock(db, warehouseCode){
    const code = String(warehouseCode || '').trim();
    if (!code) throw new StockError('VALIDATION', 'Thiếu tham số warehouse', 400);
    const hub = (await listHubs(db)).find(h => h.code === code);
    if (!hub) throw new StockError('NOT_FOUND', `Kho ${code} không phải kho trung chuyển đang hoạt động`, 404);
    // YCBS-03 đợt 3, Gói F: số đang giữ cho lệnh giao chặng 2 (dòng xuất chưa xuất — trạng thái giữ lô) — vẫn nằm trong kho, không phải đã xuất.
    // available giữ nguyên nghĩa cũ (khả dụng); lô giữ hết vẫn có dòng (available 0, held > 0).
    const rs = await db.pool.query(`
        WITH held AS (
            SELECT lo.line_source AS id, sum(lo.quantity) AS q FROM wh_inventory_line_out lo JOIN wh_inventory_line ol ON ol.id = lo.line
            WHERE ol.status = $3 GROUP BY lo.line_source)
        SELECT s.code AS owner_code, p.code AS product_code, p.name AS product_name, l.batch_id, l.expired_date, l.receive_date,
               sum(l.qty_instock)::float8 AS available, sum(COALESCE(h.q, 0))::float8 AS held, bu.code AS unit, p.items_per_box
        FROM wh_inventory_line l
        JOIN wh_location lo ON lo.id = l.location
        JOIN product p ON p.id = l.product
        LEFT JOIN held h ON h.id = l.id
        LEFT JOIN wh_storer s ON s.id = l.owner
        LEFT JOIN LATERAL (SELECT u.code FROM product_units pu JOIN res_unit u ON u.id = pu.unit
                           WHERE pu.product = p.id AND u.factor = 1 ORDER BY u.id LIMIT 1) bu ON true
        WHERE lo.warehouse = $1 AND l.status = $2 AND (l.qty_instock > 0.00001 OR COALESCE(h.q, 0) > 0.00001)
        GROUP BY s.code, p.code, p.name, l.batch_id, l.expired_date, l.receive_date, bu.code, p.items_per_box
        ORDER BY p.code, l.expired_date NULLS LAST, l.receive_date
        LIMIT 5000`, [hub.warehouse, LINE_RECEIVED, LINE_HELD]);
    const ymd = d => d ? moment(d).format('YYYY-MM-DD') : null;
    return {
        warehouse: {code: hub.code, name: hub.name},
        fetched_at: new Date().toISOString(),
        lines: rs.rows.map(r => ({owner_code: r.owner_code, product_code: r.product_code, product_name: r.product_name,
            lot: r.batch_id == null ? null : String(r.batch_id), expired_date: ymd(r.expired_date), receive_date: ymd(r.receive_date),
            available: Math.round(r.available * 1000) / 1000, held: Math.round(Number(r.held || 0) * 1000) / 1000, unit: r.unit || null,
            // YCBS-03 đợt 3, Gói F: quy cách (số đơn vị cơ bản một thùng) để XECA hiện số kiện quy đổi; trường thêm, XECA cũ bỏ qua.
            items_per_box: Number(r.items_per_box) > 0 ? Number(r.items_per_box) : null})),
    };
}

module.exports = {hubStock, StockError};
