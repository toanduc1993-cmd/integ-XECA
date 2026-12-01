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
            // Cột DATE được pg đọc thành nửa đêm giờ của tiến trình — dựng đúng như vậy để bài không phụ thuộc múi giờ.
            {line_source: 501, qty_base: 30, batch_id: 9001, expired_date: new Date(2027, 0, 1)},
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
    // planned_date là cột DATE: pg trả nửa đêm giờ của tiến trình (không ghi cứng +07:00 — bài chạy đúng ở mọi múi giờ).
    const ctx = {order: {id: 5, code: 'VD5', planned_date: new Date(2026, 9, 2)}, inv: {id: 9, code: 'PCK9'},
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

describe('XECA payload — YCBS-01 (SPEC-ycbs01 §11.2 L1)', () => {
    it('should send unit_weight per line unit on leg 1', () => {
        const [l] = payload.buildLines(1, [row({quantity: 10, qty_base: 120, weight_kg: 120})]);
        assert.equal(l.unit_weight, 12, '1 thùng = 12 đơn vị cơ bản × 1 kg');
        assert.equal(l.weight, 120);
    });

    it('should send unit_price, pack_size and unit_weight per lot on leg 2, in the unit of the line', () => {
        const lots = new Map([[11, [{line_source: 901, qty_base: 24, batch_id: 7, expired_date: '2027-01-01'}]]]);
        const [l] = payload.buildLines(2, [row({status: payload.LINE_STATUS.PROPOSAL, quantity: 24, qty_base: 24, weight_kg: 12,
            items_per_box: 12, price: 15000})], lots);
        assert.deepEqual([l.qty, l.unit_weight, l.unit_price, l.pack_size, l.lot], [24, 0.5, 15000, 12, '7']);
        const [box] = payload.buildLines(2, [row({status: payload.LINE_STATUS.PROPOSAL, quantity: 2, qty_base: 24, weight_kg: 12,
            items_per_box: 12, price: 15000})], lots);
        assert.deepEqual([box.qty, box.unit_weight, box.unit_price, box.pack_size], [2, 6, 180000, 1], 'dòng theo thùng: giá và quy cách đổi theo thùng');
        const [noPack] = payload.buildLines(2, [row({status: payload.LINE_STATUS.PROPOSAL, quantity: 24, qty_base: 24, items_per_box: 0})], lots);
        assert.equal(noPack.pack_size, null, 'quy cách 0 -> null, XECA chặn in phiếu PX');
    });

    it('should send group_code and receiver on leg 1, v4_order_code on leg 2', () => {
        const ctx = {order: {id: 1, code: 'TO.1'}, pickup: {name: 'a'}, drop: {name: 'b'}, lines: []};
        const e1 = payload.buildEnvelope('transport_request.created', Object.assign({inv: {id: 2, code: 'TRF.1'}, leg: 1,
            link: {group_code: 'G-01', receiver: {name: 'Anh Nam', phone: '0912345678', time: null, note: ''}}}, ctx));
        assert.equal(e1.payload.group_code, 'G-01');
        assert.deepEqual(e1.payload.receiver, {name: 'Anh Nam', phone: '0912345678'});
        const e2 = payload.buildEnvelope('transport_request.created', Object.assign({inv: {id: 3, code: 'OUT.1', reference: 'V4-123'}, leg: 2,
            link: {group_code: 'G-01'}}, ctx));
        assert.equal(e2.payload.v4_order_code, 'V4-123');
        assert.equal(e2.payload.group_code, undefined);
        assert.equal(payload.v4Code({reference: 'XECA-REQ-abc'}), undefined, 'phiếu do màn XECA cũ tạo');
    });

    it('should build stock_shipped and lot_updated envelopes', () => {
        const s = payload.stockShippedEnvelope({id: 5}, {code: 'TRF.9'}, 2, [{source_line_id: 11, lot: 7, expired_date: null, qty: 3.0004}], '2026-10-28T01:00:00Z');
        assert.equal(s.event_type, 'transport_request.stock_shipped');
        assert.deepEqual(s.payload, {source_id: '5', inventory_code: 'TRF.9', report_no: 2, shipped_at: '2026-10-28T01:00:00.000Z',
            lines: [{source_line_id: '11', lot: '7', expired_date: null, qty: 3}]});
        const u = payload.lotUpdatedEnvelope({id: 5}, [{source_line_id: '11', old_lot: null, lot: 'A', expired_date: '2027-01-01'}]);
        assert.deepEqual(u.payload.lines, [{source_line_id: '11', old_lot: '', lot: 'A', expired_date: '2027-01-01'}]);
    });
});

describe('dropContact (chặng 2 — người nhận tại bưu điện cho phiếu PX)', () => {
    const {dropContact} = require('../lib/payload');
    // Lỗi LAB 03/11/2026 (KV2-261103-00044): Lilog không gửi contact -> XECA chặn in PX "Thiếu người nhận / số điện thoại".
    it('should join receiver name and phone from the order', () => {
        assert.equal(dropContact({receiver_name: ' Chị Lan ', receiver_phone: '0912345678'}), 'Chị Lan · 0912345678');
        assert.equal(dropContact({receiver_name: 'Chị Lan'}), 'Chị Lan');
    });
    it('should return undefined when the order has no receiver', () => {
        assert.equal(dropContact({receiver_name: '', receiver_phone: null}), undefined);
    });
});
