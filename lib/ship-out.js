/**
 * Việc của thủ kho kho tổng trên vận đơn XECA chặng 1 (YCBS-01 §5.3, D08; SPEC-ycbs01 T8):
 *   1. "Xuất kho XECA"        — xuất phiếu chuyển kho TRƯỚC khi tài xế XECA nhận hàng: FEFO trên cả kho nguồn, tách dòng theo vị trí
 *                                (thuật toán giữ nguyên — lib/pick-plan.js, SPEC-lilog-btcom-tich-hop §4.1), rồi báo XECA "đã xuất".
 *   2. "Nhập lại phần chênh"  — tài xế báo chênh lệch: nhập lại kho tổng số chênh của từng lô (giữ lô, hạn dùng gốc), ghi nhận ngay;
 *                                báo XECA lần n+1 với số đã xuất thực = đã xuất − đã nhập lại.
 *   3. "Gửi lại lô / HSD"     — BTCOM sửa lô / hạn dùng trên Lilog sau b7: gửi phần thay đổi so với lần báo trước.
 * Chạy dưới tài khoản NGƯỜI DÙNG (thủ kho) — quyền kho của Lilog áp dụng. ship()/receive() tự commit riêng.
 */
const moment = require('moment');
const {LINE_STATUS, packsFromPackaging} = require('./payload');
const {planPick, round2} = require('./pick-plan');

const OP_RECEIVE = 1;
const TYPE_RETURN = 12;
const round3 = n => Math.round(Number(n) * 1000) / 1000;

class ShipOutError extends Error {
    constructor(code, details){
        super(code);
        this.code = code;
        this.details = Array.isArray(details) ? details : [details];
    }
}

const linkStatus = require('./link-status');
const settings = require('./settings');

function q(db, sql, params){
    return db.pool.query(sql, params).then(r => r.rows);
}

/**
 * Vận đơn XECA chặng 1 + phiếu chuyển kho. Dùng chung cho xuất kho, nhập lại phần chênh, gửi lại lô, in tờ khai — đều cần đối tác
 * đã xác nhận (YCBS-03 Gói H §3.4): chặn TRƯỚC mọi tác động lên phiếu kho (tồn kho không đổi).
 */
async function loadLink(db, tpOrderId){
    const link = (await q(db, 'SELECT * FROM xeca_link WHERE tp_order = $1', [tpOrderId]))[0];
    if (!link || !link.xeca_request_id) throw new ShipOutError('NOT_SENT', 'Vận đơn chưa gửi sang XECA');
    if (link.leg !== 1) throw new ShipOutError('LEG', 'Chỉ áp dụng cho đơn giao kho (chặng 1)');
    const notConfirmed = linkStatus.notConfirmedError(link);
    if (notConfirmed) throw new ShipOutError('NOT_CONFIRMED', notConfirmed);
    const inv = (await q(db, 'SELECT * FROM wh_inventory WHERE id = $1', [link.inventory]))[0];
    if (!inv) throw new ShipOutError('NO_INVENTORY', `Không có phiếu kho ${link.inventory}`);
    return {link, inv};
}

/** Dòng gốc của phiếu (không phải dòng tách) và các dòng con của mỗi dòng gốc. */
async function originLines(db, invId){
    const rows = await q(db, 'SELECT * FROM wh_inventory_line WHERE inventory = $1 ORDER BY id', [invId]);
    // Dòng gốc của Lilog có thể tự trỏ org_line_id = chính nó (gặp trên LAB 02/11/2026, TRF.2611.0020) — vẫn là dòng gốc.
    const origins = rows.filter(r => !r.org_line_id || r.org_line_id === r.id || !rows.some(x => x.id === r.org_line_id));
    const childrenOf = id => {
        const out = [];
        const walk = pid => rows.filter(r => r.org_line_id === pid && r.id !== pid).forEach(r => { out.push(r); walk(r.id); });
        walk(id);
        return out;
    };
    return origins.map(o => ({origin: o, lines: [o].concat(childrenOf(o.id))}));
}

