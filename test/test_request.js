const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/request');
const C = require('../lib/create-request');

const REF = '9b2f6c1e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';
const HUB = '6f1c2d3e-4a5b-4c6d-8e7f-901234567890';
const base = (over = {}) => Object.assign({leg: 1, owner: 20, hub: HUB, source: 2, planned_date: '2026-10-01', receiver_name: 'Kho SN',
    receiver_phone: '0912345678', client_ref: REF, lines: [{product: 51842, unit: 124, quantity: 11}]}, over);
const invalid = fn => assert.throws(fn, e => e instanceof R.RequestError && e.code === 'XECA_REQUEST_INVALID');

describe('Tạo yêu cầu XECA — kiểm tra input', () => {
    it('should accept a valid leg 1 request', () => {
        assert.equal(R.checkInput(base()).leg, 1);
    });

    it('should reject missing source (leg 1) / customer (leg 2) and lots on leg 1', () => {
        invalid(() => R.checkInput(base({source: undefined})));
        invalid(() => R.checkInput(base({leg: 2, source: undefined})));
        invalid(() => R.checkInput(base({lines: [{product: 1, unit: 1, quantity: 1, lots: [{source_line: 5, qty: 1}]}]})));
    });

    it('should reject unknown fields, bad phone, duplicate product, zero quantity', () => {
        invalid(() => R.checkInput(Object.assign(base(), {status: 20})));
        invalid(() => R.checkInput(base({receiver_phone: 'abc'})));
        invalid(() => R.checkInput(base({lines: [{product: 1, unit: 1, quantity: 1}, {product: 1, unit: 2, quantity: 2}]})));
        invalid(() => R.checkInput(base({lines: [{product: 1, unit: 1, quantity: 0}]})));
    });
});

describe('Tạo yêu cầu XECA — lô chặng 2', () => {
    const stock = [{id: 101, location: 7, qty_instock: 5}, {id: 102, location: 8, qty_instock: 10}, {id: 103, location: 7, qty_instock: 4}];

    it('should suggest FEFO in stock order and fail when short', () => {
        assert.deepEqual(R.suggestFefo(12, stock), [{source_line: 101, qty: 5}, {source_line: 102, qty: 7}]);
        invalid(() => R.suggestFefo(20, stock));
    });

    it('should group chosen lots by location (1 inventory line per location)', () => {
        const g = R.groupLotsByLocation(9, [{source_line: 101, qty: 5}, {source_line: 103, qty: 2}, {source_line: 102, qty: 2}],
            new Map(stock.map(s => [s.id, s])));
        assert.deepEqual(g, [
            {location: 7, qty: 7, allocated: [{id: 101, qty_select: 5}, {id: 103, qty_select: 2}]},
            {location: 8, qty: 2, allocated: [{id: 102, qty_select: 2}]},
        ]);
    });

    it('should reject lots not in owner stock, over stock, or not summing to quantity', () => {
        const m = new Map(stock.map(s => [s.id, s]));
        invalid(() => R.groupLotsByLocation(1, [{source_line: 999, qty: 1}], m));
        invalid(() => R.groupLotsByLocation(6, [{source_line: 101, qty: 6}], m));
        invalid(() => R.groupLotsByLocation(9, [{source_line: 102, qty: 8}], m));
    });
});

