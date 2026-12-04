/**
 * Đẩy yêu cầu xuất kho/vận chuyển sang XECA (PLAN P1). Chạy trong worker queue 'xeca-push'.
 *  - READY lần đầu      -> transport_request.created
 *  - READY lại (đã gửi) -> transport_request.updated (BTCOM sửa khi XECA chưa khoá)
 *  - CANCELLED          -> transport_request.cancelled
 *  - job.kind 'stock_shipped' -> báo xuất kho b7 (L3); 'lot_updated' -> sửa lô / HSD sau b7 (L4) — xếp từ lib/ship-out.js.
 * Lỗi nghiệp vụ (XECA từ chối, thiếu dữ liệu) -> ghi xeca_link.last_error + thông báo, KHÔNG retry.
 * Lỗi mạng/5xx -> throw để Bull retry (≈ 24 giờ — worker.JOB_OPTS), hết lượt thì thông báo (YCBS-01 §11.1).
 */
const payload = require('./payload');
const {KEYS, read} = require('./settings');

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
 * Lệch kho (YCBS-03 Gói H, bước 4.3): Lilog đã xuất kho nhưng XECA chưa nhận báo xuất kho — vd thủ kho xuất trước khi tài xế XECA
 * nhận việc (XECA trả LOCKED). Giữ lý do riêng ở ship_report_error: last_error bị xoá khi nhận sự kiện khác của XECA.
 */
async function saveShipReportError(db, tpOrderId, err){
    const msg = [err.code || err.message].concat(err.details || []).join(' | ').slice(0, 2000);
    await db.pool.query('UPDATE xeca_link SET ship_report_error = $2, updated_at = NOW() WHERE tp_order = $1', [tpOrderId, msg]);
}

function notConfigured(){
    const e = new Error('PROVIDER_NOT_CONFIGURED');
    e.code = 'PROVIDER_NOT_CONFIGURED'; e.details = ['Chưa có Service Provider xeca-khovan']; e.retryable = false;
    return e;
}

/** Báo xuất kho / sửa lô: nội dung lấy từ xeca_link lúc gửi (gửi lại luôn mang lần báo mới nhất). */
async function runShipReport(db, job, opts){
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [job.tp_order])).rows[0];
    if (!link || !link.xeca_request_id) return {skipped: 'not_sent'};
    const order = (await db.pool.query('SELECT id, code FROM tp_order WHERE id = $1', [job.tp_order])).rows[0];
    const inv = (await db.pool.query('SELECT id, code FROM wh_inventory WHERE id = $1', [link.inventory])).rows[0];
    const provider = opts.provider || await getProvider(db);
    try {
        if (!provider) throw notConfigured();
        let envelope;
        if (job.kind === 'stock_shipped'){
            // Lần báo cũ hơn lần đang lưu: gửi lần mới nhất (XECA bỏ qua lần đã nhận).
            envelope = payload.stockShippedEnvelope(order, inv, Number(link.shipped_report_no), link.shipped_lines || [], link.last_shipped_at,
                link.handover_packs == null ? null : Number(link.handover_packs));
        } else {
            envelope = payload.lotUpdatedEnvelope(order, job.lines || []);
        }
        const res = await provider.ingest(envelope);
        // XECA đã nhận báo xuất kho: hết cảnh báo lệch (ship_report_error — YCBS-03 Gói H).
        await db.pool.query(`UPDATE xeca_link SET last_event_id = $2, last_error = NULL,
                ship_report_error = CASE WHEN $3 THEN NULL ELSE ship_report_error END, updated_at = NOW() WHERE tp_order = $1`,
            [link.tp_order, envelope.event_id, job.kind === 'stock_shipped']);
        return {sent: envelope.event_type, status: res && res.status, report_no: link.shipped_report_no};
    } catch (e){
        if (e.retryable === false){
            const err = Object.assign(new Error(e.message), {code: `${job.kind === 'stock_shipped' ? 'BÁO XUẤT KHO' : 'SỬA LÔ'}: ${e.code}`, details: e.details});
            await saveError(db, link.tp_order, err);
            if (job.kind === 'stock_shipped') await saveShipReportError(db, link.tp_order, e);
            await notifyError(db, link.tp_order, err).catch(() => {});
            return {failed: e.code};
        }
        throw e;
    }
}

/** YCBS-03 Gói J: báo XECA thủ kho không đồng ý số tài xế báo thiếu. Lỗi nghiệp vụ -> ghi last_error, không thử lại. */
async function runShortageDeclined(db, job, opts){
    const order = (await db.pool.query('SELECT id, code FROM tp_order WHERE id = $1', [job.tp_order])).rows[0];
    if (!order) return {skipped: 'not_found'};
    const provider = opts.provider || await getProvider(db);
    try {
        if (!provider) throw notConfigured();
        const envelope = payload.shortageDeclinedEnvelope(order, job);
        await provider.ingest(envelope);
        // Gửi được (kể cả sau các lần tự gửi lại): xoá lỗi của lần trước (lỗi kiểm thử lab 03/12/2026 số 7 — trước đây lỗi còn nguyên).
        await db.pool.query('UPDATE xeca_link SET last_error = NULL, updated_at = NOW() WHERE tp_order = $1 AND last_error IS NOT NULL', [order.id]);
        return {sent: envelope.event_type};
    } catch (e){
        if (e.retryable === false){
            await saveError(db, order.id, Object.assign(new Error(e.message), {code: `KHÔNG ĐỒNG Ý BÁO THIẾU: ${e.code}`, details: e.details}));
            return {failed: e.code};
        }
        throw e;
    }
}

