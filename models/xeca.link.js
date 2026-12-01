const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');
const request = require('../lib/create-request');
const shipOut = require('../lib/ship-out');

/**
 * xeca.link — liên kết vận đơn Lilog ↔ yêu cầu vận chuyển XECA (1-1). Ghi bởi lib/push.js và
 * lib/handlers.js; UI chỉ đọc + gửi lại.
 * Màn "Tạo yêu cầu XECA" (SPEC-lilog-btcom-tich-hop §7) gọi các method request_* — logic ở lib/create-request.js.
 */
class XecaLink extends Model {
    constructor(db){
        super('xeca_link', {
            tp_order: {pk: true, datatype: DATATYPES.INTEGER, label: 'Vận đơn', relationship: {model: 'tp.order', ondelete: 'CASCADE'}},
            inventory: {datatype: DATATYPES.INTEGER, label: 'Phiếu kho', relationship: {model: 'wh.inventory'}},
            leg: {datatype: DATATYPES.SMALLINT, label: 'Chặng'},
            xeca_request_id: {datatype: 'UUID', label: 'ID yêu cầu XECA'},
            xeca_code: {datatype: 'VARCHAR(30)', label: 'Mã XECA'},
            xeca_status: {datatype: DATATYPES.SHORT_STRING, label: 'Trạng thái XECA'},
            last_event_id: {datatype: 'UUID', label: 'Sự kiện gửi gần nhất'},
            last_seq: {datatype: DATATYPES.INTEGER, label: 'Seq sự kiện nhận gần nhất'},
            last_error: {datatype: DATATYPES.TEXT, label: 'Lỗi gần nhất'},
            // YCBS-01 (SPEC-ycbs01 §3.3). Chặng 1: mã nhóm đơn + người nhận tại bến nhập ở b1; báo xuất kho b7 (lib/ship-out.js).
            group_code: {datatype: 'VARCHAR(50)', label: 'Mã nhóm đơn'},
            receiver: {datatype: 'JSONB', label: 'Người nhận tại bến {name, phone, time, note}'},
            shipped_report_no: {datatype: DATATYPES.INTEGER, default: '0', label: 'Số lần báo xuất kho'},
            shipped_lines: {datatype: 'JSONB', label: 'Dòng đã báo xuất kho gần nhất (theo lô)'},
            returned: {datatype: 'JSONB', label: 'Đã nhập lại phần chênh {"dòng:lô": số}'},
            last_shipped_at: {datatype: 'TIMESTAMPTZ', label: 'Báo xuất kho gần nhất'},
            // Chặng 2 tạo từ phiếu OUT có sẵn (b14): kế hoạch giữ lô FEFO, dùng lại khi "Thử lại".
            hold_plan: {datatype: 'JSONB', label: 'Kế hoạch giữ lô (b14)'},
        }, db);
    }

    permissions(){
        return {
            read: auth.VIEW.id, resend: auth.MANAGE.id,
            request_options: auth.CREATE.id, request_customers: auth.CREATE.id, request_stock: auth.CREATE.id,
            create_request: auth.CREATE.id, continue_request: auth.CREATE.id,
            request_outs: auth.CREATE.id, create_from_out: auth.CREATE.id, preview_out: auth.CREATE.id,
            ship_out: auth.SHIP.id, return_diff: auth.SHIP.id, send_lot_update: auth.SHIP.id, print_tokhai: auth.SHIP.id,
        };
    }

    async write(){
        throw new Error('xeca.link không ghi trực tiếp');
    }

    async resend(tpOrderId){
        await require('../worker').resend(this.db, parseInt(tpOrderId, 10));
        return {ok: true};
    }

    /** Dữ liệu cho form tạo yêu cầu theo chặng (1 | 2). */
    async request_options(leg){
        return request.formOptions(this, leg);
    }

    /** Tìm khách hàng nhận chặng 2 theo mã / tên: {q?}. */
    async request_customers(args){
        return request.searchCustomers(this, args || {});
    }

