/**
 * Tạo yêu cầu XECA từ một màn (SPEC-lilog-btcom-tich-hop §7) — phần thuần: kiểm tra input, gợi ý lô FEFO,
 * dựng dữ liệu phiếu kho + vận đơn. Không truy cập DB (DB nằm ở lib/create-request.js).
 *
 *  - Chặng 1 (b1):  phiếu INTERNAL (op 5, type 50) Kho nguồn → kho trung chuyển (hub); không giữ lô.
 *  - Chặng 2 (b14): phiếu SHIP (op 2, type 20) hub → blackhole, người mua = khách hàng được chọn; BTCOM chọn lô
 *    (quyết định D3, D-B). Mỗi dòng phiếu 1 vị trí (hold/_allocated yêu cầu mọi lô cùng vị trí với loc_from),
 *    số lượng theo đơn vị cơ bản (lô tính theo đơn vị cơ bản).
 */
const Ajv = require('ajv');

const OP = {SHIP: 2, INTERNAL: 5};
const TYPE = {SALE: 20, INTERNAL_TRANSFER: 50};
const REF_PREFIX = 'XECA-REQ-';

class RequestError extends Error {
    constructor(details){
        const list = Array.isArray(details) ? details : [details];
        super(list.join('; ')); // execute trả message cho người dùng
        this.code = 'XECA_REQUEST_INVALID';
        this.details = list;
    }
}

const ajv = new Ajv({allErrors: true});
const validateInput = ajv.compile({
    type: 'object',
    required: ['leg', 'owner', 'hub', 'planned_date', 'receiver_name', 'receiver_phone', 'client_ref', 'lines'],
    additionalProperties: false,
    properties: {
        leg: {enum: [1, 2]},
        owner: {type: 'integer', minimum: 1},
        hub: {type: 'string', pattern: '^[0-9a-fA-F-]{36}$'}, // kho trung chuyển (xeca_hub.id) — ADR XK-0006
        source: {type: 'integer', minimum: 1},
        customer: {type: 'integer', minimum: 1},
        planned_date: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
        receiver_name: {type: 'string', minLength: 1, maxLength: 200},
        receiver_phone: {type: 'string', pattern: '^[0-9+ .-]{8,20}$'},
        notes: {type: 'string', maxLength: 2000},
        client_ref: {type: 'string', pattern: '^[0-9a-fA-F-]{36}$'},
        // YCBS-01 §5.1 (chặng 1, tuỳ chọn): mã nhóm đơn, người nhận tại bến của đối tác.
        group_code: {type: 'string', maxLength: 50},
        hub_receiver: {
            type: 'object', additionalProperties: false,
            properties: {
                name: {type: 'string', maxLength: 250}, phone: {type: 'string', pattern: '^([0-9+ .-]{8,20})?$'},
                time: {type: 'string', maxLength: 30}, note: {type: 'string', maxLength: 250},
            },
        },
        lines: {
            type: 'array', minItems: 1, maxItems: 100,
            items: {
                type: 'object', required: ['product', 'unit', 'quantity'], additionalProperties: false,
                properties: {
                    product: {type: 'integer', minimum: 1},
                    unit: {type: 'integer', minimum: 1},
                    quantity: {type: 'number', exclusiveMinimum: 0},
                    lots: {
                        type: 'array', maxItems: 50,
                        items: {
                            type: 'object', required: ['source_line', 'qty'], additionalProperties: false,
                            properties: {source_line: {type: 'integer', minimum: 1}, qty: {type: 'number', exclusiveMinimum: 0}},
                        },
                    },
                },
            },
        },
    },
});

// b14 từ phiếu OUT có sẵn (YCBS-01 §5.6): chỉ nhập ngày giao mong muốn + ghi chú, không sửa dòng.
const validateOutInput = ajv.compile({
    type: 'object',
    required: ['inventory', 'planned_date', 'client_ref'],
    additionalProperties: false,
    properties: {
        inventory: {type: 'integer', minimum: 1},
        planned_date: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
        notes: {type: 'string', maxLength: 2000},
        client_ref: {type: 'string', pattern: '^[0-9a-fA-F-]{36}$'},
        // YCBS-03 gói A (2.0.0): Vận hành BTCOM nhập đè người nhận ngay trên màn hình — chỉ ghi vào vận đơn.
        receiver_name: {type: 'string', maxLength: 200},
        receiver_phone: {type: 'string', maxLength: 30},
    },
});