/**
 * YCBS-03 đợt 3, việc 11 (C2, C3): ảnh chụp dòng gốc — {"<dòng gốc>": {quantity, qty_base, qty_box, lines: [dòng gốc + dòng tách]}}.
 * Số lượng, số kiện lấy lần đầu (TRƯỚC khi Lilog tách dòng và làm tròn lại); lần sau chỉ bổ sung dòng tách mới.
 */
function originSnapshot(groups, existing){
    const out = Object.assign({}, existing || {});
    for (const g of groups){
        const o = g.origin;
        if (o.status === LINE_STATUS.CANCELED) continue;
        const k = String(o.id);
        const ids = g.lines.map(l => l.id);
        out[k] = out[k]
            ? Object.assign({}, out[k], {lines: [...new Set((out[k].lines || []).concat(ids))]})
            : {quantity: Number(o.quantity), qty_base: Number(o.qty_base), qty_box: o.qty_box == null ? null : Number(o.qty_box), lines: ids};
    }
    return out;
}

/** Lưu ảnh chụp dòng gốc. Chưa chạy migration (thiếu cột): bỏ qua — không bao giờ chặn việc xuất kho (khung đỏ cài đặt đã báo thiếu cột). */
async function saveOrigins(db, tpOrderId, origins){
    try {
        await db.pool.query('UPDATE xeca_link SET ship_origins = $2, updated_at = NOW() WHERE tp_order = $1', [tpOrderId, JSON.stringify(origins)]);
        return true;
    } catch (e){
        return false;
    }
}

/**
 * Nhóm dòng theo dòng gốc theo danh sách gói đã lưu (C3: sau khi nhập kho, Lilog ghi org_line_id của dòng tách về chính nó nên dòng tách rơi ra
 * thành "dòng gốc" riêng). Không có danh sách: như originLines.
 */
async function originGroups(db, invId, origins){
    const groups = await module.exports.originLines(db, invId);
    if (!origins || !Object.keys(origins).length) return groups;
    const owner = new Map();
    for (const [oid, s] of Object.entries(origins)) for (const id of s.lines || []) owner.set(String(id), oid);
    const rows = new Map(groups.flatMap(g => g.lines).map(l => [String(l.id), l]));
    const byOrigin = new Map();
    for (const g of groups){
        const real = owner.get(String(g.origin.id)) || String(g.origin.id);
        if (!byOrigin.has(real)) byOrigin.set(real, {origin: rows.get(real) || g.origin, lines: []});
        const cur = byOrigin.get(real);
        for (const l of g.lines) if (!cur.lines.some(x => x.id === l.id)) cur.lines.push(l);
    }
    // Dòng gốc trước, rồi các dòng tách theo id (như originLines).
    return [...byOrigin.values()].map(g => ({origin: g.origin,
        lines: [g.origin].concat(g.lines.filter(l => l.id !== g.origin.id).sort((x, y) => x.id - y.id))}));
}

/** Tuỳ chọn số kiện của báo xuất kho theo thiết lập: {origins} khi bật integ.xeca.packs_by_origin và đơn có ảnh chụp dòng gốc. */
async function reportOptions(db, link, invId){
    const opts = {};
    if (link && link.ship_origins && await settings.readBool(db, settings.KEYS.PACKS_BY_ORIGIN)) opts.origins = link.ship_origins;
    // YCBS-03 đợt 3, việc 12: quy cách đóng gói (số đơn vị một thùng) theo mặt hàng của phiếu — khi bật integ.xeca.packs_from_packaging.
    if (invId && await settings.readBool(db, settings.KEYS.PACKS_FROM_PACKAGING)){
        const rows = await q(db, `SELECT p.id, p.items_per_box FROM product p WHERE p.id IN (SELECT product FROM wh_inventory_line WHERE inventory = $1)
            AND COALESCE(p.items_per_box, 0) > 0`, [invId]);
        opts.packaging = Object.fromEntries(rows.map(r => [String(r.id), Number(r.items_per_box)]));
    }
    return opts;
}