/** YCBS-03 đợt 3, Gói D: gửi XECA người nhận hiện hành (bảng của gói hoặc vận đơn). Lỗi nghiệp vụ -> last_error, không thử lại. */
async function runReceiverUpdated(db, job, opts){
    const order = (await db.pool.query('SELECT id, code, receiver_name, receiver_phone FROM tp_order WHERE id = $1', [job.tp_order])).rows[0];
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [job.tp_order])).rows[0];
    if (!order || !link || !link.xeca_request_id) return {skipped: 'not_sent'};
    const provider = opts.provider || await getProvider(db);
    try {
        if (!provider) throw notConfigured();
        const envelope = payload.receiverUpdatedEnvelope(order, link);
        await provider.ingest(envelope);
        await db.pool.query('UPDATE xeca_link SET last_error = NULL, updated_at = NOW() WHERE tp_order = $1 AND last_error IS NOT NULL', [order.id]);
        return {sent: envelope.event_type};
    } catch (e){
        if (e.retryable === false){
            await saveError(db, order.id, Object.assign(new Error(e.message), {code: `ĐỔI NGƯỜI NHẬN: ${e.code}`, details: e.details}));
            await notifyError(db, order.id, Object.assign(new Error(e.message), {code: `ĐỔI NGƯỜI NHẬN: ${e.code}`, details: e.details})).catch(() => {});
            return {failed: e.code};
        }
        throw e;
    }
}

/**
 * @param {object} db
 * @param {{tp_order: number, kind?: 'stock_shipped'|'lot_updated', lines?}} job
 * @param {object} [opts] {provider} — tiêm cho test
 */
async function run(db, job, opts = {}){
    if (job.kind === 'stock_shipped' || job.kind === 'lot_updated') return runShipReport(db, job, opts);
    if (job.kind === 'shortage_declined') return runShortageDeclined(db, job, opts);
    if (job.kind === 'receiver_updated') return runReceiverUpdated(db, job, opts);
    const order = (await db.pool.query('SELECT o.id, o.status, c.provider FROM tp_order o LEFT JOIN tp_carrier c ON c.id = o.carrier WHERE o.id = $1',
        [job.tp_order])).rows[0];
    if (!order || order.provider !== 'xeca') return {skipped: 'not_xeca'};
    const link = (await db.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [order.id])).rows[0];
    const eventType = eventFor(order.status, link);
    if (!eventType) return {skipped: 'status'};

    const provider = opts.provider || await getProvider(db);
    try {
        if (!provider) throw notConfigured();
        const built = await payload.load(db, order.id, eventType, {reason: job.reason});
        const res = await provider.ingest(built.envelope);
        await db.pool.query(
            `INSERT INTO xeca_link (tp_order, inventory, leg, xeca_request_id, xeca_code, xeca_status, last_event_id, last_error, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NOW(), NOW())
             ON CONFLICT (tp_order) DO UPDATE SET inventory = $2, leg = $3, xeca_request_id = $4, xeca_code = $5,
                xeca_status = $6, last_event_id = $7, last_error = NULL,
                driver_accepted_at = CASE WHEN $8 THEN NULL ELSE xeca_link.driver_accepted_at END, updated_at = NOW()`,
            // Gửi sửa (XECA đưa đơn về "Chờ đối tác xác nhận", gỡ tài xế) / huỷ: tài xế XECA không còn nhận việc.
            [order.id, built.inv.id, built.leg, res.request_id, res.code, res.status, built.envelope.event_id, eventType !== EVENT.CREATED]);
        // Cảnh báo XECA trả về (vd tổng > 1.500 kg — SPEC-ycbs01 §6.1): XECA vẫn nhận đơn, Lilog báo người tạo.
        if (res.warnings && res.warnings.length){
            await notifyUsers(db, order.id, `[XECA ${res.code || ''}] Cảnh báo: ${res.warnings.join('; ')}`).catch(() => {});
        }
        return {sent: eventType, code: res.code, status: res.status, warnings: res.warnings};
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
    await notifyUsers(db, tpOrderId, `[XECA] Không gửi được vận đơn #${tpOrderId}: ${[err.code].concat(err.details || []).join('; ')}`);
}

/** Thông báo (chuông web) cho người được gán kho nguồn + chủ hàng của phiếu. */
async function notifyUsers(db, tpOrderId, message){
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
        await Noti.write({message, receiver: u.u_id, is_read: false, target_url: '#', meta: {oid: 'tp.order.' + tpOrderId}});
    }
}

module.exports = {run, eventFor, getProvider, saveError, saveShipReportError, notifyError, notifyUsers, EVENT};