function checkOutInput(input){
    if (!validateOutInput(input)){
        throw new RequestError(validateOutInput.errors.map(e => `${e.instancePath || '/'} ${e.message}`));
    }
    return input;
}

/**
 * b14 — phân bổ lô cho phiếu OUT có sẵn (YCBS-01 §5.6, SPEC-ycbs01 §6.6): FEFO trên tồn khả dụng của kho trung chuyển, BỎ QUA lô
 * thiếu hạn dùng; mỗi dòng lấy trong MỘT vị trí (giai đoạn 1). Thiếu tồn thì báo số thiếu từng dòng, không tạo lệnh.
 * @param {{id, product, product_code, qty_base}[]} lines dòng cần giữ lô (theo thứ tự)
 * @param {Map<number, {id, location, qty_instock, expired_date}[]>} stockByProduct tồn đã sắp FEFO — bị trừ dần
 * @returns {Map<number, {loc_from, allocated}>} id dòng -> kế hoạch giữ lô
 */
function planOutHolds(lines, stockByProduct){
    const plans = new Map();
    const errors = [];
    for (const l of lines){
        const label = `${l.product_code}: `;
        const pool = (stockByProduct.get(l.product) || []).filter(s => s.expired_date && Number(s.qty_instock) > 0);
        const need = round3(l.qty_base);
        // Vị trí đầu tiên (theo FEFO) đủ hàng cho cả dòng.
        const locations = [...new Set(pool.map(s => s.location))];
        let chosen = null;
        for (const loc of locations){
            const atLoc = pool.filter(s => s.location === loc);
            if (round3(atLoc.reduce((t, s) => t + Number(s.qty_instock), 0)) >= need){ chosen = atLoc; break; }
        }
        if (!chosen){
            const total = round3(pool.reduce((t, s) => t + Number(s.qty_instock), 0));
            errors.push(total >= need
                ? `${label}cần ${need}, đủ tồn nhưng không có vị trí nào đủ một mình (giai đoạn 1 lấy một vị trí)`
                : `${label}cần ${need}, tồn khả dụng có hạn dùng ${total} — thiếu ${round3(need - total)} (đơn vị cơ bản)`);
            continue;
        }
        const lots = suggestFefo(need, chosen, label);
        for (const lot of lots){
            const s = chosen.find(x => x.id === lot.source_line);
            s.qty_instock = round3(Number(s.qty_instock) - lot.qty);
        }
        plans.set(l.id, {loc_from: chosen[0].location, allocated: lots.map(x => ({id: x.source_line, qty_select: x.qty}))});
    }
    if (errors.length) throw new RequestError(errors);
    return plans;
}

/** Kiểm tra input từ form. Trả input đã chuẩn hoá hoặc ném RequestError. */
function checkInput(input){
    if (!validateInput(input)){
        throw new RequestError(validateInput.errors.map(e => `${e.instancePath || '/'} ${e.message}`));
    }
    const errors = [];
    if (input.leg === 1 && !input.source) errors.push('Chặng 1: chọn kho nguồn');
    if (input.leg === 2 && !input.customer) errors.push('Chặng 2: chọn điểm nhận hàng');
    if (input.leg === 1 && input.lines.some(l => l.lots)) errors.push('Chặng 1 không chọn lô (thủ kho "Xuất kho XECA" theo FEFO)');
    if (input.leg === 2 && (input.group_code || input.hub_receiver)) errors.push('Mã nhóm đơn và người nhận tại bến chỉ cho chặng 1');
    const products = input.lines.map(l => l.product);
    if (new Set(products).size !== products.length) errors.push('Mỗi sản phẩm chỉ một dòng');
    if (errors.length) throw new RequestError(errors);
    return input;
}

const round3 = n => Math.round(Number(n) * 1000) / 1000;

