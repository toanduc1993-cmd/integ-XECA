/**
 * Tạo yêu cầu XECA từ một màn (SPEC-lilog-btcom-tich-hop §7) — phần truy cập DB.
 *
 * Chạy dưới tài khoản NGƯỜI DÙNG (context của model), nên quyền kho/vận đơn/chủ hàng sẵn có của Lilog vẫn áp dụng.
 * Trình tự:
 *   1. Kiểm tra trước (cấu hình, địa chỉ, quyền, tồn, lô) — chưa ghi gì.
 *   2. MỘT transaction: wh.inventory.write + tp.order.write (DRAFT, owner = chủ hàng phiếu, wh_sources).
 *   3. Chặng 2: wh.inventory.hold theo lô đã chọn.   } tự commit riêng trong Lilog — hỏng thì giữ nháp,
 *   4. tp.order.ready → worker đẩy sang XECA.          } ghi lỗi vào xeca_link, "Thử lại" = continueRequest (D-C).
 */
const R = require('./request');
const {listHubs} = require('./hubs');
const whAuth = require('../../warehouse/auth');
const tpAuth = require('../../transport/auth');

const LINE_NEW = 1;
const ORDER_DRAFT = 1;
const WAREHOUSE_BLACKHOLE = 'blackhole';

/** Tồn khả dụng theo lô của 1 sản phẩm, 1 chủ hàng, 1 kho — thứ tự FEFO như allocator của Lilog. */
const STOCK_SQL = `
    SELECT l.id, l.location, lo.name AS location_name, l.qty_instock, l.batch_id, l.expired_date, l.receive_date
    FROM wh_inventory_line l JOIN wh_location lo ON lo.id = l.location
    WHERE lo.warehouse = $1 AND l.product = $2 AND l.owner = $3 AND l.status = 3 AND l.qty_instock > 0
    ORDER BY l.expired_date NULLS LAST, l.receive_date, l.id`;

function q(db, sql, params, client){
    return (client || db.pool).query(sql, params).then(r => r.rows);
}

async function loadConfig(db){
    const hubs = await listHubs(db);
    const carrier = (await q(db, "SELECT id FROM tp_carrier WHERE provider = 'xeca' ORDER BY id LIMIT 1"))[0];
    const blackhole = (await q(db, 'SELECT id FROM wh_warehouse WHERE type = $1 ORDER BY id LIMIT 1', [WAREHOUSE_BLACKHOLE]))[0];
    const errors = [];
    if (!hubs.length) errors.push('Chưa khai báo kho trung chuyển (Vận chuyển → XECA → Kho trung chuyển)');
    if (!carrier) errors.push("Chưa có đơn vị vận chuyển XECA (tp_carrier.provider = 'xeca') — chạy scripts/setup-xeca.js");
    if (errors.length) throw new R.RequestError(errors);
    return {hubs, carrier: carrier.id, blackhole: blackhole && blackhole.id};
}

async function requireAccess(model, owner){
    const StorerUser = model.db.getModel('wh.storer.user', model.context);
    if (!(await StorerUser.has_access(owner))) throw new R.RequestError('Bạn không được gán chủ hàng này');
}

function requirePerm(model, perm){
    if (!model._user_can(perm)) throw new R.RequestError(`Thiếu quyền "${perm.text}"`);
}

async function vnpostPoints(db){
    return q(db, `
        SELECT c.id, c.name, c.contact_number, c.address, e.contact_name, e.external_code
        FROM wh_customer c JOIN rt_customer_ext e ON e.customer = c.id
        WHERE e.pos_type = 'vnpost' AND COALESCE(c.active, true)
        ORDER BY c.name LIMIT 500`);
}