describe('Tạo yêu cầu XECA — dựng phiếu và vận đơn', () => {
    it('should build leg 1 INTERNAL transfer with idempotency reference', () => {
        const inv = R.buildInventory({leg: 1, owner: 20, source: 2, destination: 173, planned_date: '2026-10-01', client_ref: REF,
            lines: [{product: 51842, unit: 124, quantity: 11, price: 81000}]});
        assert.equal(inv.operation, 5);
        assert.equal(inv.type, 50);
        assert.equal(inv.reference, R.REF_PREFIX + REF);
        assert.deepEqual(inv.lines, [{product: 51842, unit: 124, quantity: 11, price: 81000}]);
        assert.deepEqual(inv.meta.xeca.plan, [null]);
    });

    it('should build leg 2 SHIP with one line per location and a hold plan', () => {
        const inv = R.buildInventory({leg: 2, owner: 20, source: 173, destination: 1, planned_date: '2026-10-01', client_ref: REF,
            buyer: {customer: 24304, shipto: 17161, name: 'Test', phone: '0912345678'},
            lines: [{product: 5, unit: 1, price: 0, groups: [{location: 7, qty: 7, allocated: [{id: 101, qty_select: 7}]},
                {location: 8, qty: 2, allocated: [{id: 102, qty_select: 2}]}]}]});
        assert.equal(inv.operation, 2);
        assert.equal(inv.type, 20);
        assert.equal(inv.buyer.customer, 24304);
        assert.deepEqual(inv.lines.map(l => [l.quantity, l.loc_from]), [[7, 7], [2, 8]]);
        assert.deepEqual(inv.meta.xeca.plan.map(p => p.loc_from), [7, 8]);
    });

    // Hồi quy TO.2609.0001: vận đơn phải có chủ hàng = chủ hàng phiếu, mỗi dòng gắn đúng dòng phiếu.
    it('should build the order with the inventory owner and 1:1 wh_sources', () => {
        const o = R.buildOrder({owner: 20, carrier: 13, pickup: 174, drop_point: 17164, receiver_name: 'Kho SN',
            receiver_phone: '0912345678', planned_date: '2026-10-01', client_ref: REF},
        [{id: 1092157, product: 51842, quantity: '11', price: '81000'}], new Map([[51842, {name: 'Dầu ăn', code: 'DAUAN1012'}]]));
        assert.equal(o.owner, 20);
        assert.equal(o.carrier, 13);
        assert.equal(o.is_cod, false, 'tp.order.is_cod bắt buộc');
        assert.deepEqual(o.lines, [{product: 'Dầu ăn', product_code: 'DAUAN1012', quantity: 11, price: 81000,
            wh_sources: [{id: 1092157, quantity: 11}]}]);
    });

    it('should hold only NEW lines that have a plan (retry-safe)', () => {
        const plan = [{loc_from: 7, allocated: [{id: 101, qty_select: 7}]}, {loc_from: 8, allocated: [{id: 102, qty_select: 2}]}];
        const lines = [{id: 1, unit: 1, quantity: '7', status: 9}, {id: 2, unit: 1, quantity: '2', status: 1}];
        assert.deepEqual(R.holdLines(lines, plan), [{id: 2, unit: 1, quantity: 2, _approved: 2, loc_from: 8, _allocated: [{id: 102, qty_select: 2}]}]);
        assert.deepEqual(R.holdLines(lines, [null, null]), []);
    });
});

/** Model giả: DB theo tiền tố SQL + các model Lilog tối thiểu. */
function fakeModel({routes = [], perms = ['tp_create_torder', 'tp_status_20', 'wh_inv_ship'], hold, ready} = {}){
    const calls = [];
    const query = async (sql, params) => {
        calls.push({sql: sql.trim(), params});
        for (const [prefix, fn] of routes){
            if (sql.trim().replace(/\s+/g, ' ').startsWith(prefix)){
                const rows = typeof fn === 'function' ? fn(params) : fn;
                return {rowCount: rows.length, rows};
            }
        }
        return {rowCount: 0, rows: []};
    };
    const client = {query, release(){}, emit(){}};
    const models = {
        'wh.storer.user': {has_access: async () => true},
        'wh.inventory': {write: async () => ({id: 900, code: 'TRF.X'}), hold: hold || (async () => {})},
        'tp.order': {write: async () => ({id: 700}), ready: ready || (async () => {})},
    };
    return {calls, model: {
        context: {user: {username: 'btcom'}},
        _user_can: p => perms.includes(p.id),
        db: {pool: {query, connect: async () => client}, getModel: name => models[name]},
    }};
}

