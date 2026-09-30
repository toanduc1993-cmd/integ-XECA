/**
 * Khoá cấu hình (res.setting) của module integ-xeca. Thông tin kết nối (URL, tài khoản, token)
 * KHÔNG nằm ở đây mà trong Service Provider (providers/xeca-khovan.js).
 */
const KEYS = {
    PROVIDER: 'integ.xeca.provider',          // id bản ghi sys.service.provider
    SN_WAREHOUSE: 'integ.xeca.sn_warehouse',  // id wh.warehouse "Kho Sao Nghệ"
    SN_LOCATION: 'integ.xeca.sn_location',    // id wh.location nhận hàng tại Kho SN
    SERVICE_USER: 'integ.xeca.service_user',  // username xử lý sự kiện từ XECA
};

async function read(db, id){
    const rs = await db.pool.query('SELECT _value FROM res_setting WHERE id = $1', [id]);
    const v = rs.rowCount ? rs.rows[0]._value : null;
    return v && v !== '-' ? v : null;
}

async function readInt(db, id){
    const v = parseInt(await read(db, id), 10);
    return Number.isFinite(v) && v > 0 ? v : null;
}

module.exports = {KEYS, read, readInt};