/** Nhóm dòng + tuỳ chọn số kiện cho một lần báo (dùng chung xuất kho, nhập lại, gửi lại lô, duyệt nhập lại). */
async function reportInputs(db, invId, link){
    const opts = await reportOptions(db, link, invId);
    // Gọi qua module.exports: kiểm thử thay originLines bằng Lilog giả.
    return {groups: opts.origins ? await originGroups(db, invId, opts.origins) : await module.exports.originLines(db, invId), opts};
}

/**
 * Chia số kiện của dòng gốc (ảnh chụp lúc xuất kho) cho các lô theo số lượng, làm tròn 2 chữ số. Xuất đủ số dòng gốc thì lô cuối nhận phần còn
 * lại — tổng các lô đúng bằng số Lilog của dòng gốc (C2: 2,08 -> 1,66 + 0,42, không phải 1,67 + 0,42 = 2,09).
 */
function splitPacks(snap, lots){
    if (!snap || snap.qty_box == null || !(Number(snap.quantity) > 0)) return lots.map(() => null);
    const round2 = n => Math.round(n * 100) / 100;
    const out = lots.map(l => round2(Number(snap.qty_box) * Number(l.qty) / Number(snap.quantity)));
    const shipped = lots.reduce((s, l) => s + Number(l.qty), 0);
    if (out.length && Math.abs(shipped - Number(snap.quantity)) <= 0.001){
        out[out.length - 1] = round2(Number(snap.qty_box) - out.slice(0, -1).reduce((s, v) => s + v, 0));
    }
    return out;
}

/** Tồn khả dụng trong kho nguồn theo sản phẩm, sắp FEFO như allocator của Lilog (hạn dùng, ngày nhập, id). */
async function stockByProduct(db, warehouse, owner, products){
    const rows = await q(db, `
        SELECT l.id, l.product, l.location, lo.name AS location_name, l.qty_instock::float8 AS qty_instock
        FROM wh_inventory_line l JOIN wh_location lo ON lo.id = l.location
        WHERE lo.warehouse = $1 AND l.owner = $2 AND l.product = ANY($3::int[]) AND l.status = $4
          AND l.qty_instock > 0.00001 AND l.receive_date <= NOW()
        ORDER BY l.product, l.expired_date NULLS LAST, l.receive_date, l.id`,
        [warehouse, owner, products, LINE_STATUS.RECEIVED]);
    const map = new Map();
    for (const r of rows){
        if (!map.has(r.product)) map.set(r.product, []);
        map.get(r.product).push(r);
    }
    return map;
}

/**
 * Báo xuất kho gửi XECA: mỗi dòng đã xuất của phiếu (gốc + tách) -> {source_line_id: dòng gốc, lot, expired_date, qty theo đơn vị
 * dòng gốc}, trừ phần đã nhập lại (returned: Map "dòng gốc:lô" -> số theo đơn vị dòng gốc). XECA gộp theo lô (T2).
 */