/** Dữ liệu cho form: chủ hàng, kho nguồn (chặng 1), Kho trung chuyển, điểm VNPOST (chặng 2). */
async function formOptions(model, leg){
    const db = model.db;
    const cfg = await loadConfig(db);
    const storers = await db.getModel('wh.storer.user', model.context).mine();
    // Kho trung chuyển (hub) của các đối tác — ADR XK-0006
    const hubs = cfg.hubs.map(h => ({id: h.id, warehouse: h.warehouse, code: h.code, name: h.name, partner: h.partner}));
    const out = {storers, hubs};
    if (Number(leg) === 1){
        const mine = await db.getModel('wh.warehouse.user', model.context).mine();
        const hubWarehouses = new Set(cfg.hubs.map(h => h.warehouse));
        out.warehouses = mine.filter(w => !hubWarehouses.has(w.id));
    } else {
        out.customers = (await vnpostPoints(db)).map(c => ({id: c.id, name: c.name, code: c.external_code,
            receiver_name: c.contact_name || c.name, receiver_phone: c.contact_number || ''}));
    }
    return out;
}

/** Đơn vị của sản phẩm + tồn theo lô tại kho (đúng chủ hàng) + gợi ý FEFO nếu có số lượng. */
async function productStock(model, {owner, warehouse, product, quantity}){
    const db = model.db;
    await requireAccess(model, owner);
    const units = await q(db, `
        SELECT u.id, u.display_name, u.factor, u.rate, u.precision FROM product_units pu JOIN res_unit u ON u.id = pu.unit
        WHERE pu.product = $1 ORDER BY u.factor, u.id`, [product]);
    const base = units.find(u => Number(u.factor) === 1) || null;
    const rows = await q(db, STOCK_SQL, [warehouse, product, owner]);
    const available = rows.reduce((s, r) => s + Number(r.qty_instock), 0);
    let fefo = null;
    if (quantity > 0 && quantity <= available) fefo = R.suggestFefo(quantity, rows);
    return {units, base_unit: base, available, lots: rows, fefo};
}

/** Chuẩn hoá từng dòng: kiểm đơn vị, tồn, lô; trả dòng cho buildInventory. */
async function prepareLines(db, input, source){
    const products = new Map();
    const out = [];
    const errors = [];
    for (const [i, l] of input.lines.entries()){
        const label = `Dòng ${i + 1}: `;
        const p = (await q(db, 'SELECT id, code, name, weight, list_price, inv_issuable FROM product WHERE id = $1', [l.product]))[0];
        if (!p){ errors.push(`${label}không có sản phẩm #${l.product}`); continue; }
        products.set(p.id, p);
        const unit = (await q(db, `SELECT u.id, u.factor, u.rate FROM product_units pu JOIN res_unit u ON u.id = pu.unit
            WHERE pu.product = $1 AND pu.unit = $2`, [l.product, l.unit]))[0];
        if (!unit){ errors.push(`${label}${p.code} không có đơn vị #${l.unit}`); continue; }
        const qtyBase = Number(unit.factor) >= 1 ? l.quantity * Number(unit.factor) : l.quantity / Number(unit.rate);
        const stock = await q(db, STOCK_SQL, [source, l.product, input.owner]);
        const available = stock.reduce((s, r) => s + Number(r.qty_instock), 0);
        if (qtyBase > available + 1e-9){ errors.push(`${label}${p.code} cần ${qtyBase}, tồn khả dụng ${available} (đơn vị cơ bản)`); continue; }
        if (input.leg === 1){
            out.push({product: l.product, unit: l.unit, quantity: l.quantity, price: p.list_price || 0});
            continue;
        }
        if (!p.inv_issuable){ errors.push(`${label}${p.code} không cho phép xuất kho`); continue; }
        if (Number(unit.factor) !== 1){ errors.push(`${label}chặng 2 nhập số lượng theo đơn vị cơ bản (theo lô)`); continue; }
        try {
            const lots = l.lots && l.lots.length ? l.lots : R.suggestFefo(qtyBase, stock, label);
            const groups = R.groupLotsByLocation(qtyBase, lots, new Map(stock.map(s => [s.id, s])), label);
            out.push({product: l.product, unit: l.unit, price: p.list_price || 0, groups});
        } catch (e){
            if (!(e instanceof R.RequestError)) throw e;
            errors.push(...e.details);
        }
    }
    if (errors.length) throw new R.RequestError(errors);
    return {lines: out, products};
}

async function addressOf(db, warehouseId){
    const w = (await q(db, 'SELECT id, name, address FROM wh_warehouse WHERE id = $1', [warehouseId]))[0];
    if (!w) throw new R.RequestError(`Không có kho #${warehouseId}`);
    if (!w.address) throw new R.RequestError(`Kho ${w.name} chưa có địa chỉ — cập nhật ở Kho vận → Kho`);
    return w.address;
}

