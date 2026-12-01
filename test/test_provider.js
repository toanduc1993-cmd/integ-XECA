const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const Provider = require('../providers/xeca-khovan');
const push = require('../lib/push');

const conf = {baseUrl: 'https://xeca.test/', username: 'svc', password: 'pw', webhookToken: 'tok-123'};
const ENV = {event_id: '5b1f0c7e-8d8e-4a53-9c1e-2f6a3b9d0a11', event_type: 'transport_request.created', payload: {}};
const http = resp => ({calls: [], async post(url, body, opts){ this.calls.push({url, body, opts}); return resp; }});

describe('Provider xeca-khovan', () => {
    it('should POST [envelope] with basic auth and Idempotency-Key', async () => {
        const h = http({status: 200, data: {data: {request_id: 'r1', code: 'KV1-1', status: 'waiting_confirm'}}});
        const p = new Provider(Object.assign({_http: h}, conf));
        const r = await p.ingest(ENV);
        assert.equal(r.code, 'KV1-1');
        assert.equal(h.calls[0].url, 'https://xeca.test/api/v2/kv.request/ingest');
        assert.deepEqual(h.calls[0].body, [ENV]);
        assert.deepEqual(h.calls[0].opts.auth, {username: 'svc', password: 'pw'});
        assert.equal(h.calls[0].opts.headers['Idempotency-Key'], ENV.event_id);
    });

    it('should mark XECA business errors as non-retryable', async () => {
        const p = new Provider(Object.assign({_http: http({status: 200, data: {data: null, error: {code: 'EXECUTE_ERROR', message: 'LOCKED', details: ['đã nhận hàng']}}})}, conf));
        await assert.rejects(p.ingest(ENV), e => e.code === 'LOCKED' && e.retryable === false && e.details[0] === 'đã nhận hàng');
    });

    it('should stop retrying when XECA answers Access denied (missing kv_b01_ingest)', async () => {
        const p = new Provider(Object.assign({_http: http({status: 200, data: {data: null, error: {code: 'EXECUTE_ERROR', message: 'Access denied!'}}})}, conf));
        await assert.rejects(p.ingest(ENV), e => e.code === 'FORBIDDEN' && e.retryable === false && /kv_b01_ingest/.test(e.details[0]) && /XECA - Lilog BTCOM/.test(e.details[0]));
    });

    it('should keep 5xx retryable and 401 non-retryable', async () => {
        await assert.rejects(new Provider(Object.assign({_http: http({status: 503})}, conf)).ingest(ENV), e => e.retryable !== false);
        await assert.rejects(new Provider(Object.assign({_http: http({status: 401})}, conf)).ingest(ENV), e => e.code === 'UNAUTHORIZED' && e.retryable === false);
    });

    it('should refuse to send when not configured', async () => {
        await assert.rejects(new Provider({}).ingest(ENV), e => e.code === 'PROVIDER_NOT_CONFIGURED');
    });

    it('should verify webhook token strictly', () => {
        const p = new Provider(conf);
        assert.equal(p.check_webhook_token('tok-123'), true);
        assert.equal(p.check_webhook_token('tok-124'), false);
        assert.equal(p.check_webhook_token(''), false);
        assert.equal(new Provider(Object.assign({}, conf, {webhookToken: ''})).check_webhook_token(''), false);
    });
});

describe('Push — chọn sự kiện theo trạng thái vận đơn', () => {
    it('should send created on first READY, updated on later READY, cancelled only if already sent', () => {
        assert.equal(push.eventFor(20, null), 'transport_request.created');
        assert.equal(push.eventFor(20, {xeca_request_id: 'x'}), 'transport_request.updated');
        assert.equal(push.eventFor(99, null), null);
        assert.equal(push.eventFor(99, {xeca_request_id: 'x'}), 'transport_request.cancelled');
        assert.equal(push.eventFor(30, {xeca_request_id: 'x'}), null);
    });
});

