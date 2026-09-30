const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');
const request = require('../lib/create-request');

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
        }, db);
    }

    permissions(){
        return {
            read: auth.VIEW.id, resend: auth.MANAGE.id,
            request_options: auth.CREATE.id, request_stock: auth.CREATE.id,
            create_request: auth.CREATE.id, continue_request: auth.CREATE.id,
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
}

module.exports = withIndexes(XecaLink);