async function saveLinkError(db, tpOrder, inventory, leg, err){
    const msg = ['TẠO YÊU CẦU: ' + (err.code || err.message)].concat(err.details || (err.code ? [err.message] : [])).join(' | ').slice(0, 2000);
    await db.pool.query(
        `INSERT INTO xeca_link (tp_order, inventory, leg, last_error, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (tp_order) DO UPDATE SET inventory = $2, leg = $3, last_error = $4, updated_at = NOW()`,
        [tpOrder, inventory, leg, msg]);
}

/** Bước 3–4: giữ lô (chặng 2) theo kế hoạch trong meta, rồi chuyển vận đơn Sẵn sàng. Gọi lại được (idempotent). */
async function holdAndReady(model, tpOrderId, invId){
    const db = model.db;
    const inv = (await q(db, 'SELECT id, meta FROM wh_inventory WHERE id = $1', [invId]))[0];
    const plan = inv && inv.meta && inv.meta.xeca ? inv.meta.xeca.plan : null;
    const invLines = await q(db, 'SELECT id, unit, quantity, status FROM wh_inventory_line WHERE inventory = $1 ORDER BY id', [invId]);
    const toHold = R.holdLines(invLines, plan, LINE_NEW);
    if (toHold.length) await db.getModel('wh.inventory', model.context).hold(invId, toHold, {});
    const order = (await q(db, 'SELECT status FROM tp_order WHERE id = $1', [tpOrderId]))[0];
    if (order && order.status === ORDER_DRAFT) await db.getModel('tp.order', model.context).ready(tpOrderId);
}

/**
 * Tạo phiếu kho + vận đơn + (giữ lô) + Sẵn sàng. Gửi lại cùng client_ref → trả yêu cầu đã tạo, không tạo đôi.
 * @returns {{tp_order, tp_order_code, inventory, inventory_code, status: 'ready'|'draft', duplicate?, error?}}
 */
