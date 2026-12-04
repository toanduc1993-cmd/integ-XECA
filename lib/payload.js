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
 *  - YCBS-01 (SPEC-ycbs01 §11.2 L1): mọi dòng gửi unit_weight (kg / đơn vị dòng). Chặng 1 gửi group_code + người nhận tại bến
 *    (xeca_link). Chặng 2 gửi v4_order_code (reference của phiếu OUT), unit_price (giá bán trên phiếu OUT, theo đơn vị dòng) và
 *    pack_size (product.items_per_box đổi sang đơn vị dòng; 0 / rỗng -> null).
 *  - YCBS-03 Gói C: mọi dòng gửi qty_box (số kiện của Lilog, nguyên giá trị); chặng 2 kèm box_group (mã dòng phiếu).
 *  - Chặng 1 sau b7: báo xuất kho (stock_shipped, L3) và sửa lô / HSD (lot_updated, L4) — lib/ship-out.js.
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
/**
 * YCBS-03 đợt 3, việc 12 (C4): số kiện gói tính từ quy cách khi Lilog để trống = số đơn vị cơ bản ÷ số đơn vị một thùng, làm tròn 2 chữ số
 * (như Lilog tính). Không có quy cách -> null.
 */
function packsFromPackaging(qtyBase, itemsPerBox){
    if (!(Number(itemsPerBox) > 0) || !Number.isFinite(Number(qtyBase))) return null;
    return Math.round(Number(qtyBase) / Number(itemsPerBox) * 100) / 100;
}

/**
 * @param {{fromPackaging?: boolean}} [opts] fromPackaging: bật integ.xeca.packs_from_packaging
 */
