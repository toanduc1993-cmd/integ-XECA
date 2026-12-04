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

    it('should resend the cancellation, not the stock report, once the Lilog order is cancelled (YCBS-03 Gói J)', async () => {
        const db = fakeDb({leg: 1, shipped_report_no: 2, shipped_lines: [{source_line_id: '11', lot: 'A', qty: 0}], order_status: 99});
        await resend(db, 5);
        assert.deepEqual(db.added.map(a => a.data), [{tp_order: 5}]);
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

describe('YCBS-03 Gói H — báo xuất kho chưa tới XECA thì cảnh báo lệch kho', () => {
    it('should flag ship_report_error when a stock report job fails, not for other jobs', async () => {
        const {listen} = require('../worker');
        const run = async data => {
            const calls = [];
            let failed;
            const db = {redis: {}, app: {logger: {error(){}}}, on(){},
                queue: () => ({process(){}, on(ev, fn){ if (ev === 'failed') failed = fn; }}),
                pool: {query: async (sql, params) => { calls.push({sql, params}); return {rows: []}; }}};
            listen(db);
            await failed({data, attemptsMade: 1, opts: {attempts: 11}}, Object.assign(new Error('XECA HTTP 502'), {code: 'XECA HTTP 502'}));
            return calls.filter(c => /ship_report_error = \$2/.test(c.sql));
        };
        const flagged = await run({kind: 'stock_shipped', tp_order: 5, report_no: 1});
        assert.equal(flagged.length, 1);
        assert.match(flagged[0].params[1], /^\(lần 1\/11, sẽ tự thử lại\) XECA HTTP 502/);
        assert.equal((await run({tp_order: 5})).length, 0);
    });
});

/**
 * Lỗi kiểm thử lab 03/12/2026 số 7 — soát tự gửi lại sau lỗi: giữ câu lỗi gốc; gửi được thì xoá lỗi và cập nhật trạng thái; lý do
 * "Gửi lại không sửa" đi theo mọi lần tự gửi lại; sự kiện XECA gửi lại sau lỗi xử lý xong thì sạch lỗi, trạng thái mới.
 */
describe('Lỗi lab 03/12 số 7 — tự gửi lại sau lỗi', () => {
    const push = require('../lib/push');
    const payload = require('../lib/payload');
    const {listen, errorDetails} = require('../worker');

    function bull(){
        const calls = [];
        let failed;
        const db = {redis: {}, app: {logger: {error(){}}}, on(){},
            queue: () => ({process(){}, on(ev, fn){ if (ev === 'failed') failed = fn; }}),
            getModel: () => ({users: async () => [], write: async () => {}}),
            pool: {query: async (sql, params) => { calls.push({sql: sql.trim(), params}); return {rowCount: 0, rows: []}; }}};
        listen(db);
        return {calls, fail: (data, n, err) => failed({data, attemptsMade: n, opts: {attempts: 11}}, err)};
    }

    it('should keep the original network message next to the short code, every attempt and at the end', async () => {
        const err = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), {code: 'ECONNREFUSED'});
        assert.deepEqual(errorDetails(err), ['connect ECONNREFUSED 10.0.0.5:443']);
        assert.equal(errorDetails(new Error('XECA HTTP 502')), undefined, 'không có mã: câu lỗi đã là mã');
        assert.deepEqual(errorDetails(Object.assign(new Error('x'), {code: 'C', details: ['d1']})), ['d1']);
        const b = bull();
        await b.fail({tp_order: 5}, 1, err);
        await b.fail({tp_order: 5}, 11, err);
        const saved = b.calls.filter(c => c.sql.startsWith('INSERT INTO xeca_link')).map(c => c.params[1]);
        assert.deepEqual(saved, ['(lần 1/11, sẽ tự thử lại) ECONNREFUSED | connect ECONNREFUSED 10.0.0.5:443',
            '(hết 11 lần thử) ECONNREFUSED | connect ECONNREFUSED 10.0.0.5:443']);
    });

    it('should clear the error and take the XECA status when a retried order send succeeds', async () => {
        const calls = [];
        const d = {pool: {query: async (sql, params) => {
            calls.push({sql: sql.trim(), params});
            if (sql.includes('FROM tp_order o LEFT JOIN tp_carrier')) return {rows: [{id: 5, status: 20, provider: 'xeca'}]};
            if (sql.includes('SELECT * FROM xeca_link')) return {rows: [{tp_order: 5, xeca_request_id: null, last_error: '(lần 2/11, sẽ tự thử lại) XECA HTTP 502'}]};
            return {rows: []};
        }}};
        const orig = payload.load;
        const reasons = [];
        payload.load = async (db, id, type, opts) => { reasons.push(opts.reason); return {envelope: {event_id: 'e1', event_type: type}, inv: {id: 9}, leg: 1}; };
        try {
            let n = 0;
            const provider = {ingest: async () => { if (++n < 3) throw new Error('XECA HTTP 502'); return {request_id: 'r1', code: 'KV1-1', status: 'waiting_confirm'}; }};
            const job = {tp_order: 5, reason: 'Đã thống nhất lại'};
            await assert.rejects(push.run(d, job, {provider}), /502/);
            await assert.rejects(push.run(d, job, {provider}), /502/);
            const r = await push.run(d, job, {provider});
            assert.equal(r.status, 'waiting_confirm');
            assert.deepEqual(reasons, ['Đã thống nhất lại', 'Đã thống nhất lại', 'Đã thống nhất lại'], 'lý do đi theo mọi lần gửi lại');
            const ok = calls.filter(c => c.sql.startsWith('INSERT INTO xeca_link')).pop();
            assert.match(ok.sql, /last_error = NULL/);
            assert.deepEqual(ok.params.slice(3, 6), ['r1', 'KV1-1', 'waiting_confirm']);
        } finally {
            payload.load = orig;
        }
    });

    it('should clear the error once a retried "không đồng ý báo thiếu" reaches XECA', async () => {
        const calls = [];
        const d = {pool: {query: async (sql, params) => {
            calls.push({sql: sql.trim(), params});
            if (sql.includes('FROM tp_order')) return {rows: [{id: 5, code: 'VD5'}]};
            return {rows: []};
        }}};
        let n = 0;
        const provider = {ingest: async () => { if (++n === 1) throw new Error('XECA HTTP 503'); return {ok: true}; }};
        const job = {kind: 'shortage_declined', tp_order: 5, report_no: 1, reason: 'Đếm nhầm', by: 'thukho.hn'};
        await assert.rejects(push.run(d, job, {provider}), /503/);
        assert.ok(!calls.some(c => /last_error = NULL/.test(c.sql)), 'lỗi: chưa xoá');
        await push.run(d, job, {provider});
        const clear = calls.find(c => /^UPDATE xeca_link SET last_error = NULL/.test(c.sql));
        assert.deepEqual(clear.params, [5]);
    });

    it('should mark a re-sent XECA event done, take its status and clear the error after it failed once', async () => {
        const {handleEvent, Handler} = require('../lib/handlers');
        const st = {inbox: {}, link: {tp_order: 5, last_seq: 3, xeca_status: 'hn_accepted', last_error: null, reject_reason: 'Lý do cũ'}};
        const db = {pool: {query: async (sql, p) => {
            const s = sql.replace(/\s+/g, ' ').trim();
            if (s.startsWith('SELECT status FROM xeca_event_inbox')) return st.inbox[p[0]] ? {rowCount: 1, rows: [{status: st.inbox[p[0]]}]} : {rowCount: 0, rows: []};
            if (s.startsWith('SELECT * FROM xeca_link')) return {rowCount: 1, rows: [Object.assign({}, st.link)]};
            if (s.startsWith('INSERT INTO xeca_event_inbox')){ st.inbox[p[0]] = 'processing'; return {rows: []}; }
            if (s.startsWith("UPDATE xeca_event_inbox SET status = 'failed'")){ st.inbox[p[0]] = 'failed'; return {rows: []}; }
            if (s.startsWith("UPDATE xeca_event_inbox SET status = 'done'")){ st.inbox[p[0]] = 'done'; return {rows: []}; }
            if (s.startsWith('UPDATE xeca_link SET last_error = $2')){ st.link.last_error = p[1]; return {rows: []}; }
            if (s.startsWith('UPDATE xeca_link SET last_seq')){
                Object.assign(st.link, {last_seq: Math.max(st.link.last_seq, p[1]), xeca_status: p[2] || st.link.xeca_status, last_error: null,
                    reject_reason: p[4] ? p[6] : st.link.reject_reason});
                return {rows: []};
            }
            throw new Error('SQL lạ: ' + s.slice(0, 60));
        }}};
        let n = 0;
        const orig = {init: Handler.prototype.init, preflight: Handler.prototype.preflight, picked_up: Handler.prototype.picked_up};
        Handler.prototype.init = async function(){ return this; };
        Handler.prototype.preflight = async () => {};
        Handler.prototype.picked_up = async () => { if (++n === 1) throw Object.assign(new Error('NOT_SHIPPED'), {code: 'NOT_SHIPPED', details: ['chưa xuất kho']}); };
        try {
            const env = {event_id: '00000000-0000-4000-8000-000000000071', event_type: 'transport_request.picked_up', source: 'xeca-khovan',
                version: 'v1', timestamp: '2026-12-04T03:00:00.000Z', payload: {source_id: '5', seq: 4, leg: 1, step: 7, status: 'picked_up'}};
            await assert.rejects(handleEvent(db, env), /NOT_SHIPPED/);
            assert.equal(st.inbox[env.event_id], 'failed');
            assert.match(st.link.last_error, /^transport_request\.picked_up: NOT_SHIPPED \| chưa xuất kho/);
            assert.equal(st.link.xeca_status, 'hn_accepted', 'lỗi: chưa đổi trạng thái');
            assert.deepEqual(await handleEvent(db, env), {status: 'done'});
            assert.equal(st.inbox[env.event_id], 'done');
            assert.deepEqual([st.link.xeca_status, st.link.last_error, st.link.last_seq, st.link.reject_reason], ['picked_up', null, 4, 'Lý do cũ']);
        } finally {
            Object.assign(Handler.prototype, orig);
        }
    });
});
