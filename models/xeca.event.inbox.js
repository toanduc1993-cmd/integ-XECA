const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');

/** xeca.event.inbox — sự kiện đã nhận từ XECA (idempotency theo event_id + nhật ký đối soát). */
class XecaEventInbox extends Model {
    constructor(db){
        super('xeca_event_inbox', {
            event_id: {pk: true, datatype: 'UUID', label: 'Event ID'},
            event_type: {datatype: DATATYPES.SHORT_STRING, required: true, label: 'Loại'},
            tp_order: {datatype: DATATYPES.INTEGER, label: 'Vận đơn', relationship: {model: 'tp.order', ondelete: 'SET NULL'}},
            seq: {datatype: DATATYPES.INTEGER, label: 'Seq'},
            payload: {datatype: DATATYPES.JSONB, label: 'Envelope'},
            status: {datatype: 'VARCHAR(10)', required: true, label: 'Trạng thái'},
            error: {datatype: DATATYPES.TEXT, label: 'Lỗi'},
        }, db);
    }

    permissions(){
        return {read: auth.VIEW.id};
    }

    async write(){
        throw new Error('xeca.event.inbox chỉ ghi bởi handler sự kiện');
    }
}

module.exports = withIndexes(XecaEventInbox);
