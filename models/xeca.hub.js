const crypto = require('crypto');
const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');
const {listHubs} = require('../lib/hubs');

/**
 * xeca.hub — kho trung chuyển của đối tác (Sao Nghệ, Văn Minh…) trong luồng XECA (ADR XK-0006,
 * SPEC-lilog-btcom-tich-hop §8). Chặng 1 = kho nguồn → hub; chặng 2 = hub → bưu điện.
 */
class XecaHub extends Model {
    constructor(db){
        super('xeca_hub', {
            id: {pk: true, datatype: 'UUID', label: 'ID'},
            warehouse: {datatype: DATATYPES.INTEGER, required: true, unique: true, label: 'Kho', relationship: {model: 'wh.warehouse'}},
            receive_location: {datatype: DATATYPES.INTEGER, label: 'Vị trí nhận (b12)', relationship: {model: 'wh.location'}},
            partner: {datatype: DATATYPES.SHORT_STRING, required: true, label: 'Đối tác'},
            active: {datatype: DATATYPES.BOOLEAN, required: true, default: 'true', label: 'Hoạt động'},
        }, db);
    }

    permissions(){
        return {read: auth.VIEW.id, write: auth.MANAGE.id, list: auth.VIEW.id, form_options: auth.MANAGE.id};
    }

    /** Thêm / sửa hub: vị trí nhận phải thuộc đúng kho. */
    async write(data, options){
        const d = Object.assign({}, data);
        if (!d.id) d.id = crypto.randomUUID();
        if (d.partner !== undefined) d.partner = String(d.partner).trim();
        if (d.receive_location){
            const loc = (await this.pool.query('SELECT warehouse FROM wh_location WHERE id = $1', [d.receive_location])).rows[0];
            const wh = d.warehouse || (await this.pool.query('SELECT warehouse FROM xeca_hub WHERE id = $1', [d.id])).rows[0]?.warehouse;
            if (!loc || loc.warehouse !== Number(wh)) throw new Error('Vị trí nhận phải thuộc kho của hub');
        }
        return super.write(d, options);
    }

    /** Danh sách hub kèm mã/tên/địa chỉ kho (màn quản lý + màn Tạo yêu cầu). */
    async list(activeOnly){
        return listHubs(this.db, {activeOnly: activeOnly !== false});
    }

    /** Dữ liệu cho form quản lý: kho (không phải blackhole) và vị trí của từng kho. */
    async form_options(){
        const warehouses = (await this.pool.query(
            "SELECT id, code, name FROM wh_warehouse WHERE type <> 'blackhole' AND COALESCE(active, true) ORDER BY code")).rows;
        const locations = (await this.pool.query(
            'SELECT l.id, l.code, l.name, l.warehouse FROM wh_location l JOIN wh_warehouse w ON w.id = l.warehouse ORDER BY l.code')).rows;
        return {warehouses, locations};
    }
}

module.exports = withIndexes(XecaHub);
