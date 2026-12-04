/**
 * Worker integ-xeca: nghe tp.order đổi trạng thái -> queue 'xeca-push' (retry, idempotent theo jobId).
 */
const push = require('./lib/push');

const QUEUE = 'xeca-push';
// Gửi lại tối đa ≈ 24 giờ (90 s × (2^10 − 1) ≈ 25,6 giờ), hết lượt thì thông báo — YCBS-01 §11.1.
const JOB_OPTS = {attempts: 11, backoff: {type: 'exponential', delay: 90_000}, removeOnComplete: 100, removeOnFail: false};

/** Chi tiết lỗi để ghi: details của lỗi; không có mà mã khác câu lỗi thì giữ câu lỗi gốc. */
function errorDetails(err){
    if (err.details && [].concat(err.details).length) return [].concat(err.details);
    return err.code && err.message && err.message !== err.code ? [err.message] : undefined;
}

function listen(db){
    if (!db.redis) return;
    const log = db.app.logger;
    const q = db.queue(QUEUE);
    q.process(async job => push.run(db, job.data));
    q.on('failed', async (job, err) => {
        const max = (job.opts && job.opts.attempts) || JOB_OPTS.attempts;
        // Giữ câu lỗi gốc (lỗi kiểm thử lab 03/12/2026 số 7): lỗi mạng có mã ngắn (ECONNREFUSED, ECONNABORTED) — trước đây chỉ ghi mã.
        const details = errorDetails(err);
        // Ghi lỗi NGAY từ lần đầu để màn "Vận đơn gửi XECA" thấy (trước đây chỉ ghi khi hết lượt -> hàng giờ).
        const final = job.attemptsMade >= max;
        const tag = final ? `hết ${max} lần thử` : `lần ${job.attemptsMade}/${max}, sẽ tự thử lại`;
        if (final){
            log.error({tp_order: job.data.tp_order, kind: job.data.kind, err: err.message}, 'xeca push failed permanently');
            await push.notifyError(db, job.data.tp_order, {code: `Hết ${max} lần thử (≈ 24 giờ): ${err.code || err.message}`, details})
                .catch(() => {});
        }
        await push.saveError(db, job.data.tp_order, Object.assign(new Error(err.message), {
            code: `(${tag}) ${err.code || err.message}`, details,
        })).catch(() => {});
        // Báo xuất kho chưa tới XECA (mạng / XECA lỗi): cảnh báo lệch kho cho tới khi gửi được (YCBS-03 Gói H).
        if (job.data.kind === 'stock_shipped'){
            await push.saveShipReportError(db, job.data.tp_order, Object.assign(new Error(err.message), {
                code: `(${tag}) ${err.code || err.message}`, details})).catch(() => {});
        }
    });

    db.on('tp.order:update', async data => {
        try {
            if (!data.meta || !data.meta.changed || !data.meta.changed.includes('status')) return;
            const rs = await db.pool.query(
                'SELECT o.status FROM tp_order o JOIN tp_carrier c ON c.id = o.carrier WHERE o.id = $1 AND c.provider = $2', [data.id, 'xeca']);
            if (!rs.rowCount || ![20, 99].includes(rs.rows[0].status)) return;
            await db.addJob(q, {tp_order: data.id}, Object.assign({jobId: `xeca-${data.id}-${data.event_id}`}, JOB_OPTS));
        } catch (e){
            log.error({err: e.message, tp_order: data.id}, 'xeca push enqueue failed');
        }
    });
}

/**
 * Gửi lại thủ công (nút "Gửi lại XECA").
 * Chặng 1 đã xuất kho: CHỈ gửi lại báo xuất kho lần mới nhất (XECA bỏ qua lần đã nhận). Không gửi lại vận đơn: vận đơn đã gửi thì
 * thành transport_request.updated, XECA coi là BTCOM sửa đơn và đưa đơn về "Chờ đối tác xác nhận", gỡ tài xế (LAB 02/11/2026,
 * KV1-261102-00042) — sau khi xuất kho đơn không còn sửa được.
 */
async function resend(db, tpOrderId, opts = {}){
    const link = (await db.pool.query(
        'SELECT k.leg, k.shipped_report_no, k.shipped_lines, o.status AS order_status FROM xeca_link k LEFT JOIN tp_order o ON o.id = k.tp_order WHERE k.tp_order = $1',
        [tpOrderId])).rows[0];
    // Vận đơn đã huỷ (vd YCBS-03 Gói J: tài xế báo không có hàng, BTCOM huỷ): gửi lại LỆNH HUỶ, không gửi báo xuất kho.
    if (link && Number(link.order_status) !== 99 && link.leg === 1 && Number(link.shipped_report_no) > 0 && (link.shipped_lines || []).length){
        await enqueue(db, {kind: 'stock_shipped', tp_order: tpOrderId, report_no: Number(link.shipped_report_no)}, `manual-${Date.now()}`);
        return;
    }
    // opts.reason: "Gửi lại không sửa" sau khi đối tác từ chối (YCBS-03 Gói H) — đi kèm dữ liệu sự kiện updated.
    const job = opts.reason ? {tp_order: tpOrderId, reason: opts.reason} : {tp_order: tpOrderId};
    await db.addJob(db.queue(QUEUE), job, Object.assign({jobId: `xeca-${tpOrderId}-manual-${Date.now()}`}, JOB_OPTS));
}

/**
 * Báo xuất kho / sửa lô (lib/ship-out.js) — gửi ngay, ≤ 60 giây (YCBS-01 §5.3).
 * jobId luôn mới: Bull bỏ qua job trùng jobId còn giữ trong queue, nên lập lại báo cùng report_no sẽ không được gửi
 * (LAB 02/11/2026, KV1-261102-00042). Gửi trùng không hại — XECA bỏ qua lần báo đã nhận.
 */
function enqueue(db, job, tag){
    const id = `xeca-${job.kind}-${job.tp_order}-${tag || `${job.report_no || 0}-${Date.now()}`}`;
    return db.addJob(db.queue(QUEUE), job, Object.assign({jobId: id}, JOB_OPTS));
}

module.exports = {listen, resend, enqueue, errorDetails, QUEUE, JOB_OPTS};
