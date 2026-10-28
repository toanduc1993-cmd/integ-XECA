/**
 * Worker integ-xeca: nghe tp.order đổi trạng thái -> queue 'xeca-push' (retry, idempotent theo jobId).
 */
const push = require('./lib/push');

const QUEUE = 'xeca-push';
// Gửi lại tối đa ≈ 24 giờ (90 s × (2^10 − 1) ≈ 25,6 giờ), hết lượt thì thông báo — YCBS-01 §11.1.
const JOB_OPTS = {attempts: 11, backoff: {type: 'exponential', delay: 90_000}, removeOnComplete: 100, removeOnFail: false};

function listen(db){
    if (!db.redis) return;
    const log = db.app.logger;
    const q = db.queue(QUEUE);
    q.process(async job => push.run(db, job.data));
    q.on('failed', async (job, err) => {
        const max = (job.opts && job.opts.attempts) || JOB_OPTS.attempts;
        // Ghi lỗi NGAY từ lần đầu để màn "Vận đơn gửi XECA" thấy (trước đây chỉ ghi khi hết lượt -> hàng giờ).
        const final = job.attemptsMade >= max;
        const tag = final ? `hết ${max} lần thử` : `lần ${job.attemptsMade}/${max}, sẽ tự thử lại`;
        if (final){
            log.error({tp_order: job.data.tp_order, kind: job.data.kind, err: err.message}, 'xeca push failed permanently');
            await push.notifyError(db, job.data.tp_order, {code: `Hết ${max} lần thử (≈ 24 giờ): ${err.code || err.message}`, details: err.details})
                .catch(() => {});
        }
        await push.saveError(db, job.data.tp_order, Object.assign(new Error(err.message), {
            code: `(${tag}) ${err.code || err.message}`, details: err.details,
        })).catch(() => {});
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

/** Gửi lại thủ công (nút "Gửi lại XECA"). Chặng 1 đã xuất kho: gửi lại cả báo xuất kho lần mới nhất (XECA bỏ qua lần đã nhận). */
async function resend(db, tpOrderId){
    await db.addJob(db.queue(QUEUE), {tp_order: tpOrderId}, Object.assign({jobId: `xeca-${tpOrderId}-manual-${Date.now()}`}, JOB_OPTS));
    const link = (await db.pool.query('SELECT leg, shipped_report_no FROM xeca_link WHERE tp_order = $1', [tpOrderId])).rows[0];
    if (link && link.leg === 1 && Number(link.shipped_report_no) > 0){
        await enqueue(db, {kind: 'stock_shipped', tp_order: tpOrderId, report_no: Number(link.shipped_report_no)}, `manual-${Date.now()}`);
    }
}

/** Báo xuất kho / sửa lô (lib/ship-out.js) — gửi ngay, ≤ 60 giây (YCBS-01 §5.3). */
function enqueue(db, job, tag){
    const id = `xeca-${job.kind}-${job.tp_order}-${tag || job.report_no || Date.now()}`;
    return db.addJob(db.queue(QUEUE), job, Object.assign({jobId: id}, JOB_OPTS));
}

module.exports = {listen, resend, enqueue, QUEUE, JOB_OPTS};
