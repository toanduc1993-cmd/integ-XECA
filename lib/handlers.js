/**
 * Xử lý sự kiện trạng thái từ XECA Kho vận (SPEC-lilog-btcom-tich-hop §4, PLAN P2).
 *
 * Nguyên tắc:
 *  - Lilog BTCOM là chủ tồn kho/lô (ADR XK-0002): mọi thay đổi tồn đi qua method có sẵn của
 *    wh.inventory (ship/receive/write) và tp.order (_update_status) — KHÔNG UPDATE trực tiếp.
 *  - Chạy dưới tài khoản dịch vụ (svc-xeca), không dùng admin.
 *  - Idempotent: trùng event_id -> bỏ qua; mỗi bước tự kiểm tra trạng thái hiện tại trước khi làm
 *    (method kho tự quản transaction nên không gói chung 1 transaction được — gửi lại phải an toàn).
 *  - Lô XECA ghi nhận ở b12 chỉ để ĐỐI CHIẾU: lô/hạn dùng trên Lilog theo lô nguồn (batch_id là số);
 *    lệch thì ghi lịch sử để BTCOM kiểm tra.
 */
const Ajv = require('ajv');
const {LINE_STATUS, parseSourceLineId} = require('./payload');
const {receiveLocation} = require('./hubs');
const {loadServiceUser} = require('./service-user');
const {planPick, round2} = require('./pick-plan');

const TP = {DRAFT: 1, READY: 20, PICKED: 30, DELIVERED: 35, DELIVERY_FAILED: 36, COMPLETED: 80, CANCELLED: 99};
const OP_RECEIVE = 1;
// Chặng 1: sự kiện sau b7 chỉ xử lý khi b7 đã xuất kho xong (vận đơn ≥ PICKED) — SPEC-lilog-btcom-tich-hop §4.
// Sự cố TRF.2610.0004: b7 xuất 1/2 dòng rồi lỗi, các bước sau vẫn được XECA cho làm tiếp.
const AFTER_PICKUP_LEG1 = ['transport_request.handed_over', 'transport_request.handover_refused', 'transport_request.stocked_in'];
const TYPE_RETURN = 12; // Nhập trả lại

class EventError extends Error {
    /** @param {number} http 4xx = không retry, 5xx = XECA gửi lại */
    constructor(code, details, http = 422){
        super(code);
        this.code = code;
        this.details = Array.isArray(details) ? details : [details];
        this.http = http;
    }
}

const ajv = new Ajv({allErrors: true});
const EVENT_TYPES = [
    'transport_request.accepted', 'transport_request.rejected', 'transport_request.picked_up',
    'transport_request.handed_over', 'transport_request.handover_refused', 'transport_request.stocked_in',
    'transport_request.shipped', 'transport_request.delivered', 'transport_request.returned',
    'transport_request.completed', 'lot_change.proposed',
];
const validateEnvelope = ajv.compile({
    type: 'object',
    required: ['event_type', 'event_id', 'timestamp', 'source', 'version', 'payload'],
    properties: {
        event_type: {enum: EVENT_TYPES},
        event_id: {type: 'string', pattern: '^[0-9a-fA-F-]{36}$'},
        timestamp: {type: 'string'},
        source: {const: 'xeca-khovan'},
        version: {const: 'v1'},
        payload: {
            type: 'object',
            required: ['source_id', 'leg', 'step'],
            properties: {
                source_id: {type: 'string', minLength: 1},
                seq: {type: 'integer', minimum: 1},
                leg: {enum: [1, 2]},
                step: {type: 'integer'},
                lines: {
                    type: 'array',
                    items: {
                        type: 'object', required: ['source_line_id', 'qty'],
                        properties: {source_line_id: {type: 'string'}, qty: {type: 'number', minimum: 0}},
                    },
                },
            },
        },
    },
});

function linesOf(payload){
    return Array.isArray(payload.lines) ? payload.lines : [];
}

/** Gộp số lượng theo id dòng phiếu (chặng 2 gửi theo lô "{line}:{source}"). */
function sumByLine(payload){
    const map = new Map();
    for (const l of linesOf(payload)){
        const {line} = parseSourceLineId(l.source_line_id);
        map.set(line, (map.get(line) || 0) + Number(l.qty));
    }
    return map;
}

