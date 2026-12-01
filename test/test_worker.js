const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {enqueue, resend, JOB_OPTS} = require('../worker');

function fakeDb(link){
    const added = [];
    return {
        added,
        pool: {query: async () => ({rows: link ? [link] : []})},
        queue: name => ({name}),
        addJob: async (q, data, opts) => { added.push({queue: q.name, data, opts}); },
    };
}

describe('Worker integ-xeca enqueue', () => {
    // Lỗi LAB 02/11/2026 (KV1-261102-00042): lập lại báo xuất kho lần 1 dùng lại jobId cũ -> Bull bỏ qua, không gửi XECA.
    it('should give a new jobId when the same report is enqueued again', async () => {
        const db = fakeDb();
        const job = {kind: 'stock_shipped', tp_order: 5, report_no: 1};
        await enqueue(db, job);
        await new Promise(r => setTimeout(r, 2));
        await enqueue(db, job);
        assert.equal(db.added.length, 2);
        assert.notEqual(db.added[0].opts.jobId, db.added[1].opts.jobId);
        assert.match(db.added[0].opts.jobId, /^xeca-stock_shipped-5-1-\d+$/);
        assert.equal(db.added[0].queue, 'xeca-push');
        assert.equal(db.added[0].opts.attempts, JOB_OPTS.attempts);
    });

    it('should use the explicit tag when given', async () => {
        const db = fakeDb();
        await enqueue(db, {kind: 'stock_shipped', tp_order: 5, report_no: 2}, 'manual-1');
        assert.equal(db.added[0].opts.jobId, 'xeca-stock_shipped-5-manual-1');
    });
});

describe('Worker integ-xeca resend ("Gửi lại")', () => {
    // Lỗi LAB 02/11/2026: "Gửi lại" sau xuất kho gửi cả transport_request.updated -> XECA đưa đơn về "Chờ đối tác xác nhận".
    it('should resend only the latest stock report when leg 1 has been shipped', async () => {
        const db = fakeDb({leg: 1, shipped_report_no: 2, shipped_lines: [{source_line_id: '11', lot: 'A', qty: 10}]});
        await resend(db, 5);
        assert.equal(db.added.length, 1);
        assert.deepEqual(db.added[0].data, {kind: 'stock_shipped', tp_order: 5, report_no: 2});
    });

    it('should resend the order when not shipped yet or the last report had no lines', async () => {
        for (const link of [null, {leg: 1, shipped_report_no: 0}, {leg: 1, shipped_report_no: 1, shipped_lines: []}, {leg: 2, shipped_report_no: 0}]){
            const db = fakeDb(link);
            await resend(db, 5);
            assert.deepEqual(db.added.map(a => a.data), [{tp_order: 5}]);
        }
    });
});

describe('YCBS-03 Gói H — "Gửi lại không sửa" mang lý do', () => {
    it('should put the reason on the job, and the update envelope carries it', async () => {
        const db = fakeDb({leg: 2, shipped_report_no: 0});
        await resend(db, 5, {reason: 'Đã thống nhất lại'});
        assert.deepEqual(db.added[0].data, {tp_order: 5, reason: 'Đã thống nhất lại'});
        const payload = require('../lib/payload');
        const e = payload.buildEnvelope('transport_request.updated', {order: {id: 5, code: 'VD5'}, inv: {id: 9, code: 'XK9'}, leg: 2,
            ownerCode: 'BTCOM', pickup: {name: 'Kho SN'}, drop: {name: 'BĐ'}, lines: [], reason: 'Đã thống nhất lại'});
        assert.equal(e.payload.reason, 'Đã thống nhất lại');
    });
});