function reportLines(groups, returned = new Map(), opts = {}){
    const out = [];
    for (const g of groups){
        const o = g.origin;
        const ratio = Number(o.qty_base) > 0 ? Number(o.quantity) / Number(o.qty_base) : 1; // đơn vị dòng / đơn vị cơ bản
        const byLot = new Map();
        for (const l of g.lines){
            if (![LINE_STATUS.SHIPPED, LINE_STATUS.RECEIVED].includes(l.status)) continue;
            const lot = l.batch_id != null ? String(l.batch_id) : null;
            const exp = l.expired_date ? moment(l.expired_date).format('YYYY-MM-DD') : null;
            const key = `${lot}|${exp}`;
            const cur = byLot.get(key) || {source_line_id: String(o.id), lot, expired_date: exp, qty: 0};
            cur.qty = round3(cur.qty + Number(l.qty_base) * ratio);
            // YCBS-03 Gói C: số kiện Lilog của lô = cộng qty_box các dòng đã xuất cùng lô (không tự tính); một dòng trống -> cả lô trống.
            // Chỉ khi dòng đọc từ Lilog có cột qty_box (SELECT * luôn có).
            if ('qty_box' in l){
                const prev = 'qty_box' in cur ? cur.qty_box : 0;
                cur.qty_box = prev == null || l.qty_box == null ? null : Math.round((prev + Number(l.qty_box)) * 10000) / 10000;
            }
            byLot.set(key, cur);
        }
        // YCBS-03 đợt 3, việc 11 (bật integ.xeca.packs_by_origin): số kiện từng lô chia từ số dòng gốc gói lưu lúc xuất kho.
        const snap = opts.origins && opts.origins[String(o.id)];
        if (snap){
            const lots = [...byLot.values()];
            splitPacks(snap, lots).forEach((v, i) => { lots[i].qty_box = v; });
        }
        for (const r of byLot.values()){
            const back = returned.get(`${o.id}:${r.lot}`) || 0;
            // Lô đã nhập lại một phần (Gói J): Lilog không có số kiện cho phần còn lại trên phiếu chuyển kho -> để trống (không tự tính).
            Object.assign(r, {qty: round3(Math.max(0, r.qty - back))}, back > 0 && 'qty_box' in r ? {qty_box: null} : {});
            // YCBS-03 đợt 3, việc 12 (bật integ.xeca.packs_from_packaging): còn trống mà mặt hàng có quy cách -> gói tính theo số còn lại.
            const ipb = opts.packaging && opts.packaging[String(o.product)];
            if ('qty_box' in r && r.qty_box == null && ipb){
                const est = packsFromPackaging(r.qty / ratio, ipb);
                if (est != null) Object.assign(r, {qty_box: est, qty_box_source: 'package'});
            }
            out.push(r);
        }
    }
    return out;
}

/**
 * 1 — Xuất kho XECA (thủ kho bấm). Lập kế hoạch FEFO cho MỌI dòng trước; thiếu tồn thì không xuất gì (ship() commit từng dòng).
 * Gọi lại an toàn: số cần = số dòng − phần đã xuất. Xong thì xếp báo xuất kho sang XECA (≤ 60 giây — YCBS-01 §5.3).
 * @returns {{report_no, lines}}
 */