    /** Đơn vị + tồn theo lô (+ gợi ý FEFO) của 1 sản phẩm: {owner, warehouse, product, quantity?}. */
    async request_stock(args){
        const a = args || {};
        return request.productStock(this, {owner: parseInt(a.owner, 10), warehouse: parseInt(a.warehouse, 10),
            product: parseInt(a.product, 10), quantity: Number(a.quantity) || 0});
    }

    /** Tạo phiếu kho + vận đơn XECA + (giữ lô) + Sẵn sàng — bước 1 / bước 14. */
    async create_request(data){
        return request.createRequest(this, data);
    }

    /** "Thử lại" cho vận đơn XECA còn nháp (giữ lô + Sẵn sàng). */
    async continue_request(tpOrderId){
        return request.continueRequest(this, tpOrderId);
    }

    /** b14 — phiếu xuất kho (OUT) có sẵn tại kho trung chuyển, chưa gắn lệnh giao XECA: {hub, customer?, q?, date?}. */
    async request_outs(args){
        return request.listOuts(this, args || {});
    }

    /** b14 — tạo lệnh giao XECA từ một phiếu OUT có sẵn: {inventory, planned_date, notes?, client_ref, receiver_name?, receiver_phone?}. */
    async create_from_out(data){
        return request.createFromOut(this, data || {});
    }

    /** b14 — người nhận sẽ dùng và lỗi / cảnh báo khi chọn phiếu OUT (YCBS-03 §2.5): {inventory, receiver_name?, receiver_phone?}. */
    async preview_out(args){
        return request.previewOut(this, args || {});
    }

    // ─── b7 — thủ kho kho tổng (lib/ship-out.js) ──────────────────────────────────────────────

    _enqueue(){
        return job => require('../worker').enqueue(this.db, job);
    }

    async _check_ship(tpOrderId){
        const id = parseInt(tpOrderId, 10);
        const order = (await this.pool.query('SELECT owner FROM tp_order WHERE id = $1', [id])).rows[0];
        if (!order) throw new Error(`Không có vận đơn ${tpOrderId}`);
        const StorerUser = this.db.getModel('wh.storer.user', this.context);
        if (!(await StorerUser.has_access(order.owner))) throw new Error('Bạn không được gán chủ hàng của vận đơn này');
        return id;
    }

    /** "Xuất kho XECA": FEFO trên kho tổng, trừ tồn, báo XECA. */
    async ship_out(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        return shipOut.shipOut(this.db, this.context, id, this._enqueue());
    }

    /** "Nhập lại phần chênh": {tp_order, items: [{source_line_id, lot, qty}]}. */
    async return_diff(args){
        const a = args || {};
        const id = await this._check_ship(a.tp_order);
        return shipOut.returnDiff(this.db, this.context, id, a.items, this._enqueue());
    }

    /** "Gửi lại lô / HSD" sau khi BTCOM sửa trên phiếu. */
    async send_lot_update(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        return shipOut.sendLotUpdate(this.db, id, this._enqueue());
    }

    /**
     * "In tờ khai": XECA cấp số (lần đầu) và trả PDF 02 liên; in lại có dòng "BẢN IN LẠI LẦN n" (SPEC-ycbs01 §11.2 L5).
     * @returns {{no, status, issued_at, print_no, file}}
     */
    async print_tokhai(args){
        const a = typeof args === 'object' && args ? args : {tp_order: args};
        const id = await this._check_ship(a.tp_order);
        const {link} = await shipOut.loadLink(this.db, id);
        if (!(Number(link.shipped_report_no) > 0)) throw new Error('Chưa "Xuất kho XECA" — XECA chỉ cấp tờ khai sau khi nhận báo xuất kho');
        const provider = await require('../lib/push').getProvider(this.db);
        if (!provider) throw new Error('Chưa có Service Provider xeca-khovan');
        try {
            return await provider.tokhai({source_id: String(id), printed_by: this.user.username,
                reprint: !!a.reprint, reason: a.reason || undefined});
        } catch (e){
            // Hiện nguyên lý do cho thủ kho (xe không rời kho khi chưa có tờ khai — YCBS-01 §5.3).
            throw new Error(`Không cấp được tờ khai: ${[e.code || e.message].concat(e.details || []).join('; ')}`);
        }
    }
}

module.exports = withIndexes(XecaLink);
