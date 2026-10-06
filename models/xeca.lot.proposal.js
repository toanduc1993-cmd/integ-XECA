const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');

/**
 * xeca.lot.proposal — đề xuất đổi lô / báo thiếu từ đối tác trung chuyển (b15), BTCOM duyệt (PLAN P3.3, P3.4).
 *
 * Duyệt  : nhả lô đang giữ của dòng (wh.inventory.release) để BTCOM giữ lại lô khác trên màn phiếu
 *          như bình thường, rồi chuyển vận đơn về Mới -> Sẵn sàng để gửi bản cập nhật sang XECA.
 * Từ chối: đánh dấu từ chối kèm lý do; vận hành XECA/đối tác soạn đúng lô đã giữ.
 */
class XecaLotProposal extends Model {
    constructor(db){
        super('xeca_lot_proposal', {
            id: {pk: true, datatype: 'UUID', label: 'ID'},
            event_id: {datatype: 'UUID', required: true, label: 'Sự kiện'},
            tp_order: {datatype: DATATYPES.INTEGER, required: true, label: 'Vận đơn', relationship: {model: 'tp.order', ondelete: 'CASCADE'}},
            inventory_line: {datatype: DATATYPES.INTEGER, required: true, label: 'Dòng phiếu', relationship: {model: 'wh.inventory.line', ondelete: 'CASCADE'}},
            line_source: {datatype: DATATYPES.INTEGER, label: 'Lô nguồn đang giữ'},
            reason: {datatype: DATATYPES.STRING, label: 'Lý do'},
            suggested_lot: {datatype: DATATYPES.SHORT_STRING, label: 'Lô đề xuất'},
            photos: {datatype: DATATYPES.JSONB, label: 'Ảnh'},
            status: {datatype: 'VARCHAR(10)', required: true, label: 'Trạng thái'},
            decided_by: {datatype: DATATYPES.SHORT_STRING, label: 'Người duyệt'},
            decided_at: {datatype: DATATYPES.TIMESTAMPTZ, label: 'Duyệt lúc'},
            decision_note: {datatype: DATATYPES.STRING, label: 'Ghi chú duyệt'},
        }, db);
    }

    permissions(){
        return {read: auth.VIEW.id, approve: auth.LOT_APPROVE.id, reject: auth.LOT_APPROVE.id};
    }

    async write(){
        throw new Error('Đề xuất đổi lô chỉ tạo từ sự kiện XECA');
    }

    async _pending(id){
        const rs = await this.pool.query('SELECT * FROM xeca_lot_proposal WHERE id = $1', [id]);
        if (!rs.rowCount) throw new Error('Không tìm thấy đề xuất');
        if (rs.rows[0].status !== 'pending') throw new Error('Đề xuất đã được xử lý');
        return rs.rows[0];
    }

    async approve(id, note){
        const prop = await this._pending(id);
        const Inv = this.db.getModel('wh.inventory', this.context);
        // Nhả lô đang giữ (cả dòng) — quyền kiểm theo kho xuất trong release().
        await Inv.release([{id: prop.inventory_line}], {});
        await this.pool.query(
            `UPDATE xeca_lot_proposal SET status = 'approved', decided_by = $2, decided_at = NOW(), decision_note = $3, updated_at = NOW()
             WHERE id = $1 AND status = 'pending'`, [id, this.user.username, note || null]);
        return {ok: true, next: 'Giữ lại lô trên phiếu xuất, rồi chuyển vận đơn về Mới -> Sẵn sàng để gửi cập nhật sang XECA'};
    }

    async reject(id, note){
        if (!note || !String(note).trim()) throw new Error('Phải nhập lý do từ chối');
        await this._pending(id);
        await this.pool.query(
            `UPDATE xeca_lot_proposal SET status = 'rejected', decided_by = $2, decided_at = NOW(), decision_note = $3, updated_at = NOW()
             WHERE id = $1 AND status = 'pending'`, [id, this.user.username, note]);
        return {ok: true};
    }
}

module.exports = withIndexes(XecaLotProposal);
