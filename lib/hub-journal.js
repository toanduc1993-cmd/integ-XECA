/**
 * YCBS-03 đợt 3, Gói F (tài liệu mục 10.1) — nhật ký nhập xuất của MỘT kho trung chuyển theo khoảng ngày, tối đa 31 ngày một lần gọi.
 * GET /integ/xeca/:provider/journal?warehouse=<mã kho>&from=YYYY-MM-DD&to=YYYY-MM-DD — cùng token, cùng phạm vi với cổng tra tồn (lib/hub-stock.js):
 * chỉ kho đang khai là kho trung chuyển. CHỈ ĐỌC. Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-F-ton-kho-trung-chuyen.md.
 *
 * Mỗi dòng: thời điểm, loại (nhap / xuat / dieu_chinh), mã phiếu kho, mã vận đơn, mã yêu cầu XECA, mã hàng, tên hàng, lô, hạn dùng, số lượng
 * (theo đơn vị cơ bản; nhập dương, xuất âm), đơn vị tính.
 *  - nhập: dòng phiếu có kho đích là kho trung chuyển, ngày nhập (receive_date) trong khoảng — nhập kho, chuyển kho tới;
 *  - xuất: dòng phiếu có kho nguồn là kho trung chuyển, ngày xuất (ship_date) trong khoảng — xuất kho, chuyển kho đi; dòng giữ lô (chặng 2)
 *    tách theo từng lô đang giữ (wh_inventory_line_out) để khớp lô với phần nhập;
 *  - điều chỉnh: phiếu loại "Nhập điều chỉnh" (11) / "Xuất điều chỉnh" (21).
 * Bỏ "Sắp xếp kho" (chuyển trong cùng kho). Khoảng ngày theo giờ Việt Nam.
 */
const moment = require('moment');
const {listHubs} = require('./hubs');
const {StockError} = require('./hub-stock');

const MAX_DAYS = 31;
const TYPE_ADJUST_IN = 11;
const TYPE_ADJUST_OUT = 21;
const LINE = {SHIPPED: 2, RECEIVED: 3};

function range(from, to){
    const f = moment(String(from || ''), 'YYYY-MM-DD', true);
    const t = moment(String(to || ''), 'YYYY-MM-DD', true);
    if (!f.isValid() || !t.isValid()) throw new StockError('VALIDATION', 'from, to phải dạng YYYY-MM-DD', 400);
    if (t.isBefore(f)) throw new StockError('VALIDATION', 'to phải từ from trở đi', 400);
    if (t.diff(f, 'days') + 1 > MAX_DAYS) throw new StockError('VALIDATION', `Tối đa ${MAX_DAYS} ngày một lần gọi`, 400);
    return {from: f.format('YYYY-MM-DD'), to: t.format('YYYY-MM-DD')};
}

async function hubJournal(db, warehouseCode, from, to){
    const code = String(warehouseCode || '').trim();
    if (!code) throw new StockError('VALIDATION', 'Thiếu tham số warehouse', 400);
    const r = range(from, to);
    const hub = (await listHubs(db)).find(h => h.code === code);
    if (!hub) throw new StockError('NOT_FOUND', `Kho ${code} không phải kho trung chuyển đang hoạt động`, 404);
    const day = col => `(${col} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
    const rs = await db.pool.query(`
        WITH mv AS (
            SELECT l.id, l.receive_date AS at, CASE WHEN i.type = $5 THEN 'dieu_chinh' ELSE 'nhap' END AS kind, l.qty_base AS qty, l.inventory,
                   l.product, l.batch_id, l.expired_date
            FROM wh_inventory_line l JOIN wh_inventory i ON i.id = l.inventory
            WHERE i.destination = $1 AND COALESCE(i.source, 0) <> $1 AND l.status = $7 AND l.receive_date IS NOT NULL
              AND ${day('l.receive_date')} BETWEEN $2::date AND $3::date
            UNION ALL
            -- Dòng xuất giữ lô (phiếu xuất kho chặng 2): lô, hạn dùng, số theo từng lô đang giữ (wh_inventory_line_out) — dòng phiếu tự nó không mang lô.
            SELECT l.id, l.ship_date, CASE WHEN i.type = $6 THEN 'dieu_chinh' ELSE 'xuat' END, -COALESCE(lo.quantity, l.qty_base), l.inventory, l.product,
                   COALESCE(lo.batch_id, l.batch_id), COALESCE(src.expired_date, l.expired_date)
            FROM wh_inventory_line l JOIN wh_inventory i ON i.id = l.inventory
            LEFT JOIN wh_inventory_line_out lo ON lo.line = l.id
            LEFT JOIN wh_inventory_line src ON src.id = lo.line_source
            WHERE i.source = $1 AND COALESCE(i.destination, 0) <> $1 AND l.status IN ($4, $7) AND l.ship_date IS NOT NULL
              AND ${day('l.ship_date')} BETWEEN $2::date AND $3::date
        )
        SELECT mv.*, i.code AS inventory_code, p.code AS product_code, p.name AS product_name, bu.code AS unit,
               (SELECT o.code FROM wh_inventory_line x JOIN tp_order_wh m ON m.inventory_line = x.id JOIN tp_order_line tl ON tl.id = m.torder_line
                  JOIN tp_order o ON o.id = tl.tporder WHERE x.inventory = mv.inventory LIMIT 1) AS order_code,
               (SELECT k.xeca_code FROM xeca_link k WHERE k.inventory = mv.inventory ORDER BY k.tp_order DESC LIMIT 1) AS xeca_code
        FROM mv JOIN wh_inventory i ON i.id = mv.inventory JOIN product p ON p.id = mv.product
        LEFT JOIN LATERAL (SELECT u.code FROM product_units pu JOIN res_unit u ON u.id = pu.unit
                           WHERE pu.product = p.id AND u.factor = 1 ORDER BY u.id LIMIT 1) bu ON true
        ORDER BY mv.at, mv.id LIMIT 20000`, [hub.warehouse, r.from, r.to, LINE.SHIPPED, TYPE_ADJUST_IN, TYPE_ADJUST_OUT, LINE.RECEIVED]);
    return {
        warehouse: {code: hub.code, name: hub.name}, from: r.from, to: r.to, fetched_at: new Date().toISOString(),
        lines: rs.rows.map(x => ({at: x.at ? new Date(x.at).toISOString() : null, kind: x.kind, inventory_code: x.inventory_code, order_code: x.order_code || null,
            xeca_code: x.xeca_code || null, product_code: x.product_code, product_name: x.product_name, lot: x.batch_id == null ? null : String(x.batch_id),
            expired_date: x.expired_date ? moment(x.expired_date).format('YYYY-MM-DD') : null, qty: Math.round(Number(x.qty) * 1000) / 1000, unit: x.unit || null})),
    };
}

module.exports = {hubJournal, range, MAX_DAYS};