const CONFIG_ROUTES = [
    ['SELECT h.id, h.warehouse', [{id: HUB, warehouse: 173, code: 'XECA_SN', name: 'Kho Sao Nghệ', partner: 'Sao Nghệ'}]],
    ["SELECT id FROM tp_carrier WHERE provider = 'xeca'", [{id: 13}]],
    ['SELECT id FROM wh_warehouse WHERE type', [{id: 1}]],
    ['SELECT id, name, address FROM wh_warehouse', [{id: 2, name: 'Kho', address: 174}]],
    ['SELECT id, code, name, weight, list_price, inv_issuable FROM product', [{id: 51842, code: 'DAUAN', name: 'Dầu', inv_issuable: true}]],
    ['SELECT u.id, u.factor, u.rate FROM product_units', [{id: 124, factor: 1, rate: 1}]],
    ['SELECT l.id, l.location', [{id: 5001, location: 1, qty_instock: 50}]],
    ['SELECT id, product, quantity, price FROM wh_inventory_line', [{id: 1, product: 51842, quantity: 11, price: 0}]],
    ['SELECT code FROM tp_order', [{code: 'TO.X'}]],
];

describe('Tạo yêu cầu XECA — điều phối', () => {
    it('should return the existing request for a repeated client_ref (no double create)', async () => {
        const {model, calls} = fakeModel({routes: [['SELECT i.id AS inventory', [{inventory: 900, inventory_code: 'TRF.X', tp_order: 700, tp_order_code: 'TO.X', status: 20}]]]});
        const r = await C.createRequest(model, base());
        assert.equal(r.duplicate, true);
        assert.equal(r.status, 'ready');
        assert.ok(!calls.some(c => c.sql === 'BEGIN'));
    });

    it('should reject an unknown hub and a leg-1 source that is itself a hub', async () => {
        const {model} = fakeModel({routes: CONFIG_ROUTES});
        await assert.rejects(C.createRequest(model, base({hub: '00000000-0000-4000-8000-000000000000'})), e => /Kho trung chuyển không tồn tại/.test(e.message));
        await assert.rejects(C.createRequest(model, base({source: 173})), e => /không được là kho trung chuyển/.test(e.message));
    });

    it('should reject when the user lacks the transport permissions', async () => {
        const {model} = fakeModel({perms: []});
        await assert.rejects(C.createRequest(model, base()), e => e.code === 'XECA_REQUEST_INVALID');
    });

    it('should reject before writing anything when stock is short', async () => {
        const routes = CONFIG_ROUTES.map(r => r[0] === 'SELECT l.id, l.location' ? [r[0], [{id: 5001, location: 1, qty_instock: 3}]] : r);
        const {model, calls} = fakeModel({routes});
        await assert.rejects(C.createRequest(model, base()), e => /tồn khả dụng 3/.test(e.message));
        assert.ok(!calls.some(c => c.sql === 'BEGIN'));
    });

    it('should create inventory + order in one transaction and move to READY', async () => {
        let readied = null;
        const routes = CONFIG_ROUTES.concat([['SELECT status FROM tp_order', [{status: 1}]]]);
        const {model, calls} = fakeModel({routes, ready: async id => { readied = id; }});
        const r = await C.createRequest(model, base());
        assert.deepEqual([r.status, r.tp_order, r.inventory], ['ready', 700, 900]);
        const sqls = calls.map(c => c.sql);
        assert.ok(sqls.indexOf('BEGIN') < sqls.indexOf('COMMIT'));
        assert.equal(readied, 700);
    });

    it('should keep the draft and record the error when READY fails (D-C)', async () => {
        const routes = CONFIG_ROUTES.concat([['SELECT status FROM tp_order', [{status: 1}]]]);
        const {model, calls} = fakeModel({routes, ready: async () => { throw new Error('Chưa chọn đơn vị vận chuyển'); }});
        const r = await C.createRequest(model, base());
        assert.equal(r.status, 'draft');
        assert.match(r.error, /Chưa chọn đơn vị vận chuyển/);
        const saved = calls.find(c => c.sql.startsWith('INSERT INTO xeca_link'));
        assert.deepEqual(saved.params.slice(0, 3), [700, 900, 1]);
        assert.match(saved.params[3], /^TẠO YÊU CẦU: /);
    });
});