async function shipOut(db, ctx, tpOrderId, enqueue){
    const {link, inv} = await loadLink(db, tpOrderId);
    // Lần báo không có dòng (XECA đã từ chối) coi như chưa báo: bấm lại thì lập lại báo từ dòng đã xuất, không xuất thêm.
    if (Number(link.shipped_report_no) > 0 && (link.shipped_lines || []).length){
        throw new ShipOutError('ALREADY_SHIPPED', 'Phiếu đã xuất kho XECA — điều chỉnh bằng "Nhập lại phần chênh"');
    }
    // Lỗi kiểm thử lab 03/12/2026 số 4: tài xế XECA đã nhận hàng (từ "Đang chuyển ra bến") thì không xuất kho nữa — chặn TRƯỚC mọi tác
    // động lên tồn kho (đơn đã qua bước nhận hàng mà chưa có báo xuất kho có dòng: lần báo trước bị XECA từ chối, hoặc đơn cũ).
    const past = linkStatus.shipOutBlock(link);
    if (past) throw new ShipOutError('PAST_PICKUP', past);
    // YCBS-03 Gói H (bước 4.3, phương án A): XECA chỉ nhận báo xuất kho khi tài xế XECA đã nhận việc (b6). Bật thiết lập thì chặn ở
    // đây — TRƯỚC mọi tác động lên tồn kho; tắt thì như cũ (giao diện nhắc "Bấm khi tài xế XECA đã nhận việc").
    if (!link.driver_accepted_at && await settings.readBool(db, settings.KEYS.REQUIRE_DRIVER)){
        throw new ShipOutError('DRIVER_NOT_ACCEPTED', `Chờ tài xế XECA nhận việc — XECA chưa báo tài xế đã nhận việc cho yêu cầu ${link.xeca_code || ''}`.trim() +
            ', chưa xuất kho được. Nút "Xuất kho XECA" hiện lại khi tài xế nhận việc');
    }
    const Inv = db.getModel('wh.inventory', ctx);
    const groups = await originLines(db, inv.id);
    // YCBS-03 đợt 3, việc 11: ảnh chụp dòng gốc TRƯỚC khi Lilog tách dòng (lưu cả khi tắt thiết lập — dữ liệu nội bộ của gói).
    let origins = originSnapshot(groups, link.ship_origins);
    await saveOrigins(db, tpOrderId, origins);
    const work = [];
    for (const g of groups){
        const o = g.origin;
        if (o.status === LINE_STATUS.CANCELED) continue;
        const planned = round2(g.lines.reduce((s, d) => s + Number(d.qty_base), 0));
        const shipped = round2(g.lines.filter(d => [LINE_STATUS.SHIPPED, LINE_STATUS.RECEIVED].includes(d.status))
            .reduce((s, d) => s + Number(d.qty_base), 0));
        const need = round2(planned - shipped);
        if (need <= 0) continue;
        if (![LINE_STATUS.NEW, LINE_STATUS.SHIPPABLE].includes(o.status)){
            throw new ShipOutError('LINE_STATE', `Dòng ${o.id} đang ở trạng thái ${o.status}, không xuất được`);
        }
        work.push({key: o.id, line: o, product: o.product, need, loc_from: o.loc_from || null});
    }
    if (work.length){
        const stock = await stockByProduct(db, inv.source, inv.owner, [...new Set(work.map(w => w.product))]);
        const {plans, errors} = planPick(work, stock);
        if (errors.length){
            const codes = new Map((await q(db, 'SELECT id, code FROM product WHERE id = ANY($1::int[])', [errors.map(e => e.product)]))
                .map(r => [r.id, r.code]));
            throw new ShipOutError('STOCK_SHORT', errors.map(e => `${codes.get(e.product) || e.product}: cần ${e.need}, tồn khả dụng ${e.available} (đơn vị cơ bản)`));
        }
        try {
            for (const w of work){
                const unit = (await db.getModel('product', ctx).get_base_unit(w.product)).id;
                for (const part of plans.get(w.key)){
                    await Inv.ship(inv.id, [{id: w.line.id, unit, _approved: part.qty, loc_from: part.location}]);
                }
            }
        } catch (e){
            // Lilog kiểm quyền xuất kho tại kho nguồn TRƯỚC khi đổi phiếu ("Bạn không có quyền Xác nhận ship"): nói rõ kho nào và cách gán
            // (YCBS-03 Gói H, kiểm thử quyền 01/12/2026). Lỗi khác giữ nguyên.
            if (!/không có quyền/i.test(String(e && e.message))) throw e;
            const wh = (await q(db, 'SELECT code, name FROM wh_warehouse WHERE id = $1', [inv.source]))[0] || {};
            throw new ShipOutError('WAREHOUSE_PERMISSION', `${e.message} tại kho ${wh.code || inv.source}${wh.name ? ` (${wh.name})` : ''} — ` +
                'nhờ quản trị gán tài khoản vào kho này với vai trò có quyền xuất kho');
        }
    }
    const after = await originLines(db, inv.id);
    origins = originSnapshot(after, origins);
    const saved = await saveOrigins(db, tpOrderId, origins);
    const opts = await reportOptions(db, saved ? Object.assign({}, link, {ship_origins: origins}) : link, inv.id);
    const lines = reportLines(opts.origins ? await originGroups(db, inv.id, origins) : after, new Map(), opts);
    if (!lines.length) throw new ShipOutError('NO_LINES', `Phiếu ${inv.code} không có dòng đã xuất để báo XECA`);
    await saveReport(db, tpOrderId, 1, lines);
    await enqueue({kind: 'stock_shipped', tp_order: tpOrderId, report_no: 1});
    return {report_no: 1, lines};
}