describe('Provider xeca-khovan — YCBS-01', () => {
    it('should call kv.request/tokhai with a 30 s timeout and return the file', async () => {
        const h = http({status: 200, data: {data: {no: 'TK-KV1-1', status: 'issued', file: {base64: 'JVBE', sha256: 'x'}}}});
        const p = new Provider(Object.assign({_http: h}, conf));
        const r = await p.tokhai({source_id: '5', printed_by: 'thukho'});
        assert.equal(r.no, 'TK-KV1-1');
        assert.equal(h.calls[0].url, 'https://xeca.test/api/v2/kv.request/tokhai');
        assert.deepEqual(h.calls[0].body, [{source_system: 'lilog-btcom', source_id: '5', printed_by: 'thukho'}]);
        assert.equal(h.calls[0].opts.timeout, 30000);
    });

    it('should treat CONFLICT and WAITING_SOURCE as business errors', async () => {
        for (const code of ['CONFLICT', 'WAITING_SOURCE']){
            const p = new Provider(Object.assign({_http: http({status: 200, data: {data: null, error: {message: code, details: ['x']}}})}, conf));
            await assert.rejects(p.ingest(ENV), e => e.code === code && e.retryable === false);
        }
    });
});

describe('Push — báo xuất kho / sửa lô (L3, L4)', () => {
    function db(link){
        const calls = [];
        return {calls, pool: {query: async (sql, params) => {
            calls.push({sql: sql.trim(), params});
            if (sql.includes('FROM xeca_link')) return {rowCount: 1, rows: [link]};
            if (sql.includes('FROM tp_order')) return {rowCount: 1, rows: [{id: 5, code: 'TO.5'}]};
            if (sql.includes('FROM wh_inventory')) return {rowCount: 1, rows: [{id: 9, code: 'TRF.9'}]};
            return {rowCount: 0, rows: []};
        }}};
    }
    const link = {tp_order: 5, inventory: 9, leg: 1, xeca_request_id: 'r1', shipped_report_no: 2,
        shipped_lines: [{source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 7}], last_shipped_at: '2026-10-28T01:00:00Z'};

    it('should send the latest report stored on the link', async () => {
        const sent = [];
        const d = db(link);
        const r = await push.run(d, {kind: 'stock_shipped', tp_order: 5, report_no: 1}, {provider: {ingest: async e => { sent.push(e); return {status: 'hn_accepted'}; }}});
        assert.equal(r.sent, 'transport_request.stock_shipped');
        assert.equal(sent[0].payload.report_no, 2, 'job cũ vẫn gửi lần báo mới nhất');
        assert.deepEqual(sent[0].payload.lines, [{source_line_id: '11', lot: 'A', expired_date: '2027-01-01', qty: 7}]);
    });

    it('should record a business refusal without retrying', async () => {
        const d = db(link);
        const err = Object.assign(new Error('LOCKED'), {code: 'LOCKED', details: ['đã nhận hàng'], retryable: false});
        const r = await push.run(d, {kind: 'lot_updated', tp_order: 5, lines: []}, {provider: {ingest: async () => { throw err; }}});
        assert.deepEqual(r, {failed: 'LOCKED'});
        const saved = d.calls.find(c => c.sql.startsWith('INSERT INTO xeca_link'));
        assert.match(saved.params[1], /^SỬA LÔ: LOCKED \| đã nhận hàng/);
    });

    // YCBS-03 Gói H (bước 4.3): Lilog đã xuất kho, XECA từ chối báo (vd LOCKED — xuất trước khi tài xế XECA nhận việc) -> cảnh báo lệch kho.
    it('should keep the refusal of a stock report in ship_report_error, and clear it once XECA takes the report', async () => {
        const d = db(link);
        const err = Object.assign(new Error('LOCKED'), {code: 'LOCKED', details: ['Yêu cầu đang ở trạng thái scheduled'], retryable: false});
        await push.run(d, {kind: 'stock_shipped', tp_order: 5}, {provider: {ingest: async () => { throw err; }}});
        const flag = d.calls.find(c => c.sql.startsWith('UPDATE xeca_link SET ship_report_error'));
        assert.deepEqual(flag.params, [5, 'LOCKED | Yêu cầu đang ở trạng thái scheduled']);
        const lot = db(link);
        await push.run(lot, {kind: 'lot_updated', tp_order: 5, lines: []}, {provider: {ingest: async () => { throw err; }}});
        assert.ok(!lot.calls.some(c => /ship_report_error = \$2/.test(c.sql)), 'sửa lô không phải báo xuất kho');

        const ok = db(Object.assign({}, link, {ship_report_error: 'LOCKED'}));
        await push.run(ok, {kind: 'stock_shipped', tp_order: 5}, {provider: {ingest: async () => ({status: 'hn_accepted'})}});
        const clear = ok.calls.find(c => /SET last_event_id = \$2/.test(c.sql));
        assert.match(clear.sql, /ship_report_error = CASE WHEN \$3 THEN NULL ELSE ship_report_error END/);
        assert.equal(clear.params[2], true);
    });

    it('should forget the accepting XECA driver when the order is sent again (update) or cancelled', async () => {
        const run = async (status, hasLink) => {
            const calls = [];
            const d = {pool: {query: async (sql, params) => {
                calls.push({sql, params});
                if (sql.includes('FROM tp_order o LEFT JOIN tp_carrier')) return {rows: [{id: 5, status, provider: 'xeca'}]};
                if (sql.includes('SELECT * FROM xeca_link')) return {rows: hasLink ? [{tp_order: 5, xeca_request_id: 'r1'}] : []};
                return {rows: []};
            }}};
            const payload = require('../lib/payload');
            const orig = payload.load;
            payload.load = async (db, id, type) => ({envelope: {event_id: 'e1', event_type: type}, inv: {id: 9}, leg: 1});
            try {
                await push.run(d, {tp_order: 5}, {provider: {ingest: async () => ({request_id: 'r1', code: 'KV1-1', status: 'waiting_confirm'})}});
            } finally {
                payload.load = orig;
            }
            return calls.find(c => c.sql.trim().startsWith('INSERT INTO xeca_link'));
        };
        const upd = await run(20, true);
        assert.match(upd.sql, /driver_accepted_at = CASE WHEN \$8 THEN NULL ELSE xeca_link.driver_accepted_at END/);
        assert.equal(upd.params[7], true, 'gửi sửa');
        assert.equal((await run(99, true)).params[7], true, 'huỷ');
        assert.equal((await run(20, false)).params[7], false, 'gửi lần đầu');
    });

    it('should throw network errors so Bull retries', async () => {
        const d = db(link);
        await assert.rejects(push.run(d, {kind: 'stock_shipped', tp_order: 5}, {provider: {ingest: async () => { throw new Error('XECA HTTP 502'); }}}),
            /502/);
    });
});

