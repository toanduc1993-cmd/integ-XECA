/**
 * Đẩy yêu cầu xuất kho/vận chuyển sang XECA (PLAN P1). Chạy trong worker queue 'xeca-push'.
 *  - READY lần đầu      -> transport_request.created
 *  - READY lại (đã gửi) -> transport_request.updated (BTCOM sửa khi XECA chưa khoá)
 *  - CANCELLED          -> transport_request.cancelled
 * Lỗi nghiệp vụ (XECA từ chối, thiếu dữ liệu) -> ghi xeca_link.last_error + thông báo, KHÔNG retry.
 * Lỗi mạng/5xx -> throw để Bull retry.
 */
const payload = require('./payload');
const {KEYS, read, readInt} = require('./settings');

const EVENT = {
    CREATED: 'transport_request.created',
    UPDATED: 'transport_request.updated',
    CANCELLED: 'transport_request.cancelled',
};

async function getProvider(db){
    const id = (await read(db, KEYS.PROVIDER)) || 'xeca-khovan';
    const exist = await db.pool.query('SELECT 1 FROM sys_service_provider WHERE id = $1', [id]);
    if (exist.rowCount === 0) return null;
    return db.getModel('sys.service.provider').get_provider(id);
}

/** Loại sự kiện cần gửi theo trạng thái vận đơn + đã có link hay chưa; null = không gửi. */
function eventFor(status, link){
    if (status === 20) return link && link.xeca_request_id ? EVENT.UPDATED : EVENT.CREATED;
    if (status === 99) return link && link.xeca_request_id ? EVENT.CANCELLED : null;
    return null;
}

async function saveError(db, tpOrderId, err){
    const msg = [err.code || err.message].concat(err.details || []).join(' | ').slice(0, 2000);
    await db.pool.query(
        `INSERT INTO xeca_link (tp_order, last_error, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())
         ON CONFLICT (tp_order) DO UPDATE SET last_error = $2, updated_at = NOW()`, [tpOrderId, msg]);
}

/**
 * @param {object} db
 * @param {{tp_order: number}} job
 * @param {object} [opts] {provider} — tiêm cho test
 */
async function run(db, job, opts = {}){
    const order = (await db.pool.query('SELECT o.id, o.status, c.provider FROM tp_order o LEFT JOIN tp_carrier c ON c.id = o.carrier WHERE o.id = $1',
        [job.tp_order])).rows[0];
    if (!order || order.provider !== 'xeca') return {skipped: 'not_xeca'};
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [order.id])).rows[0];
    const eventType = eventFor(order.status, link);
    if (!eventType) return {skipped: 'status'};

    const provider = opts.provider || await getProvider(db);
    try {
        if (!provider) {
            const e = new Error('PROVIDER_NOT_CONFIGURED');
            e.code = 'PROVIDER_NOT_CONFIGURED'; e.details = ['Chưa có Service Provider xeca-khovan']; e.retryable = false;
            throw e;
        }
        const snWarehouse = await readInt(db, KEYS.SN_WAREHOUSE);
        const built = await payload.load(db, order.id, eventType, snWarehouse);
        const res = await provider.ingest(built.envelope);
        await db.pool.query(
            `INSERT INTO xeca_link (tp_order, inventory, leg, xeca_request_id, xeca_code, xeca_status, last_event_id, last_error, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NOW(), NOW())
             ON CONFLICT (tp_order) DO UPDATE SET inventory = $2, leg = $3, xeca_request_id = $4, xeca_code = $5,
                xeca_status = $6, last_event_id = $7, last_error = NULL, updated_at = NOW()`,
            [order.id, built.inv.id, built.leg, res.request_id, res.code, res.status, built.envelope.event_id]);
        return {sent: eventType, code: res.code, status: res.status};
    } catch (e){
        if (e.retryable === false){
            await saveError(db, order.id, e);
            await notifyError(db, order.id, e).catch(() => {});
            return {failed: e.code};
        }
        throw e;
    }
}

async function notifyError(db, tpOrderId, err){
    const rs = await db.pool.query(
        `SELECT DISTINCT l.inventory FROM tp_order_line tl JOIN tp_order_wh m ON m.torder_line = tl.id
         JOIN wh_inventory_line l ON l.id = m.inventory_line WHERE tl.tporder = $1`, [tpOrderId]);
    if (!rs.rowCount) return;
    const inv = (await db.pool.query('SELECT source, owner FROM wh_inventory WHERE id = $1', [rs.rows[0].inventory])).rows[0];
    const users = await db.getModel('wh.warehouse.user').users(inv.source, inv.owner);
    const Noti = db.getModel('sys.notification');
    const seen = new Set();
    for (const u of users){
        if (!u.u_id || seen.has(u.u_id)) continue;
        seen.add(u.u_id);
        await Noti.write({message: `[XECA] Không gửi được vận đơn #${tpOrderId}: ${[err.code].concat(err.details || []).join('; ')}`,
            receiver: u.u_id, is_read: false, target_url: '#', meta: {oid: 'tp.order.' + tpOrderId}});
    }
}

module.exports = {run, eventFor, getProvider, saveError, EVENT};