/**
 * Chia số thực nhập (đơn vị dòng gốc) cho các dòng đã xuất (có thể tách theo lô) theo thứ tự hạn dùng.
 * @returns [{line, qty}] — phần không đủ để lại cho "Chốt chênh lệch".
 */
function distribute(qty, shippedLines){
    let remain = Number(qty);
    const out = [];
    for (const l of shippedLines){
        if (remain <= 0) break;
        const take = Math.min(remain, Number(l.quantity));
        if (take > 0) out.push({line: l, qty: Math.round(take * 1000) / 1000});
        remain -= take;
    }
    return out;
}

class Handler {
    constructor(db, envelope, link){
        this.db = db;
        this.env = envelope;
        this.p = envelope.payload;
        this.link = link;
        this.notes = [];
    }

    async init(){
        this.user = await loadServiceUser(this.db);
        this.ctx = {user: this.user};
        this.Inv = this.db.getModel('wh.inventory', this.ctx);
        this.TpOrder = this.db.getModel('tp.order', this.ctx);
        return this;
    }

    q(sql, params){
        return this.db.pool.query(sql, params).then(r => r.rows);
    }

    async history(action, info){
        const History = this.db.getModel('tp.order.history', this.ctx);
        await History.write({tporder: this.link.tp_order, category: 'xeca', action, who: this.user.username,
            info: Object.assign({event_id: this.env.event_id, step: this.p.step, xeca_code: this.p.request_code}, info || {})});
    }

