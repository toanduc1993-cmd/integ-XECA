/**
 * Hai bản kê CHỈ ĐỌC cho đội quản trị Lilog chạy trên môi trường chính thức (YCBS-03 Gói G việc 5,
 * xecakhovan/docs/xeca/… tài liệu XECA-KV-YCBS-03-XK01 mục 11). Lệnh chạy: scripts/xuat-ban-ke.js.
 *
 *  1. Điểm giao của các phiếu xuất từ kho trung chuyển thiếu hoặc sai một trong bốn ô bắt buộc (tên bưu điện, địa chỉ, họ tên người
 *     nhận, số điện thoại) — kiểm bằng ĐÚNG hàm của màn "Tạo yêu cầu XECA" chặng 2 (lib/drop-check.js problems, outReceiver,
 *     dropFacts, pointById), nên bản kê liệt kê đúng những phiếu sẽ bị chặn / cảnh báo khi tạo lệnh.
 *  2. Mặt hàng đang giao qua XECA thiếu quy cách đóng gói (product.items_per_box trống hoặc ≤ 0): hàng trên phiếu đã gắn vận đơn XECA
 *     chưa huỷ, hoặc trên phiếu xuất từ kho trung chuyển.
 *
 * Chỉ có câu SELECT; không có chế độ ghi.
 */
const dropCheck = require('./drop-check');
const request = require('./create-request');

const OP_SHIP = 2;
const INV = {SHIPPED: 22, COMPLETED: 30, CANCELLED: 99};
const LINE_CANCELED = 8;
const ORDER_CANCELLED = 99;
const STATUS_TEXT = {1: 'Mới', 10: 'Đề xuất', 11: 'Chờ xuất kho', 12: 'Chờ nhập kho', 20: 'Nhập một phần', 21: 'Xuất một phần',
    22: 'Đã xuất kho', 30: 'Hoàn thành', 99: 'Huỷ'};

const ymd = d => {
    if (!d) return '';
    const t = new Date(d);
    if (Number.isNaN(t.getTime())) return String(d).slice(0, 10);
    const v = new Date(t.getTime() + 7 * 3600 * 1000); // giờ Việt Nam
    return `${String(v.getUTCDate()).padStart(2, '0')}/${String(v.getUTCMonth() + 1).padStart(2, '0')}/${v.getUTCFullYear()}`;
};

/**
 * Khoảng ngày (theo ngày dự kiến của phiếu): mặc định 90 ngày trước tới 30 ngày sau hôm nay.
 * @returns {{from: string, to: string}} YYYY-MM-DD, `to` không tính
 */
function dateRange(opts = {}, now = new Date()){
    const day = 24 * 3600 * 1000;
    const iso = d => new Date(d).toISOString().slice(0, 10);
    const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (opts.from && !ok(opts.from)) throw new Error('--from phải dạng YYYY-MM-DD');
    if (opts.to && !ok(opts.to)) throw new Error('--to phải dạng YYYY-MM-DD');
    return {from: opts.from || iso(now.getTime() - 90 * day), to: opts.to ? iso(Date.parse(opts.to) + day) : iso(now.getTime() + 31 * day)};
}

/** Phiếu xuất từ kho trung chuyển (đang hoạt động) trong khoảng ngày; mặc định chỉ phiếu chưa xuất xong. */
async function loadOuts(db, {from, to, all = false}){
    const skip = all ? [INV.CANCELLED] : [INV.SHIPPED, INV.COMPLETED, INV.CANCELLED];
    return (await db.pool.query(`
        SELECT i.id, i.code, i.reference, i.planned_date, i.status, w.code AS hub_code, w.name AS hub_name, h.partner,
               b.customer, b.shipto, b.name, b.phone, c.code AS customer_code, c.name AS customer_name,
               (SELECT o.code FROM xeca_link k JOIN tp_order o ON o.id = k.tp_order
                 WHERE k.inventory = i.id AND o.status <> $4 ORDER BY o.id DESC LIMIT 1) AS xeca_order
        FROM wh_inventory i
        JOIN xeca_hub h ON h.warehouse = i.source AND h.active
        JOIN wh_warehouse w ON w.id = i.source
        LEFT JOIN wh_inventory_buyer b ON b.id = i.id
        LEFT JOIN wh_customer c ON c.id = b.customer
        WHERE i.operation = $1 AND NOT (i.status = ANY($2::int[])) AND i.planned_date >= $3::date AND i.planned_date < $5::date
        ORDER BY w.code, i.planned_date, i.code`, [OP_SHIP, skip, from, ORDER_CANCELLED, to])).rows;
}

/**
 * Bản kê 1: dòng cho mỗi phiếu có điểm giao sai (phiếu hợp lệ không ghi). Người nhận lấy như khi tạo lệnh: người mua trên phiếu,
 * thiếu thì danh mục khách hàng (outReceiver); địa chỉ: địa chỉ giao trên phiếu, thiếu thì của khách.
 */
