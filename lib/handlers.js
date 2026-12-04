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
const shortage = require('./shortage');
const shipOut = require('./ship-out');
const {closeReturned} = require('./close-returned');

const TP = {DRAFT: 1, READY: 20, PICKED: 30, DELIVERED: 35, DELIVERY_FAILED: 36, COMPLETED: 80, CANCELLED: 99};
const OP_RECEIVE = 1;
// Chặng 1: sự kiện sau b7 chỉ xử lý khi picked_up đã xử lý xong (vận đơn ≥ PICKED) — SPEC-lilog-btcom-tich-hop §4.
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
    // YCBS-03 Gói H (bước 4.3, phương án A): XECA gửi khi bật xeca-khovan.lilog.driver_events.
    'transport_request.driver_accepted', 'transport_request.driver_released',
    // YCBS-03 Gói J: tài xế XECA báo thiếu ở bước 7 (XECA gửi khi bật xeca-khovan.lilog.pickup_shortage_events).
    'transport_request.pickup_shortage',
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
     * Chặng 1, sau b7: chặn khi picked_up chưa xử lý xong (vận đơn chưa tới PICKED và chưa huỷ). Không phụ thuộc payload có
     * seq hay không.
     */
    async requireShipped(){
        if (this.link.leg !== 1 || !AFTER_PICKUP_LEG1.includes(this.env.event_type)) return;
        const order = (await this.q('SELECT status FROM tp_order WHERE id = $1', [this.link.tp_order]))[0];
        if (order && order.status >= TP.PICKED && order.status !== TP.CANCELLED) return;
        throw new EventError('NOT_SHIPPED', `Vận đơn ${this.link.tp_order} chưa xử lý xong bước 7 (picked_up) — ` +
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

    /**
     * b6 — tài xế XECA đã nhận việc: thủ kho xuất kho được (integ.xeca.require_driver_accepted). Lilog đã xuất kho trước đó thì XECA
     * chưa có báo xuất kho (XECA chỉ nhận ở b6; lệnh gửi bù của XECA cũng chỉ chọn đơn chưa nhận báo): gửi lại báo ngay. Gửi trùng
     * không hại — XECA bỏ qua lần báo đã nhận.
     */
    async driver_accepted(){
        await this.history('XECA: Tài xế XECA đã nhận việc — thủ kho xuất kho được', {driver: this.p.actor});
        if (this.link.leg === 1 && Number(this.link.shipped_report_no) > 0 && (this.link.shipped_lines || []).length){
            try {
                await require('../worker').enqueue(this.db, {kind: 'stock_shipped', tp_order: this.link.tp_order,
                    report_no: Number(this.link.shipped_report_no)}, `driver-accepted-${this.env.event_id}`);
                this.notes.push('resend_ship_report');
            } catch (e){
                // Không làm hỏng sự kiện: thủ kho vẫn bấm "Gửi lại báo xuất kho" trên màn "Vận đơn gửi XECA".
                this.notes.push(`resend_ship_report_failed: ${e.message}`);
            }
        }
    }

    /** Tài xế XECA bị gỡ / đổi sau b6: chờ tài xế nhận lại mới xuất kho được. */
    async driver_released(){
        await this.history('XECA: Tài xế XECA không còn nhận việc — chờ tài xế nhận lại', {driver: this.p.actor, reason: this.p.reason});
        await this.notify('Tài xế XECA không còn nhận việc — chờ XECA phân công và tài xế nhận lại rồi mới xuất kho');
    }

    /**
     * Gói J — tài xế XECA báo thiếu ở b7. Chế độ (integ.xeca.pickup_shortage_mode): off = báo thủ kho nhập lại tay; approve = chờ thủ kho
     * "Duyệt nhập lại" / "Không đồng ý" (xeca.link.approve_shortage / decline_shortage); auto = nhập lại ngay dưới tài khoản dịch vụ.
     * Lần báo xuất kho đã mới hơn (lớp chống trùng 1) -> chỉ ghi lịch sử.
     */
    async pickup_shortage(){
        if (this.link.leg !== 1) throw new EventError('LEG_MISMATCH', 'pickup_shortage chỉ áp dụng chặng 1');
        const mode = await shortage.readMode(this.db);
        const groups = await shipOut.originLines(this.db, this.link.inventory);
        const pl = shortage.plan(this.link, groups, this.p);
        if (pl.stale){
            await this.history('XECA: tài xế báo thiếu — lần báo xuất kho này đã được xử lý, bỏ qua', {report_no: this.p.report_no});
            return;
        }
        if (pl.errors.length) throw new EventError('SHORTAGE_MISMATCH', pl.errors);
        if (!pl.rows.length) throw new EventError('SHORTAGE_EMPTY', 'Sự kiện báo thiếu không có dòng thiếu');
        const rec = {report_no: Number(this.p.report_no), event_id: this.env.event_id, at: this.p.occurred_at || new Date().toISOString(),
            driver: this.p.actor || null, mode, all_zero: !!this.p.all_zero, lines: pl.rows, photos: this.p.photos || [], state: mode === 'approve' ? shortage.STATE.PENDING : shortage.STATE.MANUAL};
        await this.history(this.p.all_zero ? 'XECA: tài xế báo không có hàng nào khi nhận hàng' : 'XECA: tài xế báo thiếu khi nhận hàng',
            {lines: pl.rows, photos: rec.photos, mode});
        if (mode === 'auto'){
            const r = await shortage.apply(this.db, this.ctx, this.link.tp_order, pl.items,
                {enqueue: job => require('../worker').enqueue(this.db, job), report: !rec.all_zero});
            Object.assign(rec, {state: shortage.STATE.RETURNED, receipt: r.receipt || null, returned_at: new Date().toISOString(), returned_by: this.user.username});
            await shortage.save(this.db, this.link.tp_order, rec);
            await this.history('XECA: tài xế báo thiếu khi nhận hàng, đã tự nhập lại phần chênh', {receipt: r.receipt, report_no: r.report_no, photos: rec.photos});
            await this.notify((rec.all_zero ? 'Tài xế báo không có hàng nào, đã tự nhập lại toàn bộ — BTCOM huỷ vận đơn.'
                : 'Tài xế báo thiếu, đã tự nhập lại phần chênh — in tờ khai mới.'));
            return;
        }
        await shortage.save(this.db, this.link.tp_order, rec);
        await this.notify((mode === 'approve' ? 'Tài xế báo thiếu khi nhận hàng — vào "Vận đơn gửi XECA" để Duyệt nhập lại hoặc Không đồng ý.'
            : 'Tài xế báo thiếu khi nhận hàng — "Nhập lại phần chênh" trên "Vận đơn gửi XECA".'));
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

    /**
     * b7 — tài xế XECA đã nhận hàng tại kho tổng. Từ YCBS-01 (SPEC-ycbs01 T8) Lilog xuất phiếu chuyển kho TRƯỚC, khi thủ kho bấm
     * "Xuất kho XECA" (lib/ship-out.js); sự kiện này chỉ đưa vận đơn tới PICKED. XECA chặn nhận hàng khi chưa có báo xuất kho,
     * nên chưa xuất ở đây là bất thường: 409 để XECA gửi lại sau khi thủ kho xuất.
     */
    async picked_up(){
        if (this.link.leg !== 1) throw new EventError('LEG_MISMATCH', 'picked_up chỉ áp dụng chặng 1');
        if (!(Number(this.link.shipped_report_no) > 0)){
            throw new EventError('NOT_SHIPPED', `Phiếu ${this.link.inventory} chưa "Xuất kho XECA" — thủ kho xuất phiếu, XECA sẽ gửi lại sự kiện này`, 409);
        }
        await this.advanceOrder([TP.PICKED], {confirm_by: this.p.confirm_by});
        await this.history('XECA: tài xế XECA đã nhận hàng tại kho tổng',
            {lines: this.p.lines, confirm_by: this.p.confirm_by, tokhai_no: this.p.tokhai_no, report_no: this.link.shipped_report_no});
    }

    /**
     * b12 — nhập kho trung chuyển (hub) theo LÔ GỐC của phiếu chuyển kho (SPEC-ycbs01 §6.5). Dòng XECA "{dòng gốc}:{lô}:{HSD}";
     * số thực nhập chia cho các dòng đã xuất cùng lô (theo hạn dùng). Dòng không nhập (qty 0: hết hạn, hỏng — có mã biên bản)
     * để lại trạng thái đã xuất cho "Chốt chênh lệch".
     */
    async stocked_in(){
        if (this.link.leg !== 1) throw new EventError('LEG_MISMATCH', 'stocked_in chỉ áp dụng chặng 1');
        const inv = (await this.q('SELECT destination FROM wh_inventory WHERE id = $1', [this.link.inventory]))[0];
        const location = inv && await receiveLocation(this.db, inv.destination);
        if (!location) throw new EventError('CONFIG', 'Kho trung chuyển chưa có vị trí nhận (Vận chuyển → XECA → Kho trung chuyển)', 500);
        const skipped = [];
        const take = new Map(); // id dòng đã xuất -> {line, qty, exp}: một dòng chỉ receive một lần trong một lệnh
        for (const l of linesOf(this.p)){
            const {line: lineId} = parseSourceLineId(l.source_line_id);
            await this.lineOf(lineId);
            if (!(Number(l.qty) > 0)){
                skipped.push({line: lineId, lot: l.lot, stock_in_status: l.stock_in_status, reason: l.reason});
                continue;
            }
            const lot = l.lot == null || l.lot === '-' ? null : String(l.lot);
            // Phần còn trống của từng dòng đã xuất cùng lô (trừ phần đã chia cho dòng XECA trước trong cùng sự kiện).
            const shipped = (await this.descendants(lineId))
                .filter(d => d.status === LINE_STATUS.SHIPPED && (lot === null || String(d.batch_id) === lot))
                .map(d => ({id: d.id, quantity: Number(d.quantity) - (take.has(d.id) ? take.get(d.id).qty : 0), src: d}))
                .filter(d => d.quantity > 1e-9);
            for (const part of distribute(l.qty, shipped)){
                const cur = take.get(part.line.id) || {line: part.line.src, qty: 0, exp: l.expired_date};
                cur.qty = Math.round((cur.qty + part.qty) * 1000) / 1000;
                take.set(part.line.id, cur);
            }
        }
        // Truyền batch_id của dòng đã xuất: receive() nhập một phần sẽ tách dòng, dòng mới không
        // có batch_id thì Lilog lấy id dòng làm số lô -> mất lô gốc (phát hiện khi test đầu cuối).
        const toReceive = [...take.values()].map(({line: d, qty, exp}) => ({id: d.id, unit: d.unit, _approved: qty, quantity: d.quantity,
            location, batch_id: d.batch_id || undefined, expired_date: d.expired_date || exp || undefined, mfg_date: d.mfg_date || undefined}));
        if (toReceive.length) await this.Inv.receive(this.link.inventory, toReceive);
        await this.advanceOrder([TP.PICKED, TP.DELIVERED, TP.COMPLETED]);
        await this.history('XECA: đã nhập kho trung chuyển', {lines: this.p.lines, not_stocked: skipped, bbcl_no: this.p.bbcl_no});
        // YCBS-03 đợt 3 (việc 10 — C1): phần đã nhập lại kho tổng còn treo thì tự đóng (khi bật thiết lập); không bao giờ làm hỏng việc nhập kho.
        await closeReturned(this.db, this.ctx, this.link.tp_order, {stocked: true}).catch(() => {});
        const remain = await this.q('SELECT count(*)::int n FROM wh_inventory_line WHERE inventory = $1 AND status = $2',
            [this.link.inventory, LINE_STATUS.SHIPPED]);
        if (remain[0].n > 0){
            await this.notify(`Nhập Kho trung chuyển THIẾU so với số đã xuất${this.p.bbcl_no ? ` (biên bản ${this.p.bbcl_no})` : ''}` +
                ' — vào phiếu để "Chốt chênh lệch"');
        }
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
    'transport_request.driver_accepted': 'driver_accepted',
    'transport_request.driver_released': 'driver_released',
    'transport_request.pickup_shortage': 'pickup_shortage',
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
    // Mã vận đơn không phải số nguyên dương (vd "VD-2001" của dữ liệu thử XECA): 404 "không có vận đơn" — trước đây parseInt ra NaN,
    // câu SQL lỗi, trả 500 nên XECA gửi lại mãi (YCBS-03 Gói H). 4xx thì XECA dừng gửi.
    const tpOrder = /^[1-9]\d{0,9}$/.test(String(p.source_id)) ? Number(p.source_id) : null;
    const link = tpOrder && tpOrder <= 2147483647 ? (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [tpOrder])).rows[0] : null;
    if (!link) throw new EventError('UNKNOWN_ORDER', `Không có vận đơn ${p.source_id} — vận đơn chưa được gửi sang XECA`, 404);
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
    // YCBS-03 Gói H: thời điểm xác nhận / từ chối và lý do từ chối (giữ lại khi đơn được gửi lại — quyết định 4).
    const at = p.occurred_at || new Date().toISOString();
    const accepted = envelope.event_type === 'transport_request.accepted';
    const rejected = envelope.event_type === 'transport_request.rejected';
    // Bước 4.3 (phương án A): thời điểm tài xế XECA nhận việc; bị gỡ / đổi thì xoá — chờ nhận lại.
    const driver = envelope.event_type === 'transport_request.driver_accepted' ? 'accepted'
        : envelope.event_type === 'transport_request.driver_released' ? 'released' : null;
    await db.pool.query(
        `UPDATE xeca_link SET last_seq = GREATEST(COALESCE(last_seq, 0), $2), xeca_status = COALESCE($3, xeca_status),
            accepted_at = CASE WHEN $4 THEN $6::timestamptz ELSE accepted_at END,
            rejected_at = CASE WHEN $5 THEN $6::timestamptz ELSE rejected_at END,
            reject_reason = CASE WHEN $5 THEN $7 ELSE reject_reason END,
            driver_accepted_at = CASE WHEN $8 = 'accepted' THEN $6::timestamptz WHEN $8 = 'released' THEN NULL ELSE driver_accepted_at END,
            last_error = NULL, updated_at = NOW() WHERE tp_order = $1`,
        [link.tp_order, p.seq || 0, p.status || null, accepted, rejected, at, rejected ? (p.reason || null) : null, driver]);
    return {status: 'done'};
}

module.exports = {handleEvent, EventError, Handler, distribute, sumByLine, EVENT_TYPES, TP};
