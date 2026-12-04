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
const core = require('template-core');
const moment = require('moment');
const R = require('./request');
const {listHubs} = require('./hubs');
const dropCheck = require('./drop-check');
const settings = require('./settings');

/**
 * Điểm giao chặng 2 đúng như XECA sẽ nhận (payload.addressPoint) + người nhận — đầu vào của drop-check (YCBS-03 §2.5).
 * @returns {{point_name, address, receiver_name, receiver_phone}}
 */
async function dropFacts(db, addressId, receiverName, receiverPhone){
    const {addressPoint} = require('./payload');
    const addr = addressId ? (await q(db, 'SELECT * FROM res_address WHERE id = $1', [addressId]))[0] : null;
    const p = addressPoint(addr, 'Bưu điện');
    return {point_name: p.name, address: p.address || '', address_line: addr ? String(addr.line1 || '').trim() : undefined,
        receiver_name: String(receiverName || '').trim(), receiver_phone: String(receiverPhone || '').trim()};
}

/**
 * Quyền của module khác (`transport`, `warehouse`) — lấy qua registry của lõi LÚC GỌI, không
 * require('../../transport/auth'): module này là gói, không nằm cạnh các module của Lilog
 * (SPEC-integ-xeca-tach-goi §4.2).
 */
function perms(moduleName){
    const mod = core.modules.get(moduleName);
    if (!mod || !mod.permissions){
        throw new Error(`integ-xeca cần module "${moduleName}" đã nạp (config.modules) để kiểm quyền`);
    }
    return mod.permissions;
}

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

const POINT_SEARCH_LIMIT = 25;

function requirePerm(model, perm){
    if (!model._user_can(perm)) throw new R.RequestError(`Thiếu quyền "${perm.text}"`);
}

/**
 * Nơi nhận chặng 2 = khách hàng đang hoạt động (SPEC §7.7 D-A). KHÔNG lọc rt_customer_ext.pos_type: nhiều bưu
 * điện chưa được khai loại điểm. LEFT JOIN vì khách có thể chưa có hồ sơ điểm bán.
 */
async function pointById(db, id){
    return (await q(db, `
        SELECT c.id, c.name, c.contact_number, c.address, c.code, e.contact_name, e.external_code
        FROM wh_customer c LEFT JOIN rt_customer_ext e ON e.customer = c.id
        WHERE c.id = $1 AND COALESCE(c.active, true)`, [id]))[0];
}

/** Tìm trên server (danh mục hàng chục nghìn khách, không tải hết về form): mã khớp đúng lên đầu. */
async function searchPoints(db, keyword){
    const text = String(keyword || '').trim().slice(0, 100);
    const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = await q(db, `
        SELECT c.id, c.name, COALESCE(NULLIF(e.external_code, ''), c.code) AS code
        FROM wh_customer c LEFT JOIN rt_customer_ext e ON e.customer = c.id
        WHERE COALESCE(c.active, true)
          AND ($1::text = '' OR c.code ILIKE $2 OR e.external_code ILIKE $2 OR c.name ILIKE $2)
        ORDER BY CASE WHEN c.code = $1::text OR e.external_code = $1::text THEN 0 ELSE 1 END, c.name, c.id
        LIMIT ${POINT_SEARCH_LIMIT}`, [text, like]);
    return rows.map(c => ({id: c.id, name: c.name, code: c.code}));
}

/** Dữ liệu cho form: chủ hàng, kho nguồn (chặng 1), Kho trung chuyển, trang đầu khách hàng nhận (chặng 2). */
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
        out.customers = await searchPoints(db, '');
    }
    return out;
}