describe('Provider xeca-khovan — nút Test (SPEC-ycbs01 §13)', () => {
    const tester = (health, meResp) => ({calls: [],
        async get(url){ this.calls.push({url}); return {status: health, data: 'ok'}; },
        async post(url, body){ this.calls.push({url, body}); return meResp; }});

    it('should log in as the service account and check kv_b01_ingest', async () => {
        const h = tester(200, {status: 200, data: {data: {username: 'lilog', can_ingest: true}}});
        const r = await new Provider(Object.assign({_http: h}, conf)).test();
        assert.match(r.message, /^Ok — đăng nhập XECA bằng lilog/);
        assert.deepEqual(h.calls[1], {url: 'https://xeca.test/api/v2/kv.request/me', body: []});
    });

    it('should fail when the password is wrong or the permission is missing', async () => {
        await assert.rejects(new Provider(Object.assign({_http: tester(200, {status: 401, data: {}})}, conf)).test(), /tài khoản dịch vụ lỗi: UNAUTHORIZED/);
        await assert.rejects(new Provider(Object.assign({_http: tester(200, {status: 200, data: {data: {username: 'lilog', can_ingest: false}}})}, conf)).test(),
            /chưa có quyền "kv_b01_ingest"/);
        await assert.rejects(new Provider(Object.assign({_http: tester(502)}, conf)).test(), /HTTP 502/);
    });
});