    /** Thông báo cho người được gán kho nguồn + chủ hàng của phiếu (vận hành BTCOM). */
    async notify(message){
        const inv = (await this.q('SELECT id, source, owner, code FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        if (!inv) return;
        const Map = this.db.getModel('wh.warehouse.user');
        const Noti = this.db.getModel('sys.notification');
        const users = await Map.users(inv.source, inv.owner);
        const seen = new Set();
        for (const u of users){
            if (!u.u_id || seen.has(u.u_id)) continue;
            seen.add(u.u_id);
            await Noti.write({message: `[XECA ${this.p.request_code || ''}] ${message}`, receiver: u.u_id, is_read: false,
                target_url: '#', meta: {oid: 'tp.order.' + this.link.tp_order, url: {name: 'tp-orders-form', params: {id: this.link.tp_order}}}});
        }
    }

    /**
     * Kiểm tra TRƯỚC khi có tác động (xuất/nhập kho). ship/receive/_update_status tự commit riêng — không gộp được vào
     * 1 transaction — nên điều kiện nào làm hỏng bước sau phải chặn từ đầu. svc-xeca chỉ thấy vận đơn của chủ hàng được
     * gán (PLAN P0.3): không thấy thì dừng ở đây thay vì xuất kho xong mới lỗi (sự cố TO.2609.0001).
     */
    async preflight(){
        try {
            await this.TpOrder.findById(this.link.tp_order);
        } catch (e){
            if (!/^Cannot find/.test(e.message)) throw e;
            // 5xx: XECA gửi lại — xử lý tiếp được ngay sau khi sửa chủ hàng của vận đơn.
            throw new EventError('ORDER_NOT_VISIBLE', `Tài khoản ${this.user.username} không thấy vận đơn ${this.link.tp_order} — ` +
                'kiểm tra chủ hàng của vận đơn (phải trùng chủ hàng của phiếu kho và được gán cho tài khoản dịch vụ)', 503);
        }
        await this.requireShipped();
    }

    /**
     * Chặng 1, sau b7: chặn khi b7 chưa xuất kho xong. picked_up chỉ đưa vận đơn tới PICKED sau khi ship() đủ mọi dòng,
     * nên vận đơn chưa tới PICKED (và chưa huỷ) = phiếu còn dòng chưa xuất. Không phụ thuộc payload có seq hay không.
     */
    async requireShipped(){
        if (this.link.leg !== 1 || !AFTER_PICKUP_LEG1.includes(this.env.event_type)) return;
        const order = (await this.q('SELECT status FROM tp_order WHERE id = $1', [this.link.tp_order]))[0];
        if (order && order.status >= TP.PICKED && order.status !== TP.CANCELLED) return;
        throw new EventError('NOT_SHIPPED', `Phiếu ${this.link.inventory} chưa xuất kho xong ở bước 7 (picked_up) — ` +
            'xử lý lỗi b7 trước, XECA sẽ gửi lại sự kiện này', 409);
    }

    /** Đưa vận đơn tới trạng thái đích theo chuỗi, bỏ qua bước đã đạt (idempotent). */
    async advanceOrder(targets, info){
        for (const target of targets){
            const order = (await this.q('SELECT status FROM tp_order WHERE id = $1', [this.link.tp_order]))[0];
            if (!order) throw new EventError('ORDER_NOT_FOUND', `Không có vận đơn ${this.link.tp_order}`);
            if (order.status === target) continue;
            if (order.status === TP.CANCELLED) throw new EventError('ORDER_CANCELLED', 'Vận đơn đã huỷ trên Lilog');
            if (order.status > target && target !== TP.DELIVERY_FAILED) continue; // đã đi xa hơn
            await this.TpOrder._update_status(this.link.tp_order, order.status, target, Object.assign({source: 'xeca'}, info || {}));
        }
    }

    async lineOf(id){
        const l = (await this.q('SELECT * FROM wh_inventory_line WHERE id = $1', [id]))[0];
        if (!l || l.inventory !== this.link.inventory){
            throw new EventError('LINE_MISMATCH', `Dòng ${id} không thuộc phiếu ${this.link.inventory}`);
        }
        return l;
    }

    /** Các dòng con (tách khi xuất một phần / tách theo lô) của một dòng gốc, kể cả chính nó. */
    async descendants(origId){
        return this.q(`
            WITH RECURSIVE tree AS (
                SELECT id FROM wh_inventory_line WHERE id = $1
                UNION
                SELECT l.id FROM wh_inventory_line l JOIN tree t ON l.org_line_id = t.id AND l.id <> t.id
            )
            SELECT l.* FROM wh_inventory_line l JOIN tree t ON t.id = l.id
            WHERE l.inventory = $2 ORDER BY l.expired_date NULLS LAST, l.id`, [origId, this.link.inventory]);
    }

    async defaultLocation(warehouse){
        const r = await this.q('SELECT id FROM wh_location WHERE warehouse = $1 ORDER BY id LIMIT 1', [warehouse]);
        if (!r.length) throw new EventError('NO_LOCATION', `Kho ${warehouse} chưa có vị trí`);
        return r[0].id;
    }

    // ─── theo sự kiện ──────────────────────────────────────────────────────────

    async accepted(){
        await this.history('XECA: Đối tác đã xác nhận');
    }

    async rejected(){
        await this.history('XECA: Đối tác từ chối', {reason: this.p.reason});
        await this.notify(`Đối tác từ chối vận đơn: ${this.p.reason || ''}. Sửa phiếu/vận đơn rồi chuyển Sẵn sàng để gửi lại.`);
    }

    async handed_over(){
        await this.history('XECA: đã bàn giao cho đối tác tại bến', {lines: this.p.lines});
    }

    async handover_refused(){
        await this.history('XECA: Đối tác từ chối nhận tại bến', {reason: this.p.reason, photos: this.p.photos});
        await this.notify(`Đối tác TỪ CHỐI nhận hàng tại bến: ${this.p.reason || ''} — cần xử lý tay`);
    }

    /** Đổi số lượng theo đơn vị của dòng sang đơn vị cơ bản — cùng hàm ship() dùng để kiểm số duyệt. */
    async toBase(unitId, qty){
        const Unit = this.db.getModel('res.unit', this.ctx);
        return Unit.to_base_quantity(await Unit.findById(unitId), Number(qty));
    }

    async baseUnit(product){
        return (await this.db.getModel('product', this.ctx).get_base_unit(product)).id;
    }

    /** Tồn khả dụng trong kho nguồn theo sản phẩm, sắp FEFO như allocator của Lilog (hạn dùng, ngày nhập, id). */
    async stockByProduct(warehouse, owner, products){
        const rows = await this.q(`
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

    async stockShortError(errors){
        const ids = errors.map(e => e.product);
        const codes = new Map((await this.q('SELECT id, code FROM product WHERE id = ANY($1::int[])', [ids])).map(r => [r.id, r.code]));
        return new EventError('STOCK_SHORT', errors.map(e => {
            const locs = [...e.byLocation.entries()].map(([k, v]) => `${k}: ${v}`).join(', ');
            return `${codes.get(e.product) || e.product} (dòng ${e.key}): cần ${e.need}, tồn khả dụng kho nguồn ${e.available}` +
                `${locs ? ` — ${locs}` : ''} (đơn vị cơ bản)`;
        }), 409);
    }

    /**
     * b7 — tài xế XECA nhận hàng tại kho tổng: xuất phiếu chuyển kho theo số thực nhận (SPEC-lilog-btcom-tich-hop §4.1).
     * Lập kế hoạch FEFO trên cả kho nguồn cho MỌI dòng trước, thiếu tồn thì không xuất gì (ship() commit từng dòng —
     * sự cố TRF.2610.0004 xuất dở 1/2 dòng). Mỗi vị trí một lần ship() trên dòng gốc, đơn vị cơ bản.
     * Gửi lại an toàn: số cần = số nhận − phần đã xuất của dòng và các dòng tách ra.
     */
    async picked_up(){
        if (this.link.leg !== 1) throw new EventError('LEG_MISMATCH', 'picked_up chỉ áp dụng chặng 1');
        const inv = (await this.q('SELECT * FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        const work = [];
        const shortages = [];
        for (const [lineId, qty] of sumByLine(this.p)){
            const line = await this.lineOf(lineId);
            const desc = await this.descendants(lineId);
            const planned = round2(desc.reduce((s, d) => s + Number(d.qty_base), 0));
            const shipped = round2(desc.filter(d => [LINE_STATUS.SHIPPED, LINE_STATUS.RECEIVED].includes(d.status))
                .reduce((s, d) => s + Number(d.qty_base), 0));
            const picked = await this.toBase(line.unit, qty);
            if (picked < planned) shortages.push({line: lineId, planned_base: planned, picked_base: picked});
            const need = round2(Math.min(picked, planned) - shipped);
            if (need <= 0) continue; // gửi lại sự kiện / đã xuất đủ
            if (![LINE_STATUS.NEW, LINE_STATUS.SHIPPABLE].includes(line.status)){
                throw new EventError('LINE_STATE', `Dòng ${lineId} đang ở trạng thái ${line.status}, không xuất được`);
            }
            work.push({key: lineId, line, product: line.product, need, loc_from: line.loc_from || null});
        }
        if (work.length){
            const stock = await this.stockByProduct(inv.source, inv.owner, [...new Set(work.map(w => w.product))]);
            const {plans, errors} = planPick(work, stock);
            if (errors.length) throw await this.stockShortError(errors);
            for (const w of work){
                const unit = await this.baseUnit(w.product);
                for (const part of plans.get(w.key)){
                    await this.Inv.ship(inv.id, [{id: w.line.id, unit, _approved: part.qty, loc_from: part.location}]);
                }
            }
        }
        await this.advanceOrder([TP.PICKED], {confirm_by: this.p.confirm_by});
        await this.history('XECA: đã nhận hàng tại kho tổng', {lines: this.p.lines, confirm_by: this.p.confirm_by, shortages});
        if (shortages.length){
            await this.notify(`Tài xế XECA nhận THIẾU ${shortages.length} dòng tại kho tổng — phần thiếu vẫn ở kho, cần xử lý`);
        }
    }

    /** b12 — nhập kho trung chuyển (hub): receive các dòng đã xuất của phiếu chuyển kho. */
    async stocked_in(){
        if (this.link.leg !== 1) throw new EventError('LEG_MISMATCH', 'stocked_in chỉ áp dụng chặng 1');
        const inv = (await this.q('SELECT destination FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        const location = inv && await receiveLocation(this.db, inv.destination);
        if (!location) throw new EventError('CONFIG', 'Kho trung chuyển chưa có vị trí nhận (Vận chuyển → XECA → Kho trung chuyển)', 500);
        const reported = new Map(linesOf(this.p).map(l => [parseSourceLineId(l.source_line_id).line, l]));
        const toReceive = [];
        const mismatches = [];
        for (const [lineId, qty] of sumByLine(this.p)){
            await this.lineOf(lineId);
            const shipped = (await this.descendants(lineId)).filter(d => d.status === LINE_STATUS.SHIPPED);
            if (shipped.length === 0) continue; // đã nhập (gửi lại sự kiện)
            const rep = reported.get(lineId) || {};
            for (const part of distribute(qty, shipped)){
                const l = part.line;
                // Truyền batch_id của dòng đã xuất: receive() nhập một phần sẽ tách dòng, dòng mới không
                // có batch_id thì Lilog lấy id dòng làm số lô -> mất lô gốc (phát hiện khi test đầu cuối).
                toReceive.push({id: l.id, unit: l.unit, _approved: part.qty, quantity: l.quantity, location,
                    batch_id: l.batch_id || undefined,
                    expired_date: l.expired_date || rep.expired_date || undefined,
                    mfg_date: l.mfg_date || rep.mfg_date || undefined});
            }
            const lotText = shipped.map(s => String(s.batch_id)).join(',');
            const expText = shipped.map(s => s.expired_date ? new Date(s.expired_date).toISOString().slice(0, 10) : '').join(',');
            if ((rep.lot && rep.lot !== lotText) || (rep.expired_date && rep.expired_date !== expText)){
                mismatches.push({line: lineId, lilog_lot: lotText, lilog_expired: expText, xeca_lot: rep.lot, xeca_expired: rep.expired_date});
            }
        }
        if (toReceive.length) await this.Inv.receive(this.link.inventory, toReceive);
        await this.advanceOrder([TP.PICKED, TP.DELIVERED, TP.COMPLETED]);
        await this.history('XECA: đã nhập kho trung chuyển', {lines: this.p.lines, lot_mismatches: mismatches});
        const remain = await this.q('SELECT count(*)::int n FROM wh_inventory_line WHERE inventory = $1 AND status = $2',
            [this.link.inventory, LINE_STATUS.SHIPPED]);
        if (remain[0].n > 0) await this.notify('Nhập Kho trung chuyển THIẾU so với số đã xuất — vào phiếu để "Chốt chênh lệch"');
        if (mismatches.length) await this.notify(`Lô/hạn dùng XECA ghi nhận lệch với Lilog ở ${mismatches.length} dòng — kiểm tra`);
    }

    /** b17 — xuất Kho trung chuyển: ship các dòng đang giữ lô (phải đủ số — XECA chặn lệch trước khi xuất). */
    async shipped(){
        if (this.link.leg !== 2) throw new EventError('LEG_MISMATCH', 'shipped chỉ áp dụng chặng 2');
        const inv = (await this.q('SELECT * FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        const toShip = [];
        for (const [lineId, qty] of sumByLine(this.p)){
            const line = await this.lineOf(lineId);
            if ([LINE_STATUS.SHIPPED, LINE_STATUS.RECEIVED].includes(line.status)) continue;
            if (line.status !== LINE_STATUS.PROPOSAL){
                throw new EventError('LINE_STATE', `Dòng ${lineId} không ở trạng thái giữ lô`);
            }
            if (Math.abs(qty - Number(line.quantity)) > 1e-6){
                throw new EventError('QTY_MISMATCH', `Dòng ${lineId}: XECA xuất ${qty} khác số giữ ${line.quantity} — cần đổi lô/sửa lệnh trước`);
            }
            toShip.push({id: line.id, unit: line.unit, _approved: Number(line.quantity), quantity: line.quantity,
                loc_from: line.loc_from || await this.defaultLocation(inv.source)});
        }
        if (toShip.length) await this.Inv.ship(inv.id, toShip);
        await this.advanceOrder([TP.PICKED]);
        await this.history('XECA: đã xuất kho trung chuyển, đang giao bưu điện', {lines: this.p.lines});
    }

    /** Phiếu nhập trả (nháp) vào kho trung chuyển xuất hàng (chặng 2) cho phần bưu điện không nhận. */
    async createReturnDraft(returns){
        if (!returns.length) return null;
        const inv = (await this.q('SELECT * FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        const location = await receiveLocation(this.db, inv.source);
        const existing = await this.q("SELECT id FROM wh_inventory WHERE reference = $1 AND operation = $2",
            [`XECA-TRA-${this.link.tp_order}`, OP_RECEIVE]);
        if (existing.length) return existing[0].id; // gửi lại sự kiện
        const blackhole = (await this.q("SELECT id FROM wh_warehouse WHERE type = 'blackhole' ORDER BY id LIMIT 1"))[0];
        const lines = [];
        for (const r of returns){
            const src = await this.lineOf(r.line);
            lines.push({product: src.product, unit: src.unit, quantity: r.qty, location, price: src.price || 0,
                expired_date: r.expired_date || src.expired_date, mfg_date: src.mfg_date});
        }
        const rs = await this.Inv.write({
            operation: OP_RECEIVE, type: TYPE_RETURN, source: blackhole ? blackhole.id : undefined,
            destination: inv.source, owner: inv.owner, reference: `XECA-TRA-${this.link.tp_order}`,
            planned_date: new Date(), notes: `Hàng bưu điện không nhận — vận đơn ${this.link.tp_order}, XECA ${this.p.request_code || ''}`,
            lines,
        });
        return rs && rs.id;
    }

    /** Phần chênh giữa số đã xuất (theo lô) và số giao được. */
    async returnsFromDelivery(){
        const out = [];
        for (const l of linesOf(this.p)){
            const {line} = parseSourceLineId(l.source_line_id);
            const src = await this.lineOf(line);
            const lot = (await this.q(
                'SELECT lo.quantity AS qty_base, s.expired_date FROM wh_inventory_line_out lo JOIN wh_inventory_line s ON s.id = lo.line_source WHERE lo.line = $1 AND lo.line_source = $2',
                [line, parseSourceLineId(l.source_line_id).line_source]))[0];
            const planned = lot ? Number(lot.qty_base) * Number(src.quantity) / Number(src.qty_base) : Number(src.quantity);
            const diff = Math.round((planned - Number(l.qty)) * 1000) / 1000;
            if (diff > 0) out.push({line, qty: diff, expired_date: lot && lot.expired_date});
        }
        return out;
    }

    /** b18 — đã giao bưu điện (có thể thiếu). */
    async delivered(){
        const returns = await this.returnsFromDelivery();
        await this.advanceOrder([TP.DELIVERED], {receiver: this.p.confirm_by});
        const draft = await this.createReturnDraft(returns);
        await this.history('XECA: đã giao bưu điện', {lines: this.p.lines, receiver: this.p.confirm_by, return_draft: draft});
        if (draft) await this.notify(`Bưu điện nhận thiếu — đã tạo phiếu nhập trả nháp #${draft} vào Kho trung chuyển, xác nhận khi hàng về`);
    }

    /** b18 ngoại lệ — bưu điện từ chối toàn bộ. */
    async returned(){
        const returns = await this.returnsFromDelivery();
        await this.advanceOrder([TP.DELIVERY_FAILED], {reason: this.p.reason});
        const draft = await this.createReturnDraft(returns);
        await this.history('XECA: bưu điện từ chối, hàng trả về kho', {lines: this.p.lines, return_draft: draft});
        await this.notify(`Bưu điện TỪ CHỐI nhận — phiếu nhập trả nháp #${draft}; quyết định giao lại hoặc thu hồi`);
    }

    /** b19 — hoàn tất, có ảnh biên bản. */
    async completed(){
        const photos = (this.p.photos || []).map(p => p.url);
        await this.advanceOrder([TP.DELIVERED, TP.COMPLETED], {photos});
        await this.history('XECA: hoàn tất giao, có biên bản', {photos: this.p.photos});
    }

    /** Đề xuất đổi lô / báo thiếu khi soạn hàng (b15). */
    async lot_change_proposed(){
        for (const l of linesOf(this.p)){
            const {line, line_source} = parseSourceLineId(l.source_line_id);
            await this.lineOf(line);
            await this.q(
                `INSERT INTO xeca_lot_proposal (id, event_id, tp_order, inventory_line, line_source, reason, suggested_lot, photos, status, created_at, updated_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'pending', NOW(), NOW())
                 ON CONFLICT (event_id, inventory_line, line_source) DO NOTHING`,
                [this.env.event_id, this.link.tp_order, line, line_source, l.reason || null, l.lot || null, JSON.stringify(this.p.photos || [])]);
        }
        await this.history('XECA: Đối tác đề xuất đổi lô / báo thiếu', {lines: this.p.lines});
        await this.notify('Đối tác đề xuất đổi lô — vào "XECA → Đề xuất đổi lô" để duyệt');
    }
}

const DISPATCH = {
    'transport_request.accepted': 'accepted',
    'transport_request.rejected': 'rejected',
    'transport_request.picked_up': 'picked_up',
    'transport_request.handed_over': 'handed_over',
    'transport_request.handover_refused': 'handover_refused',
    'transport_request.stocked_in': 'stocked_in',
    'transport_request.shipped': 'shipped',
    'transport_request.delivered': 'delivered',
    'transport_request.returned': 'returned',
    'transport_request.completed': 'completed',
    'lot_change.proposed': 'lot_change_proposed',
};

function errorText(e){
    return [e.code || e.message].concat(e.details || []).join(' | ').slice(0, 2000);
}

/**
 * Inbox là nhật ký xử lý: 'processing' ghi (commit) TRƯỚC khi có tác động, 'done' khi xong, 'failed' + lỗi khi hỏng.
 * Sự kiện 'processing'/'failed' được xử lý tiếp khi XECA gửi lại — mọi bước của Handler idempotent (bỏ qua dòng đã
 * xuất/nhập, trạng thái vận đơn đã đạt). Lỗi xem được ở inbox và xeca_link.last_error, không cần log máy chủ.
 * @returns {{status: 'done'|'duplicate'}}
 * @throws EventError (http 4xx: không retry; 5xx: XECA gửi lại)
 */
async function handleEvent(db, envelope){
    if (!validateEnvelope(envelope)){
        throw new EventError('VALIDATION', validateEnvelope.errors.map(e => `${e.instancePath || '/'} ${e.message}`), 400);
    }
    const seen = await db.pool.query('SELECT status FROM xeca_event_inbox WHERE event_id = $1', [envelope.event_id]);
    if (seen.rowCount > 0 && seen.rows[0].status === 'done') return {status: 'duplicate'};

    const p = envelope.payload;
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [parseInt(p.source_id, 10)])).rows[0];
    if (!link) throw new EventError('UNKNOWN_ORDER', `Vận đơn ${p.source_id} chưa được gửi sang XECA`, 404);
    if (p.seq){
        if (p.seq <= (link.last_seq || 0)) return {status: 'duplicate'};
        if (p.seq > (link.last_seq || 0) + 1){
            throw new EventError('OUT_OF_ORDER', `Chờ sự kiện seq ${(link.last_seq || 0) + 1}`, 409);
        }
    }

    await db.pool.query(
        `INSERT INTO xeca_event_inbox (event_id, event_type, tp_order, seq, payload, status, error, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'processing', NULL, NOW(), NOW())
         ON CONFLICT (event_id) DO UPDATE SET status = 'processing', error = NULL, updated_at = NOW()`,
        [envelope.event_id, envelope.event_type, link.tp_order, p.seq || null, JSON.stringify(envelope)]);
    try {
        const h = await new Handler(db, envelope, link).init();
        await h.preflight();
        await h[DISPATCH[envelope.event_type]]();
    } catch (e){
        const msg = errorText(e);
        await db.pool.query("UPDATE xeca_event_inbox SET status = 'failed', error = $2, updated_at = NOW() WHERE event_id = $1",
            [envelope.event_id, msg]);
        await db.pool.query('UPDATE xeca_link SET last_error = $2, updated_at = NOW() WHERE tp_order = $1',
            [link.tp_order, `${envelope.event_type}: ${msg}`.slice(0, 2000)]);
        throw e;
    }

    await db.pool.query("UPDATE xeca_event_inbox SET status = 'done', error = NULL, updated_at = NOW() WHERE event_id = $1",
        [envelope.event_id]);
    await db.pool.query(
        `UPDATE xeca_link SET last_seq = GREATEST(COALESCE(last_seq, 0), $2), xeca_status = COALESCE($3, xeca_status),
            last_error = NULL, updated_at = NOW() WHERE tp_order = $1`,
        [link.tp_order, p.seq || 0, p.status || null]);
    return {status: 'done'};
}

module.exports = {handleEvent, EventError, Handler, distribute, sumByLine, EVENT_TYPES, TP};
