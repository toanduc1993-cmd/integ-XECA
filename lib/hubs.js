/**
 * Kho trung chuyển (hub) của đối tác — ADR XK-0006. Nguồn cấu hình duy nhất (không còn setting kho cố định).
 */

const HUB_SQL = `
    SELECT h.id, h.warehouse, h.receive_location, h.partner, h.active,
           w.code, w.name, a.line1, a.ward, a.district, a.province, a.lat, a.lng
    FROM xeca_hub h JOIN wh_warehouse w ON w.id = h.warehouse
    LEFT JOIN res_address a ON a.id = w.address`;

async function listHubs(db, {activeOnly = true} = {}){
    const rs = await db.pool.query(`${HUB_SQL} ${activeOnly ? 'WHERE h.active' : ''} ORDER BY h.partner, w.code`);
    return rs.rows;
}

function hubOfWarehouse(hubs, warehouseId){
    return hubs.find(h => h.warehouse === Number(warehouseId)) || null;
}

/** Thông tin hub gửi sang XECA (payload.hub). */
function hubPayload(h){
    const address = [h.line1, h.ward, h.district, h.province].filter(Boolean).join(', ');
    const out = {code: h.code, name: h.name, partner: h.partner};
    if (address) out.address = address;
    if (h.lat !== null && h.lat !== undefined && Number.isFinite(Number(h.lat))) out.lat = Number(h.lat);
    if (h.lng !== null && h.lng !== undefined && Number.isFinite(Number(h.lng))) out.lng = Number(h.lng);
    return out;
}

/** Vị trí nhận hàng (b12 / nhập trả) tại kho [warehouseId] theo hub; null nếu kho không phải hub hoặc chưa khai vị trí. */
async function receiveLocation(db, warehouseId){
    const h = (await db.pool.query('SELECT receive_location FROM xeca_hub WHERE warehouse = $1', [warehouseId])).rows[0];
    return (h && h.receive_location) || null;
}

module.exports = {listHubs, hubOfWarehouse, hubPayload, receiveLocation};