/** Ô chọn điểm nhận chặng 2: {q?}. */
async function searchCustomers(model, {q: keyword} = {}){
    return searchPoints(model.db, keyword);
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

/**
 * YCBS-03 Gói C: bật integ.xeca.block_missing_pack thì không tạo yêu cầu XECA khi có mặt hàng thiếu quy cách đóng gói
 * (product.items_per_box trống / ≤ 0) — không tính được số kiện. Tắt (mặc định): không chặn (màn hình đánh dấu đỏ, bản kê G việc 5).
 */
async function checkMissingPack(db, productIds){
    if (!productIds.length || !(await settings.readBool(db, settings.KEYS.BLOCK_MISSING_PACK))) return;
    const bad = await q(db, `SELECT code, name FROM product WHERE id = ANY($1::int[]) AND NOT (COALESCE(items_per_box, 0) > 0) ORDER BY code`,
        [[...new Set(productIds)]]);
    if (bad.length){
        throw new R.RequestError(bad.map(p => `${p.code} (${p.name}): thiếu quy cách đóng gói (số đơn vị một thùng) — ` +
            'BTCOM bổ sung trên danh mục sản phẩm trước khi giao XECA'));
    }
}

/**
 * Lỗi kiểm thử lab 03/12/2026 số 5: mặt hàng chưa có khối lượng (product.weight trống / ≤ 0) thì gói không gửi được sang XECA
 * (lib/payload.js "thiếu khối lượng") — trước đây vẫn lập phiếu + vận đơn rồi mới báo lỗi gửi. Nay chặn TRƯỚC khi ghi gì.
 * Luôn bật (không phụ thuộc thiết lập): đơn thiếu khối lượng chưa bao giờ gửi được.
 */
async function checkMissingWeight(db, productIds){
    if (!productIds.length) return;
    const bad = await q(db, 'SELECT code, name FROM product WHERE id = ANY($1::int[]) AND NOT (COALESCE(weight, 0) > 0) ORDER BY code',
        [[...new Set(productIds)]]);
    if (bad.length){
        throw new R.RequestError(bad.map(p => `${p.code} (${p.name}): thiếu khối lượng (kg) trên danh mục sản phẩm — XECA cần khối lượng ` +
            'để nhận đơn; BTCOM bổ sung trước khi tạo yêu cầu'));
    }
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

/**
 * Ghi xeca_link TRƯỚC khi chuyển Sẵn sàng: payload (lib/payload.js) đọc mã nhóm đơn / người nhận tại bến từ đây, b14 đọc
 * kế hoạch giữ lô. Gọi lại an toàn.
 */
async function saveLink(db, tpOrder, inventory, leg, extra = {}){
    await db.pool.query(
        `INSERT INTO xeca_link (tp_order, inventory, leg, group_code, receiver, hold_plan, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
         ON CONFLICT (tp_order) DO UPDATE SET inventory = $2, leg = $3, group_code = COALESCE($4, xeca_link.group_code),
            receiver = COALESCE($5, xeca_link.receiver), hold_plan = COALESCE($6, xeca_link.hold_plan), updated_at = NOW()`,
        [tpOrder, inventory, leg, extra.group_code || null, extra.receiver ? JSON.stringify(extra.receiver) : null,
            extra.hold_plan ? JSON.stringify(extra.hold_plan) : null]);
}

async function saveLinkError(db, tpOrder, inventory, leg, err){
    const msg = ['TẠO YÊU CẦU: ' + (err.code || err.message)].concat(err.details || (err.code ? [err.message] : [])).join(' | ').slice(0, 2000);
    await db.pool.query(
        `INSERT INTO xeca_link (tp_order, inventory, leg, last_error, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (tp_order) DO UPDATE SET inventory = $2, leg = $3, last_error = $4, updated_at = NOW()`,
        [tpOrder, inventory, leg, msg]);
}

/**
 * Bước 3–4: giữ lô (chặng 2) theo kế hoạch, rồi chuyển vận đơn Sẵn sàng. Gọi lại được (idempotent) — "Thử lại" (D-C).
 * Trước khi giữ, kiểm lại kế hoạch với tồn hiện tại; lô đã bị lấy mất thì lập lại FEFO và lưu vào xeca_link.hold_plan.
 */
async function holdAndReady(model, tpOrderId, invId){
    const db = model.db;
    const inv = (await q(db, 'SELECT id, meta, source, owner FROM wh_inventory WHERE id = $1', [invId]))[0];
    const link = (await q(db, 'SELECT hold_plan FROM xeca_link WHERE tp_order = $1', [tpOrderId]))[0];
    // Kế hoạch: xeca_link.hold_plan (phiếu OUT có sẵn b14, hoặc đã lập lại khi "Thử lại") trước; không có thì meta của
    // phiếu do màn XECA tạo.
    let plan = (link && link.hold_plan) || (inv && inv.meta && inv.meta.xeca ? inv.meta.xeca.plan : null);
    const invLines = await q(db, `SELECT l.id, l.unit, l.quantity, l.qty_base, l.status, l.product, p.code AS product_code
        FROM wh_inventory_line l JOIN product p ON p.id = l.product WHERE l.inventory = $1 ORDER BY l.id`, [invId]);
    if (plan && inv){
        const products = [...new Set(invLines.filter(l => l.status === LINE_NEW).map(l => l.product))];
        const refreshed = R.refreshHoldPlan(invLines, plan, await stockMap(db, inv.source, inv.owner, products), LINE_NEW);
        if (refreshed.replanned){
            plan = refreshed.plan;
            await db.pool.query('UPDATE xeca_link SET hold_plan = $2, updated_at = NOW() WHERE tp_order = $1', [tpOrderId, JSON.stringify(plan)]);
        }
    }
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
    requirePerm(model, perms('transport').CREATE_ORDER);
    requirePerm(model, perms('transport').STATUS_READY);
    if (input.leg === 2) requirePerm(model, perms('warehouse').INV_SHIP);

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
    let warnings = [];
    if (input.leg === 1){
        destination = hub.warehouse;
        drop_point = await addressOf(db, hub.warehouse);
    } else {
        const c = await pointById(db, input.customer);
        if (!c) throw new R.RequestError('Điểm nhận không tồn tại hoặc đã ngừng hoạt động');
        if (!c.address) throw new R.RequestError(`Điểm nhận ${c.name} chưa có địa chỉ`);
        if (!cfg.blackhole) throw new R.RequestError('Chưa có kho blackhole cho phiếu xuất');
        destination = cfg.blackhole;
        drop_point = c.address;
        buyer = {customer: c.id, shipto: c.address, name: input.receiver_name, phone: input.receiver_phone};
        // YCBS-03 §2.5: bốn ô bắt buộc + giá trị giữ chỗ + định dạng số điện thoại. Chặn bật -> không tạo; tắt -> cảnh báo.
        const chk = await dropCheck.check(db, await dropFacts(db, c.address, input.receiver_name, input.receiver_phone));
        if (chk.errors.length) throw new R.RequestError(chk.errors);
        warnings = chk.warnings;
    }
    const {lines, products} = await prepareLines(db, input, source);
    await checkMissingWeight(db, [...products.keys()]);
    await checkMissingPack(db, [...products.keys()]);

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
    if (warnings.length) result.warnings = warnings;
    const receiver = input.hub_receiver && Object.values(input.hub_receiver).some(Boolean) ? input.hub_receiver : null;
    await saveLink(db, order.id, invId, input.leg, {group_code: input.group_code, receiver});

    // 3–4. Giữ lô + Sẵn sàng (tự commit trong Lilog). Hỏng → giữ nháp, ghi lỗi để "Thử lại".
    try {
        await holdAndReady(model, order.id, invId);
    } catch (e){
        await saveLinkError(db, order.id, invId, input.leg, e);
        return Object.assign(result, {status: 'draft', error: e.message});
    }
    return Object.assign(result, {status: 'ready'});
}

// ─── b14 từ phiếu OUT có sẵn (YCBS-01 §5.6, SPEC-ycbs01 §6.6) ─────────────────────────────────────────

const OP_SHIP = 2;
const INV_OPEN = [1, 11]; // Mới, Chờ xuất kho
const LINE_HOLDABLE = [1, 11]; // NEW, SHIPPABLE
const LINE_CANCELED = 8;

/** Phiếu đã gắn một vận đơn XECA chưa huỷ (một lệnh giao mở cho mỗi phiếu xuất). */
const OPEN_XECA_SQL = `
    SELECT o.id, o.code FROM wh_inventory_line l JOIN tp_order_wh m ON m.inventory_line = l.id
    JOIN tp_order_line tl ON tl.id = m.torder_line JOIN tp_order o ON o.id = tl.tporder JOIN tp_carrier c ON c.id = o.carrier
    WHERE l.inventory = $1 AND c.provider = 'xeca' AND o.status <> 99 LIMIT 1`;

/** Phiếu OUT có sẵn tại kho trung chuyển, có người mua, chưa gắn lệnh giao XECA. */
async function listOuts(model, {hub, customer, q: text, date}){
    const db = model.db;
    const cfg = await loadConfig(db);
    const h = cfg.hubs.find(x => x.id === hub);
    if (!h) throw new R.RequestError('Chọn kho trung chuyển');
    const storers = (await db.getModel('wh.storer.user', model.context).mine()).map(s => s.id);
    const params = [h.warehouse, OP_SHIP, INV_OPEN, storers];
    const where = [];
    if (customer){ params.push(parseInt(customer, 10)); where.push(`b.customer = $${params.length}`); }
    if (text){ params.push(`%${String(text).trim()}%`); where.push(`(i.code ILIKE $${params.length} OR i.reference ILIKE $${params.length})`); }
    if (date){ params.push(String(date).slice(0, 10)); where.push(`i.planned_date::date = $${params.length}::date`); }
    return q(db, `
        SELECT i.id, i.code, i.reference AS v4_order_code, i.planned_date, i.status, i.owner, b.customer, c.name AS customer_name,
               COALESCE(NULLIF(e.external_code, ''), c.code) AS customer_code,
               (SELECT count(*)::int FROM wh_inventory_line l WHERE l.inventory = i.id AND l.status <> ${LINE_CANCELED}) AS line_count
        FROM wh_inventory i
        JOIN wh_inventory_buyer b ON b.id = i.id
        JOIN wh_customer c ON c.id = b.customer
        LEFT JOIN rt_customer_ext e ON e.customer = c.id
        WHERE i.source = $1 AND i.operation = $2 AND i.status = ANY($3::int[]) AND i.owner = ANY($4::int[])
          ${where.length ? 'AND ' + where.join(' AND ') : ''}
          AND NOT EXISTS (${OPEN_XECA_SQL.replace('$1', 'i.id').replace('LIMIT 1', '')})
        ORDER BY i.planned_date DESC NULLS LAST, i.id DESC LIMIT 200`, params);
}

/** Tồn khả dụng theo sản phẩm tại kho, sắp FEFO (cùng thứ tự STOCK_SQL). */
async function stockMap(db, warehouse, owner, products){
    const map = new Map();
    for (const p of products) map.set(p, await q(db, STOCK_SQL, [warehouse, p, owner]));
    return map;
}

/**
 * Tạo lệnh giao XECA (KV2) từ một phiếu OUT có sẵn: kiểm tra + phân bổ lô FEFO trước (chưa ghi gì), rồi vận đơn (DRAFT) +
 * xeca_link (kế hoạch giữ lô) → giữ lô → Sẵn sàng. Không sửa dòng phiếu. Gửi lại cùng client_ref → trả lệnh đã tạo.
 */
/**
 * Người nhận của lệnh giao từ phiếu OUT: gốc = người mua của phiếu, rồi danh mục khách hàng; nhập đè (input) thay từng ô có nhập.
 * @returns {{original: {name, phone}, used: {name, phone}, overridden: boolean}}
 */
function outReceiver(buyer, point, input = {}){
    const t = v => String(v == null ? '' : v).trim();
    const original = {name: t(buyer.name || point.contact_name || point.name), phone: t(buyer.phone || point.contact_number)};
    const used = {name: t(input.receiver_name) || original.name, phone: t(input.receiver_phone) || original.phone};
    return {original, used, overridden: used.name !== original.name || used.phone !== original.phone};
}

/** Màn hình Tạo yêu cầu XECA: người nhận sẽ dùng + lỗi / cảnh báo khi chọn một phiếu OUT (chưa ghi gì). */
/**
 * YCBS-03 đợt 3, Gói I (mục 7.1–7.3): bảng chi tiết mặt hàng của phiếu xuất kho có sẵn — mã hàng, tên, đơn vị, số lượng, quy cách, số kiện
 * (số Lilog như Gói C; bật integ.xeca.packs_from_packaging thì dòng trống được gói tính, đánh dấu), khối lượng, lô và hạn dùng DỰ KIẾN theo
 * đúng cách giữ lô khi tạo lệnh (request.planOutHolds: FEFO, bỏ lô thiếu hạn dùng, một vị trí). Dòng thiếu quy cách / khối lượng / tồn có
 * hạn dùng: đánh dấu đỏ kèm lý do (chặn hay chỉ cảnh báo theo đúng kiểm tra khi tạo lệnh). Chỉ đọc.
 */
async function outDetail(db, inv){
    const lines = await q(db, `SELECT l.id, l.product, l.quantity, l.qty_base, l.qty_box, l.status, p.code AS product_code, p.name AS product_name,
            p.weight, p.items_per_box, u.code AS unit_code, u.name AS unit_name
        FROM wh_inventory_line l JOIN product p ON p.id = l.product LEFT JOIN res_unit u ON u.id = l.unit
        WHERE l.inventory = $1 AND l.status <> $2 ORDER BY l.id`, [inv.id, LINE_CANCELED]);
    const blockPack = await settings.readBool(db, settings.KEYS.BLOCK_MISSING_PACK);
    const fromPackaging = await settings.readBool(db, settings.KEYS.PACKS_FROM_PACKAGING);
    const {packsFromPackaging} = require('./payload');
    const stock = await stockMap(db, inv.source, inv.owner, [...new Set(lines.map(l => l.product))]);
    const r3 = n => Math.round(Number(n) * 1000) / 1000;
    const out = lines.map(l => {
        const ratio = Number(l.qty_base) > 0 ? Number(l.quantity) / Number(l.qty_base) : 1;
        const problems = [];
        if (!(Number(l.weight) > 0)) problems.push({text: 'thiếu khối lượng (kg) trên danh mục sản phẩm', block: true});
        if (!(Number(l.items_per_box) > 0)) problems.push({text: 'thiếu quy cách đóng gói', block: blockPack});
        let lots = [];
        try {
            const plan = R.planOutHolds([{id: l.id, product: l.product, product_code: l.product_code, qty_base: Number(l.qty_base)}], stock).get(l.id);
            const rows = stock.get(l.product) || [];
            lots = plan.allocated.map(a => {
                const s0 = rows.find(x => x.id === a.id) || {};
                return {lot: s0.batch_id != null ? String(s0.batch_id) : null, expired_date: s0.expired_date ? moment(s0.expired_date).format('YYYY-MM-DD') : null,
                    quantity: r3(Number(a.qty_select) * ratio)};
            });
        } catch (e){
            if (!(e instanceof R.RequestError)) throw e;
            problems.push({text: e.details.map(d => d.replace(`${l.product_code}: `, '')).join('; ') + ' — chưa đủ lô có hạn dùng để giữ', block: true});
        }
        let qtyBox = l.qty_box == null ? null : Number(l.qty_box);
        const est = fromPackaging && qtyBox == null ? packsFromPackaging(l.qty_base, l.items_per_box) : null;
        if (est != null) qtyBox = est;
        return {line: l.id, product_code: l.product_code, product_name: l.product_name, unit: l.unit_name || l.unit_code || '',
            quantity: r3(l.quantity), items_per_box: Number(l.items_per_box) > 0 ? Number(l.items_per_box) : null, qty_box: qtyBox,
            pack_estimated: est != null, weight: r3(Number(l.weight || 0) * Number(l.qty_base)), lots, problems};
    });
    const sum = k => r3(out.reduce((t, l) => t + (Number(l[k]) || 0), 0));
    return {lines: out, total: {quantity: sum('quantity'), qty_box: out.some(l => l.qty_box == null) ? null : Math.round(sum('qty_box') * 100) / 100,
        weight: sum('weight')}, blocked: out.some(l => l.problems.some(p => p.block))};
}

async function previewOut(model, args = {}){
    const db = model.db;
    const inv = (await q(db, 'SELECT id, code, owner, operation FROM wh_inventory WHERE id = $1', [parseInt(args.inventory, 10)]))[0];
    if (!inv || inv.operation !== OP_SHIP) throw new R.RequestError('Không phải phiếu xuất kho');
    await requireAccess(model, inv.owner);
    const buyer = (await q(db, 'SELECT * FROM wh_inventory_buyer WHERE id = $1', [inv.id]))[0];
    const point = buyer && await pointById(db, buyer.customer);
    if (!point) throw new R.RequestError(`Người mua của phiếu ${inv.code} không tồn tại hoặc đã ngừng hoạt động`);
    const receiver = outReceiver(buyer, point, args);
    const facts = await dropFacts(db, buyer.shipto || point.address, receiver.used.name, receiver.used.phone);
    const cfg = await dropCheck.loadConfig(db);
    const list = dropCheck.problemList(facts, cfg.invalid);
    // fields: ô bị lỗi (giao diện tô nổi, đưa con trỏ vào ô nhập đè sai đầu tiên); messages: câu kèm cách xử lý.
    const out = {inventory: inv.id, original: receiver.original, used: receiver.used, point_name: facts.point_name, address: facts.address,
        problems: list.map(x => x.text), fields: list.map(x => x.field), messages: list.map(dropCheck.outMessage), block: cfg.block};
    // YCBS-03 đợt 3, Gói I: bảng chi tiết mặt hàng — chỉ khi bật integ.xeca.out_detail_table (tắt: dữ liệu trả về như cũ).
    if (await settings.readBool(db, settings.KEYS.OUT_DETAIL_TABLE)){
        const full = (await q(db, 'SELECT id, source, owner FROM wh_inventory WHERE id = $1', [inv.id]))[0];
        out.detail = await outDetail(db, full);
    }
    return out;
}

async function createFromOut(model, rawInput){
    const input = R.checkOutInput(rawInput);
    const db = model.db;
    requirePerm(model, perms('transport').CREATE_ORDER);
    requirePerm(model, perms('transport').STATUS_READY);
    requirePerm(model, perms('warehouse').INV_SHIP);

    const existing = (await q(db, 'SELECT id, code, status FROM tp_order WHERE reference = $1 ORDER BY id LIMIT 1', [R.REF_PREFIX + input.client_ref]))[0];
    if (existing){
        return {tp_order: existing.id, tp_order_code: existing.code, inventory: input.inventory, duplicate: true,
            status: existing.status === ORDER_DRAFT ? 'draft' : 'ready'};
    }
    const cfg = await loadConfig(db);
    const inv = (await q(db, 'SELECT * FROM wh_inventory WHERE id = $1', [input.inventory]))[0];
    if (!inv || inv.operation !== OP_SHIP) throw new R.RequestError('Không phải phiếu xuất kho');
    const hub = cfg.hubs.find(h => h.warehouse === inv.source);
    if (!hub) throw new R.RequestError(`Phiếu ${inv.code} không xuất từ kho trung chuyển`);
    if (!INV_OPEN.includes(inv.status)) throw new R.RequestError(`Phiếu ${inv.code} không còn ở trạng thái chờ xuất`);
    await requireAccess(model, inv.owner);
    const open = (await q(db, OPEN_XECA_SQL, [inv.id]))[0];
    if (open) throw new R.RequestError(`Phiếu ${inv.code} đã gắn lệnh giao XECA ${open.code} đang mở`);
    const buyer = (await q(db, 'SELECT * FROM wh_inventory_buyer WHERE id = $1', [inv.id]))[0];
    const point = buyer && await pointById(db, buyer.customer);
    if (!point) throw new R.RequestError(`Người mua của phiếu ${inv.code} không tồn tại hoặc đã ngừng hoạt động`);
    if (!point.address && !buyer.shipto) throw new R.RequestError(`Điểm nhận ${point.name} chưa có địa chỉ`);
    // YCBS-03 §2.5: người nhận lấy từ người mua / danh mục khách hàng; Vận hành BTCOM nhập đè được ngay trên màn hình —
    // giá trị nhập đè chỉ ghi vào VẬN ĐƠN, không sửa danh mục khách hàng (quyết định 01/12/2026).
    const receiver = outReceiver(buyer, point, input);
    const chk = await dropCheck.check(db, await dropFacts(db, buyer.shipto || point.address, receiver.used.name, receiver.used.phone), {out: true});
    if (chk.errors.length) throw new R.RequestError(chk.errors);

    const invLines = await q(db, `SELECT l.id, l.product, l.unit, l.quantity, l.qty_base, l.price, l.status, p.code AS product_code,
            p.name, p.code, p.weight FROM wh_inventory_line l JOIN product p ON p.id = l.product WHERE l.inventory = $1 ORDER BY l.id`, [inv.id]);
    const active = invLines.filter(l => l.status !== LINE_CANCELED);
    if (!active.length) throw new R.RequestError(`Phiếu ${inv.code} không có dòng`);
    await checkMissingWeight(db, active.map(l => l.product));
    await checkMissingPack(db, active.map(l => l.product));
    const bad = active.filter(l => !LINE_HOLDABLE.includes(l.status));
    if (bad.length) throw new R.RequestError(bad.map(l => `${l.product_code}: dòng đã giữ lô / đã xuất — bỏ giữ trên phiếu trước`));
    const stock = await stockMap(db, inv.source, inv.owner, [...new Set(active.map(l => l.product))]);
    const plans = R.planOutHolds(active.map(l => ({id: l.id, product: l.product, product_code: l.product_code, qty_base: Number(l.qty_base)})), stock);
    const holdPlan = invLines.map(l => plans.get(l.id) || null);

    const pickup = await addressOf(db, inv.source);
    const products = new Map(active.map(l => [l.product, {name: l.name, code: l.code, weight: l.weight}]));
    const TpOrder = db.getModel('tp.order', model.context);
    const client = await db.pool.connect();
    let order;
    try {
        await client.query('BEGIN');
        order = await TpOrder.write(R.buildOrder({owner: inv.owner, carrier: cfg.carrier, pickup, drop_point: buyer.shipto || point.address,
            receiver_name: receiver.used.name, receiver_phone: receiver.used.phone,
            planned_date: input.planned_date, notes: input.notes, client_ref: input.client_ref}, active, products), {_client: client});
        await client.query('COMMIT');
        client.emit('committed');
    } catch (e){
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
    const orderCode = (await q(db, 'SELECT code FROM tp_order WHERE id = $1', [order.id]))[0].code;
    const result = {tp_order: order.id, tp_order_code: orderCode, inventory: inv.id, inventory_code: inv.code};
    if (chk.warnings.length) result.warnings = chk.warnings;
    if (receiver.overridden){
        // Lịch sử vận đơn: người nhập đè, giá trị trước và sau (quyết định 9).
        await db.getModel('tp.order.history', model.context).write({tporder: order.id, category: 'xeca',
            action: 'XECA: nhập đè người nhận khi tạo lệnh giao', who: (model.user || (model.context && model.context.user) || {}).username,
            info: {inventory: inv.code, before: receiver.original, after: receiver.used}});
    }
    await saveLink(db, order.id, inv.id, 2, {hold_plan: holdPlan});
    try {
        await holdAndReady(model, order.id, inv.id);
    } catch (e){
        await saveLinkError(db, order.id, inv.id, 2, e);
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
    requirePerm(model, perms('transport').STATUS_READY);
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

module.exports = {formOptions, searchCustomers, productStock, createRequest, continueRequest, listOuts, createFromOut, previewOut, outDetail, outReceiver, pointById,
    dropFacts, STOCK_SQL};