/**
 * Gợi ý lô FEFO: lấy từ các dòng tồn đã sắp theo hạn dùng, ngày nhập (thứ tự allocator của Lilog).
 * @param {number} qtyBase số cần (đơn vị cơ bản)
 * @param {{id, qty_instock}[]} stock
 * @returns {{source_line, qty}[]} — ném RequestError nếu thiếu tồn
 */
function suggestFefo(qtyBase, stock, label = ''){
    let remain = round3(qtyBase);
    const out = [];
    for (const s of stock){
        if (remain <= 0) break;
        const take = Math.min(remain, round3(s.qty_instock));
        if (take > 0) out.push({source_line: s.id, qty: take});
        remain = round3(remain - take);
    }
    if (remain > 0) throw new RequestError(`${label}thiếu tồn ${remain} (đơn vị cơ bản)`);
    return out;
}

/**
 * Kiểm tra lô BTCOM chọn cho 1 dòng và chia theo vị trí.
 * @param {{source_line, qty}[]} lots
 * @param {Map<number, {id, location, qty_instock}>} stockById tồn hợp lệ (đúng chủ hàng, sản phẩm, Kho trung chuyển)
 * @returns {{location, qty, allocated: {id, qty_select}[]}[]}
 */
function groupLotsByLocation(qtyBase, lots, stockById, label = ''){
    const errors = [];
    const byLoc = new Map();
    let sum = 0;
    for (const lot of lots){
        const s = stockById.get(lot.source_line);
        if (!s){
            errors.push(`${label}lô #${lot.source_line} không thuộc tồn khả dụng của chủ hàng tại kho trung chuyển`);
            continue;
        }
        if (round3(lot.qty) > round3(s.qty_instock)) errors.push(`${label}lô #${lot.source_line} chỉ còn ${round3(s.qty_instock)}`);
        sum = round3(sum + lot.qty);
        if (!byLoc.has(s.location)) byLoc.set(s.location, {location: s.location, qty: 0, allocated: []});
        const g = byLoc.get(s.location);
        g.qty = round3(g.qty + lot.qty);
        g.allocated.push({id: s.id, qty_select: round3(lot.qty)});
    }
    if (!errors.length && sum !== round3(qtyBase)) errors.push(`${label}tổng lô ${sum} khác số lượng ${round3(qtyBase)}`);
    if (errors.length) throw new RequestError(errors);
    return [...byLoc.values()];
}

/**
 * Dựng dữ liệu phiếu kho (wh.inventory.write) + kế hoạch giữ lô (chặng 2, theo thứ tự dòng).
 * @param {object} p {leg, owner, source, destination, planned_date, notes, client_ref, buyer?, lines}
 *   lines chặng 1: [{product, unit, quantity, price}]
 *   lines chặng 2: [{product, unit (cơ bản), price, groups: [{location, qty, allocated}]}]
 */
function buildInventory(p){
    const header = {
        operation: p.leg === 1 ? OP.INTERNAL : OP.SHIP,
        type: p.leg === 1 ? TYPE.INTERNAL_TRANSFER : TYPE.SALE,
        source: p.source, destination: p.destination, owner: p.owner,
        planned_date: p.planned_date, reference: REF_PREFIX + p.client_ref,
        notes: p.notes || undefined,
    };
    if (p.buyer) header.buyer = p.buyer;
    const lines = [];
    const plan = [];
    for (const l of p.lines){
        if (p.leg === 1){
            lines.push({product: l.product, unit: l.unit, quantity: l.quantity, price: l.price || 0});
            plan.push(null);
            continue;
        }
        for (const g of l.groups){
            lines.push({product: l.product, unit: l.unit, quantity: g.qty, price: l.price || 0, loc_from: g.location});
            plan.push({loc_from: g.location, allocated: g.allocated});
        }
    }
    // Kế hoạch giữ lô lưu ở meta để "Thử lại" (D-C) giữ đúng lô BTCOM đã chọn.
    header.meta = {xeca: {leg: p.leg, plan}};
    header.lines = lines;
    return header;
}

