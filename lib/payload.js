/**
 * Dựng envelope transport_request.* gửi XECA (SPEC-xeca-khovan §4.1, SPEC-lilog-btcom-tich-hop §3).
 *
 * Quy ước:
 *  - Kho trung chuyển (hub) của đối tác — bảng xeca_hub (ADR XK-0006); payload.hub = {code, name, partner, address, lat, lng}.
 *  - Chặng 1 (INTERNAL Kho tổng → hub): 1 dòng XECA = 1 dòng phiếu; source_line_id = id dòng phiếu.
 *    Lô do Lilog chọn FIFO lúc xuất (b7) nên chưa gửi lô.
 *  - Chặng 2 (SHIP từ Kho trung chuyển): dòng phải ĐANG GIỮ LÔ (PROPOSAL); tách mỗi lô đã giữ thành 1 dòng XECA,
 *    source_line_id = "{id dòng phiếu}:{id dòng lô nguồn}", lot = batch_id, expired_date của lô.
 *  - Số lượng theo ĐƠN VỊ CỦA DÒNG PHIẾU (người hiện trường đếm theo đơn vị này).
 *  - KHÔNG gửi giá.
 */
const crypto = require('crypto');
const moment = require('moment');
const {listHubs, hubOfWarehouse, hubPayload} = require('./hubs');

const OP = {RECEIVE: 1, SHIP: 2, INTERNAL: 5};
const LINE_STATUS = {NEW: 1, SHIPPABLE: 11, PROPOSAL: 9, SHIPPED: 2, RECEIVED: 3, CANCELED: 8};

class PayloadError extends Error {
    constructor(details){
        super('PAYLOAD_INVALID');
        this.code = 'PAYLOAD_INVALID';
        this.details = Array.isArray(details) ? details : [details];
        this.retryable = false;
    }
}

/**
 * Nhận ra chặng theo danh sách hub đang hoạt động (ADR XK-0006):
 * INTERNAL có kho đến là hub → chặng 1; SHIP có kho xuất là hub → chặng 2.
 * @returns {{leg: 1|2, hub}}
 */
function detectLeg(inv, hubs){
    if (!hubs || !hubs.length) throw new PayloadError('Chưa khai báo kho trung chuyển (Vận chuyển → XECA → Kho trung chuyển)');
    if (inv.operation === OP.INTERNAL){
        const hub = hubOfWarehouse(hubs, inv.destination);
        if (hub) return {leg: 1, hub};
    }
    if (inv.operation === OP.SHIP){
        const hub = hubOfWarehouse(hubs, inv.source);
        if (hub) return {leg: 2, hub};
    }
    throw new PayloadError(`Phiếu ${inv.code} không phải chuyển kho tới kho trung chuyển hoặc xuất từ kho trung chuyển`);
}

function round3(n){
    return Math.round(Number(n) * 1000) / 1000;
}

function ymd(d){
    return d ? moment(d).format('YYYY-MM-DD') : undefined;
}

/**
 * @param {number} leg
 * @param {Array} rows dòng phiếu: {id, product_code, product_name, unit_code, quantity, qty_base, weight_kg, status}
 * @param {Map<number, Array>} lots chặng 2: id dòng -> [{line_source, qty_base, batch_id, expired_date}]
 */
function buildLines(leg, rows, lots){
    const errors = [];
    const out = [];
    for (const r of rows){
        const ratio = Number(r.qty_base) > 0 ? Number(r.quantity) / Number(r.qty_base) : 1; // đơn vị dòng / đơn vị cơ sở
        const kgPerBase = Number(r.qty_base) > 0 ? Number(r.weight_kg || 0) / Number(r.qty_base) : 0;
        if (!(Number(r.weight_kg) > 0)) errors.push(`Dòng ${r.product_code}: thiếu khối lượng (kg)`);
        if (leg === 1){
            out.push({
                source_line_id: String(r.id), product_code: r.product_code, product_name: r.product_name,
                unit: r.unit_code || undefined, qty: round3(r.quantity), weight: round3(r.weight_kg),
            });
            continue;
        }
        if (r.status !== LINE_STATUS.PROPOSAL){
            errors.push(`Dòng ${r.product_code}: chặng 2 phải giữ lô trước khi giao XECA`);
            continue;
        }
        const held = (lots && lots.get(r.id)) || [];
        if (held.length === 0){
            errors.push(`Dòng ${r.product_code}: chưa có lô được giữ`);
            continue;
        }
        for (const lot of held){
            out.push({
                source_line_id: `${r.id}:${lot.line_source}`, product_code: r.product_code, product_name: r.product_name,
                unit: r.unit_code || undefined, qty: round3(lot.qty_base * ratio), weight: round3(lot.qty_base * kgPerBase),
                lot: String(lot.batch_id != null ? lot.batch_id : lot.line_source), expired_date: ymd(lot.expired_date),
            });
        }
    }
    if (errors.length) throw new PayloadError(errors);
    return out;
}

/** Tách source_line_id "{line}:{line_source}" (chặng 2) hoặc "{line}" (chặng 1). */
function parseSourceLineId(sid){
    const [line, source] = String(sid).split(':');
    return {line: parseInt(line, 10), line_source: source !== undefined ? parseInt(source, 10) : null};
}

