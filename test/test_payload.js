const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const payload = require('../lib/payload');

const SN = 7;
const row = (over = {}) => Object.assign({id: 11, product_code: 'GAO25', product_name: 'Gạo 25kg', unit_code: 'BAO',
    quantity: 40, qty_base: 40, weight_kg: 1000, status: payload.LINE_STATUS.NEW}, over);

describe('XECA payload — xác định chặng theo kho trung chuyển (ADR XK-0006)', () => {
    const HUBS = [
        {id: 'h1', warehouse: SN, code: 'XECA_SN', name: 'Kho Sao Nghệ', partner: 'Sao Nghệ'},
        {id: 'h2', warehouse: 42, code: 'VM_HUB', name: 'Kho Văn Minh', partner: 'Văn Minh'},
    ];
    it('should detect leg 1 into any hub and leg 2 out of any hub, returning the hub', () => {
        assert.deepEqual(payload.detectLeg({operation: 5, destination: SN, source: 1, code: 'A'}, HUBS), {leg: 1, hub: HUBS[0]});
        assert.deepEqual(payload.detectLeg({operation: 2, source: SN, destination: 3, code: 'B'}, HUBS), {leg: 2, hub: HUBS[0]});
        assert.equal(payload.detectLeg({operation: 5, destination: 42, source: 1, code: 'E'}, HUBS).hub.partner, 'Văn Minh');
    });

    it('should reject documents not touching a hub, and an empty hub list', () => {
        assert.throws(() => payload.detectLeg({operation: 2, source: 1, code: 'C'}, HUBS), e => e.code === 'PAYLOAD_INVALID');
        assert.throws(() => payload.detectLeg({operation: 5, destination: 99, code: 'F'}, HUBS), e => e.code === 'PAYLOAD_INVALID');
        assert.throws(() => payload.detectLeg({operation: 5, destination: SN, code: 'D'}, []), e => /kho trung chuyển/.test(e.details.join()));
    });

    it('should send hub code, partner, address and coordinates to XECA', () => {
        const {hubPayload} = require('../lib/hubs');
        assert.deepEqual(hubPayload({code: 'VM_HUB', name: 'Kho Văn Minh', partner: 'Văn Minh', line1: '12 QL1A', province: 'Thanh Hoá',
            lat: '19.8', lng: '105.77'}), {code: 'VM_HUB', name: 'Kho Văn Minh', partner: 'Văn Minh', address: '12 QL1A, Thanh Hoá', lat: 19.8, lng: 105.77});
        assert.deepEqual(hubPayload({code: 'X', name: 'X', partner: 'P', lat: null, lng: null}), {code: 'X', name: 'X', partner: 'P'});
        const e = payload.buildEnvelope('transport_request.created', {order: {id: 1, code: 'TO.1'}, inv: {id: 2, code: 'TRF.1'}, leg: 1,
            pickup: {name: 'a'}, drop: {name: 'b'}, lines: [], hub: {code: 'VM_HUB', name: 'Kho Văn Minh', partner: 'Văn Minh'}});
        assert.equal(e.payload.hub.code, 'VM_HUB');
    });
});

describe('XECA payload — dòng hàng', () => {
    it('should send one line per inventory line on leg 1 without price or lot', () => {
        const lines = payload.buildLines(1, [row(), row({id: 12, product_code: 'DAU', quantity: 10, qty_base: 120, weight_kg: 120})]);
        assert.deepEqual(lines.map(l => l.source_line_id), ['11', '12']);
        assert.equal(lines[1].qty, 10, 'số lượng theo đơn vị dòng (thùng), không phải đơn vị cơ sở');
        assert.equal(lines[0].lot, undefined);
        assert.ok(lines.every(l => !('price' in l)));
    });

    it('should split leg-2 lines per held lot with lot/expiry and unit conversion', () => {
        const lots = new Map([[11, [
            {line_source: 501, qty_base: 30, batch_id: 9001, expired_date: new Date('2027-01-01T00:00:00+07:00')},
            {line_source: 502, qty_base: 10, batch_id: null, expired_date: null},
        ]]]);
        const lines = payload.buildLines(2, [row({status: payload.LINE_STATUS.PROPOSAL, quantity: 4, qty_base: 40, weight_kg: 1000})], lots);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.qty, l.weight, l.lot, l.expired_date]), [
            ['11:501', 3, 750, '9001', '2027-01-01'],
            ['11:502', 1, 250, '502', undefined],
        ]);
    });

    it('should refuse leg-2 lines that are not held and lines without weight', () => {
        assert.throws(() => payload.buildLines(2, [row()], new Map()), e => /giữ lô/.test(e.details.join()));
        assert.throws(() => payload.buildLines(1, [row({weight_kg: 0})]), e => /khối lượng/.test(e.details.join()));
    });

    it('should parse source_line_id of both legs', () => {
        assert.deepEqual(payload.parseSourceLineId('11:501'), {line: 11, line_source: 501});
        assert.deepEqual(payload.parseSourceLineId('11'), {line: 11, line_source: null});
    });
});

describe('XECA payload — envelope', () => {
    const ctx = {order: {id: 5, code: 'VD5', planned_date: new Date('2026-10-02T00:00:00+07:00')}, inv: {id: 9, code: 'PCK9'},
        leg: 1, ownerCode: 'BTCOM', pickup: {name: 'Kho tổng'}, drop: {name: 'Kho SN'}, lines: [{source_line_id: '11'}]};

    it('should follow the standard event envelope', () => {
        const e = payload.buildEnvelope('transport_request.created', ctx);
        assert.equal(e.version, 'v1');
        assert.equal(e.source, 'lilog-btcom');
        assert.match(e.event_id, /^[0-9a-f-]{36}$/);
        assert.equal(e.payload.source_id, '5');
        assert.equal(e.payload.requested_date, '2026-10-02');
        assert.equal(e.payload.owner_code, 'BTCOM');
    });

    it('should only carry source_id when cancelling', () => {
        const e = payload.buildEnvelope('transport_request.cancelled', Object.assign({reason: 'BTCOM huỷ'}, ctx));
        assert.deepEqual(Object.keys(e.payload).sort(), ['reason', 'source_id']);
    });
});

describe('XECA payload — chủ hàng vận đơn phải khớp phiếu kho', () => {
    const inv = {code: 'TRF.2609.0002', owner: 20};
    const reject = (order, type) => assert.throws(() => payload.checkOwner(order, inv, type),
        e => e.code === 'PAYLOAD_INVALID' && e.retryable === false && /chủ hàng/.test(e.details[0]));

    it('should accept when order owner equals inventory owner', () => {
        assert.doesNotThrow(() => payload.checkOwner({code: 'TO.1', owner: 20}, inv, 'transport_request.created'));
    });

    // Hồi quy TO.2609.0001: vận đơn owner NULL gửi sang XECA được, sự kiện picked_up gửi về thì svc-xeca
    // không tìm thấy vận đơn (tp.order lọc theo chủ hàng) → HTTP 500 sau khi phiếu đã xuất.
    it('should reject created/updated when order has no owner', () => {
        reject({code: 'TO.2609.0001', owner: null}, 'transport_request.created');
        reject({code: 'TO.2609.0001', owner: null}, 'transport_request.updated');
    });

    it('should reject when order owner differs from inventory owner', () => {
        reject({code: 'TO.2', owner: 23}, 'transport_request.created');
    });

    it('should still allow cancelling so XECA stops the job', () => {
        assert.doesNotThrow(() => payload.checkOwner({code: 'TO.3', owner: null}, inv, 'transport_request.cancelled'));
    });
});
