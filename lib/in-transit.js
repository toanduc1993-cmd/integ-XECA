/**
 * YCBS-03 đợt 3, Gói E phần 1 (tài liệu mục 9.1) — "Hàng đang đi đường": dữ liệu từ Lilog (xeca_link + phiếu kho), CHỈ ĐỌC.
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-E-hang-dang-di-duong.md.
 *  - Chặng 1: dòng phiếu chuyển kho đã xuất khỏi kho tổng (trạng thái "Đã xuất") mà kho trung chuyển chưa nhập.
 *  - Chặng 2: dòng phiếu xuất kho đã xuất khỏi kho trung chuyển mà đơn XECA chưa giao xong.
 *  - Không có đơn chờ đối tác xác nhận, đơn bị từ chối, đơn đã huỷ (lib/link-status.js — quy tắc chung của Gói H).
 * Hai cách xem: theo mặt hàng (mặt hàng, lô, hạn dùng, số lượng, số kiện, số vận đơn) và theo vận đơn (vận đơn, chặng, kho đi, nơi đến, ngày
 * xuất, số dòng, số kiện, khối lượng). Lọc: chặng, kho trung chuyển, mặt hàng, khoảng ngày xuất. Xuất CSV (UTF-8 có BOM, mở bằng Excel).
 */
const moment = require('moment');
const {LINE_STATUS} = require('./payload');
const linkStatus = require('./link-status');

// Chặng 2 đã giao xong / đóng: không còn đi đường.
const LEG2_DONE = ['delivered', 'completed', 'archived', 'returned', 'cancelled'];
const MAX_ROWS = 5000;

const r3 = n => Math.round(Number(n || 0) * 1000) / 1000;
const ymd = d => (d ? moment(d).format('YYYY-MM-DD') : null);

/**
 * Dòng đang đi đường (một dòng phiếu kho = một dòng kết quả) theo bộ lọc.
 * @param {object} db
 * @param {{leg?: 1|2, hub?: string, product?: string, from?: string, to?: string}} f
 */
async function rows(db, f = {}){
    const params = [LINE_STATUS.SHIPPED, linkStatus.CONFIRMED_STATUSES, LEG2_DONE, linkStatus.ORDER_CANCELLED];
    const where = [];
    if (Number(f.leg) === 1 || Number(f.leg) === 2){ params.push(Number(f.leg)); where.push(`k.leg = $${params.length}`); }
    if (f.hub){ params.push(String(f.hub)); where.push(`h.id::text = $${params.length}`); }
    if (f.product){ params.push(`%${String(f.product).trim()}%`); where.push(`(p.code ILIKE $${params.length} OR p.name ILIKE $${params.length})`); }
    if (f.from){ params.push(String(f.from).slice(0, 10)); where.push(`(l.updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= $${params.length}::date`); }
    if (f.to){ params.push(String(f.to).slice(0, 10)); where.push(`(l.updated_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= $${params.length}::date`); }
    return (await db.pool.query(`
        SELECT k.tp_order, o.code AS order_code, k.leg, k.xeca_code, k.xeca_status, i.code AS inventory_code,
               ws.code AS from_code, ws.name AS from_name, h.id AS hub_id, h.partner, wh.name AS hub_name,
               l.id AS line, l.quantity, l.qty_base, l.qty_box, l.batch_id, l.expired_date, l.updated_at AS shipped_at,
               p.code AS product_code, p.name AS product_name, p.weight AS kg_per_base, u.code AS unit_code, u.name AS unit_name,
               c.name AS post_name
        FROM xeca_link k
        JOIN tp_order o ON o.id = k.tp_order
        JOIN wh_inventory i ON i.id = k.inventory
        JOIN wh_inventory_line l ON l.inventory = i.id AND l.status = $1
        JOIN product p ON p.id = l.product
        LEFT JOIN res_unit u ON u.id = l.unit
        LEFT JOIN wh_warehouse ws ON ws.id = i.source
        LEFT JOIN xeca_hub h ON h.warehouse = CASE WHEN k.leg = 1 THEN i.destination ELSE i.source END
        LEFT JOIN wh_warehouse wh ON wh.id = h.warehouse
        LEFT JOIN wh_inventory_buyer b ON b.id = i.id
        LEFT JOIN wh_customer c ON c.id = b.customer
        WHERE k.xeca_status = ANY($2::text[]) AND COALESCE(o.status, 0) <> $4
          AND (k.leg = 1 OR NOT (k.xeca_status = ANY($3::text[])))
          ${where.length ? 'AND ' + where.join(' AND ') : ''}
        ORDER BY l.updated_at DESC, l.id LIMIT ${MAX_ROWS}`, params)).rows;
}

/** Theo mặt hàng: gộp (mặt hàng, lô, hạn dùng, đơn vị). */
function byProduct(list){
    const m = new Map();
    for (const r of list){
        const lot = r.batch_id != null ? String(r.batch_id) : '';
        const key = `${r.product_code}|${lot}|${ymd(r.expired_date) || ''}|${r.unit_code || ''}`;
        const cur = m.get(key) || {product_code: r.product_code, product_name: r.product_name, lot, expired_date: ymd(r.expired_date),
            unit: r.unit_name || r.unit_code || '', quantity: 0, qty_box: 0, packs_missing: false, orders: new Set()};
        cur.quantity = r3(cur.quantity + Number(r.quantity));
        if (r.qty_box == null) cur.packs_missing = true; else cur.qty_box = Math.round((cur.qty_box + Number(r.qty_box)) * 100) / 100;
        cur.orders.add(r.order_code);
        m.set(key, cur);
    }
    return [...m.values()].map(x => Object.assign(x, {qty_box: x.packs_missing ? null : x.qty_box, order_count: x.orders.size,
        orders: [...x.orders].sort()})).sort((a, b) => a.product_code.localeCompare(b.product_code) || String(a.expired_date).localeCompare(String(b.expired_date)));
}