function buildEnvelope(eventType, ctx){
    const {order, inv, leg, ownerCode, pickup, drop, lines, reason, hub} = ctx;
    const payload = {source_id: String(order.id)};
    if (eventType !== 'transport_request.cancelled'){
        Object.assign(payload, {
            source_code: order.code, inventory_id: String(inv.id), inventory_code: inv.code,
            leg, owner_code: ownerCode,
            requested_date: ymd(order.planned_date || inv.planned_date || new Date()),
            pickup, drop_point: drop, lines,
        });
        if (hub) payload.hub = hub;
    }
    if (reason) payload.reason = reason;
    return {
        event_type: eventType,
        event_id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'lilog-btcom',
        version: 'v1',
        payload,
    };
}

function addressPoint(addr, fallbackName){
    if (!addr) return {name: fallbackName};
    const text = [addr.line1, addr.ward, addr.district, addr.province].filter(Boolean).join(', ');
    const p = {name: addr.name || fallbackName, address: text || undefined};
    if (Number.isFinite(Number(addr.lat)) && addr.lat !== null) p.lat = Number(addr.lat);
    if (Number.isFinite(Number(addr.lng)) && addr.lng !== null) p.lng = Number(addr.lng);
    return p;
}

/**
 * Vận đơn phải cùng chủ hàng với phiếu kho. svc-xeca chỉ thấy vận đơn của chủ hàng được gán (PLAN P0.3 — không cấp
 * ALL_STORER): vận đơn thiếu/sai chủ hàng vẫn gửi được sang XECA, nhưng sự kiện XECA gửi về sẽ lỗi "Cannot find tp.order"
 * sau khi phiếu đã xuất. Huỷ thì vẫn cho gửi để XECA dừng việc.
 */
function checkOwner(order, inv, eventType){
    if (eventType === 'transport_request.cancelled' || order.owner === inv.owner) return;
    throw new PayloadError(order.owner == null
        ? `Vận đơn ${order.code} chưa chọn chủ hàng (phiếu kho ${inv.code} thuộc chủ hàng #${inv.owner})`
        : `Chủ hàng vận đơn ${order.code} (#${order.owner}) khác chủ hàng phiếu kho ${inv.code} (#${inv.owner})`);
}

/** Nạp dữ liệu từ DB rồi dựng envelope. */
async function load(db, tpOrderId, eventType){
    const q = (sql, p) => db.pool.query(sql, p).then(r => r.rows);
    const order = (await q('SELECT * FROM tp_order WHERE id = $1', [tpOrderId]))[0];
    if (!order) throw new PayloadError(`Không có vận đơn ${tpOrderId}`);
    const rows = await q(`
        SELECT DISTINCT l.id, l.inventory, l.status, l.quantity, l.qty_base, l.unit,
               u.code AS unit_code, p.code AS product_code, p.name AS product_name,
               COALESCE(NULLIF(tl.weight, 0), p.weight * l.qty_base) AS weight_kg
        FROM tp_order_line tl
        JOIN tp_order_wh m ON m.torder_line = tl.id
        JOIN wh_inventory_line l ON l.id = m.inventory_line
        JOIN product p ON p.id = l.product
        LEFT JOIN res_unit u ON u.id = l.unit
        WHERE tl.tporder = $1 AND l.status <> $2
        ORDER BY l.id`, [tpOrderId, LINE_STATUS.CANCELED]);
    const invIds = [...new Set(rows.map(r => r.inventory))];
    if (invIds.length !== 1){
        throw new PayloadError(invIds.length === 0 ? 'Vận đơn chưa gắn dòng phiếu kho' : 'Vận đơn XECA chỉ được gắn với đúng 1 phiếu kho');
    }
    const inv = (await q('SELECT * FROM wh_inventory WHERE id = $1', [invIds[0]]))[0];
    checkOwner(order, inv, eventType);
    const {leg, hub} = detectLeg(inv, await listHubs(db));
    const lots = new Map();
    if (leg === 2){
        const lo = await q(`
            SELECT lo.line, lo.line_source, lo.quantity AS qty_base, lo.batch_id, s.expired_date
            FROM wh_inventory_line_out lo JOIN wh_inventory_line s ON s.id = lo.line_source
            WHERE lo.line = ANY($1::int[]) ORDER BY s.expired_date NULLS LAST, lo.line_source`, [rows.map(r => r.id)]);
        for (const r of lo){
            if (!lots.has(r.line)) lots.set(r.line, []);
            lots.get(r.line).push(r);
        }
    }
    const owner = (await q('SELECT code FROM wh_storer WHERE id = $1', [inv.owner]))[0];
    const addr = async id => id ? (await q('SELECT * FROM res_address WHERE id = $1', [id]))[0] : null;
    const envelope = buildEnvelope(eventType, {
        order, inv, leg, ownerCode: owner ? owner.code : undefined,
        pickup: addressPoint(await addr(order.pickup), leg === 1 ? 'Kho tổng BTCOM' : hub.name),
        drop: addressPoint(await addr(order.drop_point), leg === 1 ? hub.name : 'Bưu điện'),
        hub: hubPayload(hub),
        lines: eventType === 'transport_request.cancelled' ? undefined : buildLines(leg, rows, lots),
    });
    return {envelope, order, inv, leg};
}

module.exports = {OP, LINE_STATUS, PayloadError, detectLeg, buildLines, buildEnvelope, parseSourceLineId, addressPoint, checkOwner, load};