/**
 * Dựng dữ liệu vận đơn (tp.order.write): 1 dòng vận đơn ↔ 1 dòng phiếu (wh_sources), chủ hàng = chủ hàng phiếu.
 * @param {object} p {owner, carrier, pickup, drop_point, receiver_name, receiver_phone, planned_date, notes, client_ref}
 * @param {{id, product, quantity, price}[]} invLines dòng phiếu vừa tạo (theo thứ tự)
 * @param {Map<number, {name, code, weight}>} products
 */
function buildOrder(p, invLines, products){
    return {
        owner: p.owner, carrier: p.carrier, pickup: p.pickup, drop_point: p.drop_point,
        receiver_name: p.receiver_name, receiver_phone: p.receiver_phone,
        planned_date: p.planned_date, reference: REF_PREFIX + p.client_ref, notes: p.notes || undefined,
        // tp.order.is_cod bắt buộc (không tự lấy default khi ghi); vận đơn XECA không thu hộ.
        is_cod: false, is_express: false,
        lines: invLines.map(l => {
            const prod = products.get(l.product) || {};
            return {
                product: prod.name || String(l.product), product_code: prod.code, quantity: Number(l.quantity),
                price: Number(l.price) || 0,
                wh_sources: [{id: l.id, quantity: Number(l.quantity)}],
            };
        }),
    };
}

/** Dòng phiếu cần giữ lô (chặng 2): dòng còn NEW + kế hoạch theo thứ tự dòng. */
function holdLines(invLines, plan, statusNew = 1){
    const out = [];
    invLines.forEach((l, i) => {
        const pl = plan && plan[i];
        if (!pl || l.status !== statusNew) return;
        out.push({id: l.id, unit: l.unit, quantity: Number(l.quantity), _approved: Number(l.quantity),
            loc_from: pl.loc_from, _allocated: pl.allocated});
    });
    return out;
}

/**
 * Kiểm lại kế hoạch giữ lô với tồn hiện tại trước khi giữ (D-C, SPEC-lilog-btcom-tich-hop §7.7). Kế hoạch lập lúc tạo;
 * vận đơn nằm nháp (vd thiếu quyền kho) thì lô có thể đã bị phiếu khác giữ / xuất → allocator báo "vượt giới hạn".
 *  - Mọi dòng NEW còn đủ tồn ở đúng lô + vị trí đã chọn → giữ nguyên kế hoạch (lô BTCOM chọn).
 *  - Thiếu → lập lại FEFO (planOutHolds) cho các dòng NEW; không đủ tồn → RequestError thiếu từng sản phẩm.
 * @param invLines dòng phiếu theo thứ tự kế hoạch {id, product, product_code, qty_base, status}
 * @param stockByProduct Map product → dòng STOCK_SQL hiện tại (không bị sửa)
 * @returns {{plan: Array, replanned: boolean}}
 */
function refreshHoldPlan(invLines, plan, stockByProduct, statusNew = 1){
    const pending = invLines.map((l, i) => ({l, pl: plan && plan[i]})).filter(x => x.pl && x.l.status === statusNew);
    if (!pending.length) return {plan, replanned: false};
    const left = new Map();
    for (const rows of stockByProduct.values()) for (const s of rows) left.set(s.id, {location: s.location, qty: Number(s.qty_instock)});
    const fits = pending.every(({pl}) => (pl.allocated || []).every(a => {
        const s = left.get(a.id);
        if (!s || s.location !== pl.loc_from) return false;
        s.qty = round3(s.qty - Number(a.qty_select));
        return s.qty >= 0;
    }));
    if (fits) return {plan, replanned: false};
    const copy = new Map([...stockByProduct].map(([p, rows]) => [p, rows.map(s => Object.assign({}, s))]));
    const fresh = planOutHolds(pending.map(({l}) => ({id: l.id, product: l.product, product_code: l.product_code, qty_base: Number(l.qty_base)})), copy);
    return {plan: invLines.map((l, i) => fresh.get(l.id) || (plan && plan[i]) || null), replanned: true};
}

module.exports = {OP, TYPE, REF_PREFIX, RequestError, checkInput, checkOutInput, planOutHolds, suggestFefo, groupLotsByLocation, buildInventory, buildOrder, holdLines, refreshHoldPlan};