function buildLines(leg, rows, lots, opts = {}){
    const errors = [];
    const out = [];
    for (const r of rows){
        const ratio = Number(r.qty_base) > 0 ? Number(r.quantity) / Number(r.qty_base) : 1; // đơn vị dòng / đơn vị cơ sở
        const kgPerBase = Number(r.qty_base) > 0 ? Number(r.weight_kg || 0) / Number(r.qty_base) : 0;
        if (!(Number(r.weight_kg) > 0)) errors.push(`Dòng ${r.product_code}: thiếu khối lượng (kg)`);
        const unitWeight = ratio > 0 ? round3(kgPerBase / ratio) : 0;
        // YCBS-03 Gói C (2.1.0): số kiện = wh_inventory_line.qty_box của Lilog, gửi nguyên (XECA không tự tính); trống -> null.
        let qtyBox = r.qty_box == null || !Number.isFinite(Number(r.qty_box)) ? null : Number(r.qty_box);
        // YCBS-03 đợt 3, việc 12 (bật thiết lập): Lilog trống mà mặt hàng có quy cách -> gói tính, đánh dấu "gói tính".
        const est = opts.fromPackaging && qtyBox == null ? packsFromPackaging(r.qty_base, r.items_per_box) : null;
        if (est != null) qtyBox = est;
        const src = est != null ? {qty_box_source: 'package'} : {};
        if (leg === 1){
            out.push({
                source_line_id: String(r.id), product_code: r.product_code, product_name: r.product_name,
                unit: r.unit_code || undefined, qty: round3(r.quantity), weight: round3(r.weight_kg), unit_weight: unitWeight,
                qty_box: qtyBox, ...src,
            });
            continue;
        }
        const pack = Number(r.items_per_box) > 0 ? round3(Number(r.items_per_box) * ratio) : null;
        const price = Number(r.price) > 0 && ratio > 0 ? Math.round(Number(r.price) / ratio * 100) / 100 : 0;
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
                unit_weight: unitWeight, unit_price: price, pack_size: pack,
                // Chặng 2: Lilog chỉ có số kiện theo DÒNG PHIẾU (lô đang giữ không có) — mọi dòng lô của cùng dòng phiếu mang số của dòng phiếu
                // và box_group = mã dòng phiếu; XECA tính số kiện mỗi dòng phiếu một lần (quyết định 01/12/2026).
                qty_box: qtyBox, ...src, box_group: String(r.id),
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

function envelopeOf(eventType, payload){
    return {
        event_type: eventType,
        event_id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'lilog-btcom',
        version: 'v1',
        payload,
    };
}

/** Phiếu OUT tạo từ đơn bán: reference = mã đơn V4. Phiếu do màn XECA cũ tạo có reference XECA-REQ-… -> không gửi. */
function v4Code(inv){
    const ref = String(inv.reference || '').trim();
    return ref && !ref.startsWith('XECA-') ? ref.slice(0, 50) : undefined;
}

function receiverOf(link){
    const r = link && link.receiver;
    if (!r) return undefined;
    const out = {};
    for (const k of ['name', 'phone', 'time', 'note']) if (r[k]) out[k] = String(r[k]);
    return Object.keys(out).length ? out : undefined;
}

function buildEnvelope(eventType, ctx){
    const {order, inv, leg, ownerCode, pickup, drop, lines, reason, hub, link} = ctx;
    const payload = {source_id: String(order.id)};
    if (eventType !== 'transport_request.cancelled'){
        Object.assign(payload, {
            source_code: order.code, inventory_id: String(inv.id), inventory_code: inv.code,
            leg, owner_code: ownerCode,
            requested_date: ymd(order.planned_date || inv.planned_date || new Date()),
            pickup, drop_point: drop, lines,
        });
        if (hub) payload.hub = hub;
        if (leg === 1){
            if (link && link.group_code) payload.group_code = link.group_code;
            const receiver = receiverOf(link);
            if (receiver) payload.receiver = receiver;
        } else {
            const v4 = v4Code(inv);
            if (v4) payload.v4_order_code = v4;
        }
    }
    if (reason) payload.reason = reason;
    return envelopeOf(eventType, payload);
}

/** L3 — báo xuất kho phiếu chuyển kho (b7). lines: [{source_line_id (dòng gốc), lot, expired_date, qty}] — lib/ship-out.js. */
function stockShippedEnvelope(order, inv, reportNo, lines, shippedAt, handoverPacks){
    return envelopeOf('transport_request.stock_shipped', Object.assign({
        source_id: String(order.id), inventory_code: inv.code, report_no: reportNo,
        shipped_at: (shippedAt ? new Date(shippedAt) : new Date()).toISOString(),
        lines: lines.map(l => ({source_line_id: String(l.source_line_id), lot: l.lot == null ? null : String(l.lot),
            expired_date: l.expired_date || null, qty: round3(l.qty),
            // YCBS-03 Gói C: số kiện Lilog của lô (cộng qty_box các dòng đã xuất cùng lô — lib/ship-out.js reportLines).
            ...(l.qty_box !== undefined ? {qty_box: l.qty_box} : {}),
            // YCBS-03 đợt 3, việc 12: số gói tính (chỉ có khi bật integ.xeca.packs_from_packaging).
            ...(l.qty_box_source ? {qty_box_source: l.qty_box_source} : {})})),
    // YCBS-03 Gói C: "Tổng số kiện thực giao" thủ kho nhập (chỉ gửi khi có — XECA đợt 2 trở lên hiểu trường này).
    }, Number.isInteger(handoverPacks) ? {handover_packs: handoverPacks} : {}));
}

/** L4 — sửa lô / hạn dùng sau b7. lines: [{source_line_id, old_lot, lot, expired_date}]. */
function lotUpdatedEnvelope(order, lines){
    return envelopeOf('transport_request.lot_updated', {
        source_id: String(order.id),
        lines: lines.map(l => ({source_line_id: String(l.source_line_id), old_lot: l.old_lot == null ? '' : String(l.old_lot),
            lot: l.lot == null ? null : String(l.lot), expired_date: l.expired_date || null})),
    });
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
 * Người nhận / SĐT tại bưu điện (chặng 2) từ vận đơn — XECA bắt buộc khi in phiếu xuất kho PX (SPEC-ycbs01 §8.2).
 * Thiếu thì gửi điểm giao không có contact (LAB 03/11/2026, KV2-261103-00044: chặn in "Thiếu người nhận / số điện thoại").
 */
function dropContact(order){
    const text = [order.receiver_name, order.receiver_phone].map(v => String(v || '').trim()).filter(Boolean).join(' · ');
    return text ? text.slice(0, 250) : undefined;
}

/** Họ tên, số điện thoại người nhận chặng 2 hai trường riêng (YCBS-03 §2.5): {contact_name?, contact_phone?} — bỏ ô rỗng. */
function dropFields(order){
    const out = {};
    const name = String(order.receiver_name || '').trim();
    const phone = String(order.receiver_phone || '').trim();
    if (name) out.contact_name = name.slice(0, 200);
    if (phone) out.contact_phone = phone.slice(0, 30);
    return out;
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
async function load(db, tpOrderId, eventType, opts = {}){
    const q = (sql, p) => db.pool.query(sql, p).then(r => r.rows);
    const order = (await q('SELECT * FROM tp_order WHERE id = $1', [tpOrderId]))[0];
    if (!order) throw new PayloadError(`Không có vận đơn ${tpOrderId}`);
    const rows = await q(`
        SELECT DISTINCT l.id, l.inventory, l.status, l.quantity, l.qty_base, l.unit,
               u.code AS unit_code, p.code AS product_code, p.name AS product_name, p.items_per_box, l.price, l.qty_box,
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
    // SELECT *: cột receiver_override (đợt 3, Gói D) có thể chưa có khi chưa chạy migration.
    const link = (await q('SELECT * FROM xeca_link WHERE tp_order = $1', [tpOrderId]))[0];
    const drop = addressPoint(await addr(order.drop_point), leg === 1 ? hub.name : 'Bưu điện');
    if (leg === 2){
        // YCBS-03 §2.5 (2.0.0): gửi họ tên, số điện thoại hai trường riêng; GIỮ `contact` (chuỗi ghép) trong phiên bản này để XECA
        // bản cũ vẫn đọc được. XECA phải phát hành trước (XECA cũ từ chối trường lạ trong điểm giao).
        // YCBS-03 đợt 3, Gói D: đã "Đổi người nhận" khi vận đơn khoá -> gửi lại vẫn mang người nhận hiện hành, không trả về người cũ.
        const ov = link && link.receiver_override;
        const who = ov && (ov.name || ov.phone) ? Object.assign({}, order, {receiver_name: ov.name, receiver_phone: ov.phone}) : order;
        if (dropContact(who)) drop.contact = dropContact(who);
        Object.assign(drop, dropFields(who));
    }
    const envelope = buildEnvelope(eventType, {
        order, inv, leg, link, ownerCode: owner ? owner.code : undefined,
        pickup: addressPoint(await addr(order.pickup), leg === 1 ? 'Kho tổng BTCOM' : hub.name),
        drop,
        hub: hubPayload(hub),
        lines: eventType === 'transport_request.cancelled' ? undefined
            : buildLines(leg, rows, lots, {fromPackaging: await require('./settings').readBool(db, require('./settings').KEYS.PACKS_FROM_PACKAGING)}),
        // YCBS-03 Gói H: lý do "Gửi lại không sửa" (XECA ghi vào điểm kiểm source_update).
        reason: eventType === 'transport_request.updated' && opts.reason ? String(opts.reason).slice(0, 250) : undefined,
    });
    return {envelope, order, inv, leg};
}

/** YCBS-03 đợt 3, Gói D: người nhận hiện hành (xeca_link.receiver_override nếu đã đổi khi vận đơn khoá, không thì vận đơn). */
function receiverUpdatedEnvelope(order, link){
    const o = (link && link.receiver_override) || {};
    const name = String(o.name || order.receiver_name || '').trim().slice(0, 250);
    const phone = String(o.phone || order.receiver_phone || '').trim().slice(0, 30);
    const receiver = {name, phone};
    if (o.note) receiver.note = String(o.note).slice(0, 250);
    return envelopeOf('transport_request.receiver_updated', {source_id: String(order.id), receiver,
        ...(o.by ? {by: String(o.by).slice(0, 100)} : {})});
}

/** YCBS-03 Gói J: thủ kho kho tổng không đồng ý số tài xế báo thiếu (lý do bắt buộc) — XECA mở khoá nhận hàng. */
function shortageDeclinedEnvelope(order, d){
    return envelopeOf('transport_request.shortage_declined', {source_id: String(order.id), report_no: Number(d.report_no),
        reason: String(d.reason || '').slice(0, 250), by: d.by ? String(d.by).slice(0, 100) : undefined});
}

module.exports = {OP, LINE_STATUS, PayloadError, detectLeg, buildLines, packsFromPackaging, receiverUpdatedEnvelope, buildEnvelope, stockShippedEnvelope, lotUpdatedEnvelope, shortageDeclinedEnvelope,
    parseSourceLineId, addressPoint, dropContact, dropFields, checkOwner, v4Code, load};