async function saveReport(db, tpOrderId, reportNo, lines){
    await db.pool.query(
        'UPDATE xeca_link SET shipped_report_no = $2, shipped_lines = $3, last_shipped_at = NOW(), updated_at = NOW() WHERE tp_order = $1',
        [tpOrderId, reportNo, JSON.stringify(lines)]);
}

/**
 * 2 — Nhập lại phần chênh (YCBS-01 §5.3, người dùng chốt 26/10/2026): items = [{source_line_id (dòng gốc), lot, qty (đơn vị dòng)}].
 * Tạo phiếu nhập trả vào kho tổng (đúng vị trí xuất, giữ lô / hạn dùng gốc) và nhập kho ngay; phiếu chuyển kho giữ nguyên.
 */
async function returnDiff(db, ctx, tpOrderId, items, enqueue){
    const {link, inv} = await loadLink(db, tpOrderId);
    if (!(Number(link.shipped_report_no) > 0)) throw new ShipOutError('NOT_SHIPPED', 'Chưa xuất kho XECA');
    if (!Array.isArray(items) || !items.length) throw new ShipOutError('VALIDATION', 'Chọn dòng và số nhập lại');
    const prev = new Map((link.shipped_lines || []).map(l => [`${l.source_line_id}:${l.lot}`, l]));
    const groups = await originLines(db, inv.id);
    const lines = [];
    const errors = [];
    for (const it of items){
        const qty = round3(it.qty);
        const key = `${it.source_line_id}:${it.lot == null ? null : String(it.lot)}`;
        const was = prev.get(key);
        if (!was){ errors.push(`Dòng ${it.source_line_id} lô ${it.lot}: không có trong lần báo xuất kho trước`); continue; }
        if (!(qty > 0) || qty > Number(was.qty)){ errors.push(`Dòng ${it.source_line_id} lô ${it.lot}: số nhập lại phải trong (0, ${was.qty}]`); continue; }
        const g = groups.find(x => String(x.origin.id) === String(it.source_line_id));
        const shippedLine = g.lines.find(l => l.status === LINE_STATUS.SHIPPED && String(l.batch_id) === String(it.lot));
        if (!shippedLine){ errors.push(`Dòng ${it.source_line_id} lô ${it.lot}: không còn dòng đã xuất`); continue; }
        lines.push({product: g.origin.product, unit: g.origin.unit, quantity: qty, location: shippedLine.loc_from,
            price: shippedLine.price || 0, batch_id: shippedLine.batch_id, expired_date: shippedLine.expired_date,
            mfg_date: shippedLine.mfg_date, _key: key, _qty: qty});
    }
    if (errors.length) throw new ShipOutError('VALIDATION', errors);
    const reportNo = Number(link.shipped_report_no) + 1;
    const blackhole = (await q(db, "SELECT id FROM wh_warehouse WHERE type = 'blackhole' ORDER BY id LIMIT 1"))[0];
    const Inv = db.getModel('wh.inventory', ctx);
    const rec = await Inv.write({
        operation: OP_RECEIVE, type: TYPE_RETURN, source: blackhole ? blackhole.id : undefined, destination: inv.source,
        owner: inv.owner, reference: `XECA-NL-${tpOrderId}-${reportNo}`, planned_date: new Date(),
        notes: `Nhập lại phần chênh khi tài xế XECA nhận hàng — vận đơn ${tpOrderId}, phiếu ${inv.code}`,
        lines: lines.map(({_key, _qty, ...l}) => l),
    });
    const recLines = await q(db, 'SELECT id, unit, quantity FROM wh_inventory_line WHERE inventory = $1 ORDER BY id', [rec.id]);
    await Inv.receive(rec.id, recLines.map((l, i) => ({id: l.id, unit: l.unit, _approved: Number(l.quantity), quantity: l.quantity,
        location: lines[i].location, batch_id: lines[i].batch_id, expired_date: lines[i].expired_date || undefined})));
    // Số đã nhập lại tích luỹ theo (dòng gốc, lô).
    const returned = new Map(Object.entries((link.returned || {})));
    for (const l of lines) returned.set(l._key, round3((returned.get(l._key) || 0) + l._qty));
    const ri = await reportInputs(db, inv.id, link);
    const report = reportLines(ri.groups, returned, ri.opts);
    await db.pool.query('UPDATE xeca_link SET returned = $2, updated_at = NOW() WHERE tp_order = $1',
        [tpOrderId, JSON.stringify(Object.fromEntries(returned))]);
    await saveReport(db, tpOrderId, reportNo, report);
    await enqueue({kind: 'stock_shipped', tp_order: tpOrderId, report_no: reportNo});
    return {report_no: reportNo, receipt: rec.id, lines: report};
}