async function dropRows(db, outs, invalid){
    const rows = [];
    for (const o of outs){
        const point = (o.customer && await request.pointById(db, o.customer)) || {};
        const receiver = request.outReceiver({name: o.name, phone: o.phone}, point);
        const facts = await request.dropFacts(db, o.shipto || point.address, receiver.used.name, receiver.used.phone);
        const problems = dropCheck.problems(facts, invalid);
        if (!problems.length) continue;
        const fromBuyer = !!(String(o.name || '').trim() || String(o.phone || '').trim());
        rows.push({
            hub: o.hub_code, partner: o.partner || '', out_code: o.code, reference: o.reference || '', planned: ymd(o.planned_date),
            status: STATUS_TEXT[o.status] || String(o.status), xeca_order: o.xeca_order || '',
            customer_code: o.customer_code || '', customer_name: o.customer_name || '',
            point_name: facts.point_name || '', address: facts.address || '', receiver_name: facts.receiver_name, receiver_phone: facts.receiver_phone,
            problems: problems.join('; '),
            fix: `Sửa ${o.shipto ? 'địa chỉ giao trên phiếu' : 'địa chỉ khách hàng'}${fromBuyer ? ', người mua trên phiếu' : ''} hoặc danh mục khách hàng ${o.customer_code || ''}`.trim(),
        });
    }
    return rows;
}

/** Bản kê 2: mặt hàng thiếu quy cách đóng gói trên phiếu gắn vận đơn XECA chưa huỷ hoặc phiếu xuất từ kho trung chuyển. */
async function packRows(db, {from, to}){
    return (await db.pool.query(`
        SELECT p.code, p.name, p.items_per_box, bu.code AS base_unit,
               count(DISTINCT i.id)::int AS phieu, to_char(max(i.planned_date), 'DD/MM/YYYY') AS gan_nhat,
               array_to_string((array_agg(DISTINCT i.code))[1:5], ', ') AS vi_du,
               bool_or(EXISTS (SELECT 1 FROM xeca_link k JOIN tp_order o ON o.id = k.tp_order WHERE k.inventory = i.id AND o.status <> $4)) AS da_gan_xeca
        FROM wh_inventory_line l
        JOIN wh_inventory i ON i.id = l.inventory
        JOIN product p ON p.id = l.product
        LEFT JOIN LATERAL (SELECT u.code FROM product_units pu JOIN res_unit u ON u.id = pu.unit
                           WHERE pu.product = p.id AND u.factor = 1 ORDER BY u.id LIMIT 1) bu ON true
        WHERE l.status <> $1 AND i.status <> $2 AND i.planned_date >= $3::date AND i.planned_date < $5::date
          AND NOT (COALESCE(p.items_per_box, 0) > 0)
          AND (EXISTS (SELECT 1 FROM xeca_link k JOIN tp_order o ON o.id = k.tp_order WHERE k.inventory = i.id AND o.status <> $4)
               OR (i.operation = $6 AND i.source IN (SELECT warehouse FROM xeca_hub WHERE active)))
        GROUP BY p.code, p.name, p.items_per_box, bu.code
        ORDER BY count(DISTINCT i.id) DESC, p.code`, [LINE_CANCELED, INV.CANCELLED, from, ORDER_CANCELLED, to, OP_SHIP])).rows
        .map(r => ({code: r.code, name: r.name, pack: r.items_per_box == null ? '(trống)' : String(r.items_per_box), base_unit: r.base_unit || '',
            phieu: r.phieu, gan_nhat: r.gan_nhat || '', vi_du: r.vi_du || '', nguon: r.da_gan_xeca ? 'Có phiếu đã gắn vận đơn XECA' : 'Phiếu xuất từ kho trung chuyển'}));
}

const DROP_COLUMNS = [
    ['hub', 'Kho trung chuyển'], ['partner', 'Đối tác'], ['out_code', 'Mã phiếu xuất'], ['reference', 'Mã đơn'], ['planned', 'Ngày dự kiến'],
    ['status', 'Trạng thái phiếu'], ['xeca_order', 'Vận đơn XECA'], ['customer_code', 'Mã khách hàng'], ['customer_name', 'Tên khách hàng'],
    ['point_name', 'Tên bưu điện'], ['address', 'Địa chỉ'], ['receiver_name', 'Họ tên người nhận'], ['receiver_phone', 'Số điện thoại người nhận'],
    ['problems', 'Lỗi'], ['fix', 'Sửa ở đâu'],
];
const PACK_COLUMNS = [
    ['code', 'Mã hàng'], ['name', 'Tên hàng'], ['base_unit', 'Đơn vị cơ bản'], ['pack', 'Quy cách hiện có'], ['phieu', 'Số phiếu'],
    ['gan_nhat', 'Ngày dự kiến gần nhất'], ['vi_du', 'Ví dụ mã phiếu'], ['nguon', 'Nguồn'],
];

module.exports = {dateRange, loadOuts, dropRows, packRows, DROP_COLUMNS, PACK_COLUMNS, STATUS_TEXT, INV};
