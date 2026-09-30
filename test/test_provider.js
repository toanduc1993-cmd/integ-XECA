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

    it('should stop retrying when XECA answers Access denied (missing kv_integration)', async () => {
        const p = new Provider(Object.assign({_http: http({status: 200, data: {data: null, error: {code: 'EXECUTE_ERROR', message: 'Access denied!'}}})}, conf));
        await assert.rejects(p.ingest(ENV), e => e.code === 'FORBIDDEN' && e.retryable === false && /kv_integration/.test(e.details[0]));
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