async function createRequest(model, rawInput){
    const input = R.checkInput(rawInput);
    const db = model.db;
    requirePerm(model, tpAuth.CREATE_ORDER);
    requirePerm(model, tpAuth.STATUS_READY);
    if (input.leg === 2) requirePerm(model, whAuth.INV_SHIP);

    const existing = (await q(db, `SELECT i.id AS inventory, i.code AS inventory_code, o.id AS tp_order, o.code AS tp_order_code, o.status
        FROM wh_inventory i LEFT JOIN wh_inventory_line l ON l.inventory = i.id LEFT JOIN tp_order_wh m ON m.inventory_line = l.id
        LEFT JOIN tp_order_line tl ON tl.id = m.torder_line LEFT JOIN tp_order o ON o.id = tl.tporder
        WHERE i.reference = $1 ORDER BY o.id NULLS LAST LIMIT 1`, [R.REF_PREFIX + input.client_ref]))[0];
    if (existing){
        return {tp_order: existing.tp_order, tp_order_code: existing.tp_order_code, inventory: existing.inventory,
            inventory_code: existing.inventory_code, duplicate: true, status: existing.status === ORDER_DRAFT ? 'draft' : 'ready'};
    }

    // 1. Kiểm tra trước — chưa ghi gì.
    const cfg = await loadConfig(db);
    await requireAccess(model, input.owner);
    const hub = cfg.hubs.find(h => h.id === input.hub);
    if (!hub) throw new R.RequestError('Kho trung chuyển không tồn tại hoặc đã ngưng');
    const source = input.leg === 1 ? input.source : hub.warehouse;
    if (input.leg === 1 && cfg.hubs.some(h => h.warehouse === source)){
        throw new R.RequestError('Kho nguồn chặng 1 không được là kho trung chuyển');
    }
    const pickup = await addressOf(db, source);
    let drop_point, destination, buyer;
    if (input.leg === 1){
        destination = hub.warehouse;
        drop_point = await addressOf(db, hub.warehouse);
    } else {
        const c = (await vnpostPoints(db)).find(x => x.id === input.customer);
        if (!c) throw new R.RequestError('Điểm nhận không phải điểm VNPOST');
        if (!c.address) throw new R.RequestError(`Điểm VNPOST ${c.name} chưa có địa chỉ`);
        if (!cfg.blackhole) throw new R.RequestError('Chưa có kho blackhole cho phiếu xuất');
        destination = cfg.blackhole;
        drop_point = c.address;
        buyer = {customer: c.id, shipto: c.address, name: input.receiver_name, phone: input.receiver_phone};
    }
    const {lines, products} = await prepareLines(db, input, source);

    // 2. Phiếu + vận đơn trong MỘT transaction.
    const Inv = db.getModel('wh.inventory', model.context);
    const TpOrder = db.getModel('tp.order', model.context);
    const client = await db.pool.connect();
    let invId, invCode, order;
    try {
        await client.query('BEGIN');
        const inv = await Inv.write(R.buildInventory({leg: input.leg, owner: input.owner, source, destination, buyer,
            planned_date: input.planned_date, notes: input.notes, client_ref: input.client_ref, lines}), {_client: client});
        invId = inv.id;
        invCode = inv.code;
        const invLines = await q(db, 'SELECT id, product, quantity, price FROM wh_inventory_line WHERE inventory = $1 ORDER BY id', [invId], client);
        order = await TpOrder.write(R.buildOrder({owner: input.owner, carrier: cfg.carrier, pickup, drop_point,
            receiver_name: input.receiver_name, receiver_phone: input.receiver_phone, planned_date: input.planned_date,
            notes: input.notes, client_ref: input.client_ref}, invLines, products), {_client: client});
        await client.query('COMMIT');
        client.emit('committed');
    } catch (e){
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
    const orderCode = (await q(db, 'SELECT code FROM tp_order WHERE id = $1', [order.id]))[0].code;
    const result = {tp_order: order.id, tp_order_code: orderCode, inventory: invId, inventory_code: invCode};

    // 3–4. Giữ lô + Sẵn sàng (tự commit trong Lilog). Hỏng → giữ nháp, ghi lỗi để "Thử lại".
    try {
        await holdAndReady(model, order.id, invId);
    } catch (e){
        await saveLinkError(db, order.id, invId, input.leg, e);
        return Object.assign(result, {status: 'draft', error: e.message});
    }
    return Object.assign(result, {status: 'ready'});
}

/** "Thử lại" (D-C): tiếp tục giữ lô + Sẵn sàng cho vận đơn XECA còn nháp. */
async function continueRequest(model, tpOrderId){
    const db = model.db;
    const id = parseInt(tpOrderId, 10);
    const order = (await q(db, `SELECT o.id, o.status, o.owner, c.provider FROM tp_order o LEFT JOIN tp_carrier c ON c.id = o.carrier
        WHERE o.id = $1`, [id]))[0];
    if (!order || order.provider !== 'xeca') throw new R.RequestError('Không phải vận đơn XECA');
    if (order.status !== ORDER_DRAFT) throw new R.RequestError('Vận đơn không còn ở trạng thái nháp');
    await requireAccess(model, order.owner);
    requirePerm(model, tpAuth.STATUS_READY);
    const inv = (await q(db, `SELECT DISTINCT l.inventory FROM tp_order_line tl JOIN tp_order_wh m ON m.torder_line = tl.id
        JOIN wh_inventory_line l ON l.id = m.inventory_line WHERE tl.tporder = $1`, [id]));
    if (inv.length !== 1) throw new R.RequestError('Vận đơn XECA phải gắn đúng 1 phiếu kho');
    try {
        await holdAndReady(model, id, inv[0].inventory);
    } catch (e){
        const link = (await q(db, 'SELECT leg FROM xeca_link WHERE tp_order = $1', [id]))[0];
        await saveLinkError(db, id, inv[0].inventory, link && link.leg, e);
        throw e;
    }
    await db.pool.query('UPDATE xeca_link SET last_error = NULL, updated_at = NOW() WHERE tp_order = $1', [id]);
    return {tp_order: id, status: 'ready'};
}

module.exports = {formOptions, productStock, createRequest, continueRequest, STOCK_SQL};