/** Theo vận đơn. */
function byOrder(list){
    const m = new Map();
    for (const r of list){
        const cur = m.get(r.tp_order) || {tp_order: r.tp_order, order_code: r.order_code, leg: r.leg, xeca_code: r.xeca_code, xeca_status: r.xeca_status,
            status_text: linkStatus.statusText(r.xeca_status, r.partner), inventory_code: r.inventory_code,
            from: r.leg === 1 ? (r.from_name || r.from_code || '') : (r.hub_name || ''),
            to: r.leg === 1 ? (r.hub_name || '') : (r.post_name || 'Bưu điện'), shipped_at: null, lines: 0, qty_box: 0, packs_missing: false, weight: 0};
        cur.lines += 1;
        if (r.qty_box == null) cur.packs_missing = true; else cur.qty_box = Math.round((cur.qty_box + Number(r.qty_box)) * 100) / 100;
        cur.weight = r3(cur.weight + Number(r.kg_per_base || 0) * Number(r.qty_base));
        if (!cur.shipped_at || new Date(r.shipped_at) > new Date(cur.shipped_at)) cur.shipped_at = r.shipped_at;
        m.set(r.tp_order, cur);
    }
    return [...m.values()].map(x => Object.assign(x, {qty_box: x.packs_missing ? null : x.qty_box, shipped_date: ymd(x.shipped_at)}))
        .sort((a, b) => new Date(b.shipped_at) - new Date(a.shipped_at));
}

/**
 * YCBS-03 đợt 3, Gói E phần 2 (mục 9.2.2–9.2.3): gắn vị trí hàng từ XECA (provider.locations, từng lô ≤ 200 vận đơn) vào danh sách theo vận đơn.
 * Lỗi (XECA tắt, mạng, XECA cũ chưa có cổng): giữ nguyên phần 1, trả location_error — màn hình hiện "Chưa lấy được vị trí từ XECA, bấm tải lại".
 */
async function attachLocations(orders, provider){
    if (!orders.length) return {};
    try {
        if (!provider || typeof provider.locations !== 'function') throw new Error('Chưa cấu hình Service Provider xeca-khovan');
        const found = new Map();
        for (let i = 0; i < orders.length; i += 200){
            const r = await provider.locations(orders.slice(i, i + 200).map(o => o.tp_order));
            for (const it of (r && r.items) || []) found.set(String(it.source_id), it);
        }
        for (const o of orders){
            const it = found.get(String(o.tp_order));
            // Không bao giờ chép số điện thoại (cổng XECA không trả; phòng hờ).
            o.location = it ? {step: it.step, status_text: it.status_text, holder_text: it.holder_text, holder_name: it.holder_name,
                last_at: it.last_at, warnings: it.warnings || []} : null;
        }
        return {};
    } catch (e){
        return {location_error: 'Chưa lấy được vị trí từ XECA, bấm tải lại'};
    }
}

/** Màn hình: {by_product, by_order, truncated, location_enabled?, location_error?}. */
async function view(db, f, opts = {}){
    const list = await rows(db, f);
    const out = {by_product: byProduct(list), by_order: byOrder(list), truncated: list.length >= MAX_ROWS};
    if (await require('./settings').readBool(db, require('./settings').KEYS.IN_TRANSIT_LOCATION)){
        out.location_enabled = true;
        const provider = opts.provider !== undefined ? opts.provider : await require('./push').getProvider(db).catch(() => null);
        Object.assign(out, await attachLocations(out.by_order, provider));
    }
    return out;
}

/** CSV UTF-8 có BOM (Excel đọc đúng tiếng Việt). */
function csv(header, data){
    const esc = v => {
        const s = v == null ? '' : String(v);
        return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return '﻿' + [header.map(h => esc(h[1]))].concat(data.map(r => header.map(h => esc(typeof h[0] === 'function' ? h[0](r) : r[h[0]]))))
        .map(r => r.join(',')).join('\r\n') + '\r\n';
}
const vnNum = n => (n == null ? '' : String(n).replace('.', ','));
const PRODUCT_COLS = [['product_code', 'Mã hàng'], ['product_name', 'Tên hàng'], ['lot', 'Lô'], ['expired_date', 'Hạn dùng'], ['unit', 'Đơn vị'],
    [r => vnNum(r.quantity), 'Số lượng'], [r => vnNum(r.qty_box), 'Số kiện'], ['order_count', 'Số vận đơn'], [r => r.orders.join(' '), 'Vận đơn']];
const ORDER_COLS = [['order_code', 'Vận đơn'], [r => `Chặng ${r.leg}`, 'Chặng'], ['xeca_code', 'Mã XECA'], ['status_text', 'Trạng thái XECA'],
    ['from', 'Kho đi'], ['to', 'Nơi đến'], ['shipped_date', 'Ngày xuất'], ['lines', 'Số dòng'], [r => vnNum(r.qty_box), 'Số kiện'], [r => vnNum(r.weight), 'Khối lượng (kg)']];

async function exportCsv(db, f, by){
    const v = await view(db, f);
    return by === 'order' ? csv(ORDER_COLS, v.by_order) : csv(PRODUCT_COLS, v.by_product);
}

module.exports = {rows, byProduct, byOrder, view, attachLocations, exportCsv, csv, LEG2_DONE, MAX_ROWS};
