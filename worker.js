/**
 * Worker integ-xeca: nghe tp.order đổi trạng thái -> queue 'xeca-push' (retry, idempotent theo jobId).
 */
const push = require('./lib/push');

const QUEUE = 'xeca-push';
const JOB_OPTS = {attempts: 10, backoff: {type: 'exponential', delay: 60_000}, removeOnComplete: 100, removeOnFail: false};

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
        if (final) log.error({tp_order: job.data.tp_order, err: err.message}, 'xeca push failed permanently');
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

/** Gửi lại thủ công (nút "Gửi lại XECA"). */
function resend(db, tpOrderId){
    return db.addJob(db.queue(QUEUE), {tp_order: tpOrderId}, Object.assign({jobId: `xeca-${tpOrderId}-manual-${Date.now()}`}, JOB_OPTS));
}

module.exports = {listen, resend, QUEUE};