/** 3 — Lô / hạn dùng hiện tại trên Lilog khác lần báo trước -> danh sách sửa gửi XECA (L4). old_lot '' = dòng chưa có lô. */
function lotChanges(before, now){
    const out = [];
    const key = l => `${l.source_line_id}|${l.lot}`;
    const nowKeys = new Set(now.map(key));
    const beforeKeys = new Set(before.map(key));
    for (const b of before){
        const same = now.find(n => key(n) === key(b));
        if (same){
            if (same.expired_date !== b.expired_date){
                out.push({source_line_id: b.source_line_id, old_lot: b.lot || '', lot: b.lot, expired_date: same.expired_date});
            }
            continue;
        }
        // Lô đổi (BTCOM sửa batch_id trên Lilog): ghép với lô mới của cùng dòng gốc chưa có trong lần báo trước.
        const repl = now.find(n => n.source_line_id === b.source_line_id && !beforeKeys.has(key(n)) && nowKeys.has(key(n)));
        if (repl){
            out.push({source_line_id: b.source_line_id, old_lot: b.lot || '', lot: repl.lot, expired_date: repl.expired_date});
            beforeKeys.add(key(repl));
        }
    }
    return out;
}

/** Nút "Gửi lại lô / HSD": so với lần báo trước, xếp gửi XECA phần thay đổi; lần báo được cập nhật theo Lilog hiện tại. */
async function sendLotUpdate(db, tpOrderId, enqueue){
    const {link, inv} = await loadLink(db, tpOrderId);
    if (!(Number(link.shipped_report_no) > 0)) throw new ShipOutError('NOT_SHIPPED', 'Chưa xuất kho XECA');
    const ri = await reportInputs(db, inv.id, link);
    const now = reportLines(ri.groups, new Map(Object.entries(link.returned || {})), ri.opts);
    const changes = lotChanges(link.shipped_lines || [], now);
    if (!changes.length) return {changes};
    await db.pool.query('UPDATE xeca_link SET shipped_lines = $2, updated_at = NOW() WHERE tp_order = $1', [tpOrderId, JSON.stringify(now)]);
    await enqueue({kind: 'lot_updated', tp_order: tpOrderId, lines: changes});
    return {changes};
}

module.exports = {shipOut, returnDiff, sendLotUpdate, lotChanges, reportLines, originLines, originGroups, originSnapshot, splitPacks,
    reportInputs, loadLink, saveReport, ShipOutError};
