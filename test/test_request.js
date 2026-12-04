const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const core = require('template-core');
const R = require('../lib/request');
const C = require('../lib/create-request');

// create-request lấy quyền của transport/warehouse qua registry của lõi (gói không require module Lilog).
// Unit test không boot app → đăng ký đúng các mã quyền Lilog đang dùng (modules/transport|warehouse/auth.js).
const PERMS = {
    transport: {CREATE_ORDER: {text: 'Tạo vận đơn', id: 'tp_create_torder'}, STATUS_READY: {text: 'Chuẩn bị đơn hàng', id: 'tp_status_20'}},
    warehouse: {INV_SHIP: {text: 'Xác nhận ship', id: 'wh_inv_ship'}},
};
const saved = {};
function registerPerms(){
    for (const [name, permissions] of Object.entries(PERMS)) core.modules.register(name, {name, permissions});
}
before(() => {
    for (const name of Object.keys(PERMS)) saved[name] = core.modules.get(name);
    registerPerms();
});
after(() => {
    for (const name of Object.keys(PERMS)){
        if (saved[name]) core.modules.register(name, saved[name]);
    }
});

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

    it('should fail clearly when module transport is not loaded (package without Lilog modules)', async () => {
        const tp = core.modules.get('transport');
        const all = core.modules.names().map(n => [n, core.modules.get(n)]);
        core.modules.clear();
        try {
            const {model} = fakeModel({});
            await assert.rejects(C.createRequest(model, base()), e => /cần module "transport"/.test(e.message));
        } finally {
            for (const [n, m] of all) core.modules.register(n, m);
            assert.equal(core.modules.get('transport'), tp);
        }
    });

    it('should reject before writing anything when stock is short', async () => {
        const routes = CONFIG_ROUTES.map(r => r[0] === 'SELECT l.id, l.location' ? [r[0], [{id: 5001, location: 1, qty_instock: 3}]] : r);
        const {model, calls} = fakeModel({routes});
        await assert.rejects(C.createRequest(model, base()), e => /tồn khả dụng 3/.test(e.message));
        assert.ok(!calls.some(c => c.sql === 'BEGIN'));
    });

    // Lỗi kiểm thử lab 03/12/2026 số 5: mặt hàng thiếu khối lượng — trước đây vẫn lập phiếu + vận đơn, gửi XECA mới báo lỗi.
    it('should refuse a product without weight before writing anything (both creation screens)', async () => {
        const noWeight = ['SELECT code, name FROM product WHERE id = ANY($1::int[]) AND NOT (COALESCE(weight', [{code: 'DAUAN', name: 'Dầu'}]];
        const {model, calls} = fakeModel({routes: [noWeight].concat(CONFIG_ROUTES)});
        await assert.rejects(C.createRequest(model, base()), e => e instanceof R.RequestError &&
            /^DAUAN \(Dầu\): thiếu khối lượng \(kg\) trên danh mục sản phẩm/.test(e.details[0]));
        assert.ok(!calls.some(c => c.sql === 'BEGIN'), 'không mở giao dịch ghi');
        const chk = calls.find(c => c.sql.includes('COALESCE(weight, 0) > 0'));
        assert.deepEqual(chk.params, [[51842]]);
        // Khối lượng đủ: câu kiểm không trả dòng nào -> tạo như cũ.
        const ok = fakeModel({routes: CONFIG_ROUTES.concat([['SELECT status FROM tp_order', [{status: 1}]]])});
        const r = await C.createRequest(ok.model, base());
        assert.equal(r.tp_order, 700);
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
        const saved = calls.filter(c => c.sql.startsWith('INSERT INTO xeca_link')).pop();
        assert.deepEqual(saved.params.slice(0, 3), [700, 900, 1]);
        assert.match(saved.params[3], /^TẠO YÊU CẦU: /);
    });
});

describe('Tạo yêu cầu XECA — YCBS-01 chặng 1: mã nhóm đơn, người nhận tại bến', () => {
    it('should accept group_code and hub_receiver on leg 1 only', () => {
        R.checkInput(base({group_code: 'G-01', hub_receiver: {name: 'Anh Nam', phone: '0912345678', time: '2026-10-28T08:00:00.000Z'}}));
        invalid(() => R.checkInput(base({leg: 2, customer: 9, group_code: 'G-01'})));
        invalid(() => R.checkInput(base({hub_receiver: {phone: 'abc'}})));
    });

    it('should save group_code and receiver on xeca_link before READY', async () => {
        const order = [];
        const routes = CONFIG_ROUTES.concat([['SELECT status FROM tp_order', [{status: 1}]]]);
        const {model, calls} = fakeModel({routes, ready: async () => { order.push('ready'); }});
        await C.createRequest(model, base({group_code: 'G-01', hub_receiver: {name: 'Anh Nam'}}));
        const i = calls.findIndex(c => c.sql.startsWith('INSERT INTO xeca_link'));
        assert.ok(i >= 0);
        assert.deepEqual(calls[i].params.slice(3, 5), ['G-01', JSON.stringify({name: 'Anh Nam'})]);
    });
});

describe('Tạo lệnh giao XECA từ phiếu OUT có sẵn (b14, YCBS-01 §5.6)', () => {
    const lot = (id, location, qty, exp) => ({id, location, qty_instock: qty, expired_date: exp});

    it('should allocate FEFO in one location and skip lots without expiry', () => {
        const stock = new Map([[501, [lot(1, 10, 5, null), lot(2, 10, 4, '2027-01-01'), lot(3, 11, 20, '2027-02-01'), lot(4, 10, 10, '2027-03-01')]]]);
        const plans = R.planOutHolds([{id: 11, product: 501, product_code: 'SP1', qty_base: 12}], stock);
        assert.deepEqual(plans.get(11), {loc_from: 10, allocated: [{id: 2, qty_select: 4}, {id: 4, qty_select: 8}]});
    });

    it('should not reuse stock across lines of the same product', () => {
        const stock = new Map([[501, [lot(2, 10, 10, '2027-01-01'), lot(3, 10, 10, '2027-02-01')]]]);
        const plans = R.planOutHolds([{id: 11, product: 501, product_code: 'SP1', qty_base: 8}, {id: 12, product: 501, product_code: 'SP1', qty_base: 8}], stock);
        assert.deepEqual(plans.get(12).allocated, [{id: 2, qty_select: 2}, {id: 3, qty_select: 6}]);
    });

    it('should report the shortage per line and create nothing', () => {
        const stock = new Map([[501, [lot(2, 10, 3, '2027-01-01'), lot(5, 10, 100, null)]], [502, [lot(6, 10, 4, '2027-01-01'), lot(7, 11, 4, '2027-01-01')]]]);
        assert.throws(() => R.planOutHolds([{id: 11, product: 501, product_code: 'SP1', qty_base: 5}, {id: 12, product: 502, product_code: 'SP2', qty_base: 6}], stock),
            e => e instanceof R.RequestError && /SP1: cần 5, tồn khả dụng có hạn dùng 3 — thiếu 2/.test(e.details[0])
                && /SP2: .*không có vị trí nào đủ/.test(e.details[1]));
    });

    const OUT_REF = '1b2f6c1e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';
    const outRoutes = (over = {}) => [
        ['SELECT id, code, status FROM tp_order WHERE reference', over.existing || []],
        ['SELECT * FROM wh_inventory WHERE id', [Object.assign({id: 900, code: 'OUT.1', operation: 2, source: 173, status: 11, owner: 20, reference: 'V4-1'}, over.inv)]],
        ['SELECT o.id, o.code FROM wh_inventory_line', over.open || []],
        ['SELECT * FROM wh_inventory_buyer', [{id: 900, customer: 9, shipto: 300, name: 'BĐ Ba Đình', phone: '0911111111'}]],
        ['SELECT c.id, c.name, c.contact_number', [{id: 9, name: 'BĐ Ba Đình', address: 301, external_code: 'BD01'}]],
        ['SELECT l.id, l.product, l.unit', [{id: 31, product: 501, unit: 124, quantity: 6, qty_base: 6, status: 1, product_code: 'SP1', name: 'Sp', code: 'SP1'}]],
        ['SELECT l.id, l.location', [{id: 5001, location: 1, qty_instock: 50, expired_date: '2027-01-01'}]],
        ['SELECT id, meta, source, owner FROM wh_inventory', [{id: 900, meta: null, source: 173, owner: 20}]],
        ['SELECT hold_plan FROM xeca_link', [{hold_plan: [{loc_from: 1, allocated: [{id: 5001, qty_select: 6}]}]}]],
        ['SELECT l.id, l.unit', [{id: 31, unit: 124, quantity: 6, qty_base: 6, status: 1, product: 501, product_code: 'SP1'}]],
        ['SELECT status FROM tp_order', [{status: 1}]],
    ].concat(CONFIG_ROUTES);
    const input = {inventory: 900, planned_date: '2026-10-29', client_ref: OUT_REF};

    it('should refuse an existing OUT with a product without weight, before writing anything (lỗi lab 03/12 số 5)', async () => {
        const noWeight = ['SELECT code, name FROM product WHERE id = ANY($1::int[]) AND NOT (COALESCE(weight', [{code: 'SP1', name: 'Sp'}]];
        const {model, calls} = fakeModel({routes: [noWeight].concat(outRoutes())});
        await assert.rejects(C.createFromOut(model, input), e => /SP1 \(Sp\): thiếu khối lượng/.test(e.details[0]));
        assert.ok(!calls.some(c => c.sql === 'BEGIN' || c.sql.startsWith('INSERT INTO xeca_link')));
    });

    it('should create the order, save the hold plan, hold lots and move to READY', async () => {
        const held = [];
        let readied = null;
        const {model, calls} = fakeModel({routes: outRoutes(), hold: async (id, lines) => held.push(...lines), ready: async id => { readied = id; }});
        const r = await C.createFromOut(model, input);
        assert.deepEqual([r.status, r.tp_order, r.inventory_code], ['ready', 700, 'OUT.1']);
        const link = calls.find(c => c.sql.startsWith('INSERT INTO xeca_link'));
        assert.deepEqual(JSON.parse(link.params[5]), [{loc_from: 1, allocated: [{id: 5001, qty_select: 6}]}]);
        assert.deepEqual(held.map(h => [h.id, h.loc_from]), [[31, 1]]);
        assert.equal(readied, 700);
    });

    it('should refuse an OUT already linked to an open XECA order (one open KV2 per OUT)', async () => {
        const {model, calls} = fakeModel({routes: outRoutes({open: [{id: 650, code: 'TO.650'}]})});
        await assert.rejects(C.createFromOut(model, input), e => /đã gắn lệnh giao XECA TO.650/.test(e.message));
        assert.ok(!calls.some(c => c.sql === 'BEGIN'));
    });

    it('should refuse an OUT not shipped from a hub, or already shipped', async () => {
        const {model} = fakeModel({routes: outRoutes({inv: {source: 5}})});
        await assert.rejects(C.createFromOut(model, input), e => /không xuất từ kho trung chuyển/.test(e.message));
        const {model: m2} = fakeModel({routes: outRoutes({inv: {status: 22}})});
        await assert.rejects(C.createFromOut(m2, input), e => /không còn ở trạng thái chờ xuất/.test(e.message));
    });

    it('should return the existing order for a repeated client_ref', async () => {
        const {model, calls} = fakeModel({routes: outRoutes({existing: [{id: 700, code: 'TO.700', status: 20}]})});
        const r = await C.createFromOut(model, input);
        assert.equal(r.duplicate, true);
        assert.ok(!calls.some(c => c.sql === 'BEGIN'));
    });
});

describe('Điểm nhận chặng 2 — không yêu cầu pos_type vnpost', () => {
    const POINT = 'SELECT c.id, c.name, c.contact_number';
    const hasPosType = calls => calls.some(c => /pos_type/.test(c.sql));

    it('should find a customer that has no rt_customer_ext row, exact code first', async () => {
        const {model, calls} = fakeModel({routes: [['SELECT c.id, c.name, COALESCE', [{id: 447, name: 'BĐH Thanh Chương', code: '004757'}]]]});
        assert.deepEqual(await C.searchCustomers(model, {q: ' 004757 '}), [{id: 447, name: 'BĐH Thanh Chương', code: '004757'}]);
        assert.match(calls[0].sql, /LEFT JOIN rt_customer_ext/);
        assert.match(calls[0].sql, /LIMIT 25/);
        assert.deepEqual(calls[0].params, ['004757', '%004757%']);
        assert.ok(!hasPosType(calls));
    });

    it('should escape LIKE wildcards in the keyword', async () => {
        const {model, calls} = fakeModel();
        await C.searchCustomers(model, {q: '50%_a'});
        assert.equal(calls[0].params[1], '%50\\%\\_a%');
    });

    it('should list OUT slips without filtering the buyer by point type', async () => {
        const {model, calls} = fakeModel({routes: CONFIG_ROUTES});
        model.db.getModel = () => ({mine: async () => [{id: 20}]});
        await C.listOuts(model, {hub: HUB});
        const sql = calls.find(c => c.sql.startsWith('SELECT i.id, i.code')).sql;
        assert.match(sql, /LEFT JOIN rt_customer_ext/);
        assert.doesNotMatch(sql, /pos_type/);
    });

    it('should look up the leg 2 receiver by id without a point type and reject an unknown one', async () => {
        const ok = fakeModel({routes: [[POINT, []]].concat(CONFIG_ROUTES)});
        await assert.rejects(C.createRequest(ok.model, base({leg: 2, source: undefined, customer: 447, lines: [{product: 51842, unit: 124, quantity: 1, lots: [{source_line: 5001, qty: 1}]}]})),
            e => /không tồn tại hoặc đã ngừng hoạt động/.test(e.message));
        const lookup = ok.calls.find(c => c.sql.startsWith('SELECT c.id, c.name'));
        assert.deepEqual(lookup.params, [447]);
        assert.ok(!hasPosType(ok.calls));
    });
});

describe('Thử lại giữ lô chặng 2 — kiểm lại kế hoạch (D-C, 19/11/2026)', () => {
    const lot = (id, location, qty, exp) => ({id, location, qty_instock: qty, expired_date: exp});
    const line = (id, over = {}) => Object.assign({id, product: 501, product_code: 'SP1', qty_base: 6, status: 1}, over);
    const plan = [{loc_from: 10, allocated: [{id: 2, qty_select: 6}]}];

    it('should keep the chosen lots when they still have enough stock at the planned location', () => {
        const stock = new Map([[501, [lot(1, 10, 100, '2026-12-01'), lot(2, 10, 6, '2027-01-01')]]]);
        const r = R.refreshHoldPlan([line(31)], plan, stock);
        assert.equal(r.replanned, false);
        assert.equal(r.plan, plan);
    });

    it('should re-plan FEFO when a planned lot was taken by another slip (was: "Không thể xuất vượt giới hạn")', () => {
        const stock = new Map([[501, [lot(2, 10, 4, '2027-01-01'), lot(3, 10, 20, '2027-02-01')]]]);
        const r = R.refreshHoldPlan([line(31)], plan, stock);
        assert.equal(r.replanned, true);
        assert.deepEqual(r.plan, [{loc_from: 10, allocated: [{id: 2, qty_select: 4}, {id: 3, qty_select: 2}]}]);
        assert.equal(stock.get(501)[0].qty_instock, 4, 'không sửa tồn của người gọi');
    });

    it('should re-plan when a planned lot is gone or two lines over-use the same lot', () => {
        const gone = new Map([[501, [lot(3, 11, 20, '2027-02-01')]]]);
        assert.deepEqual(R.refreshHoldPlan([line(31)], plan, gone).plan, [{loc_from: 11, allocated: [{id: 3, qty_select: 6}]}]);
        const shared = new Map([[501, [lot(2, 10, 8, '2027-01-01'), lot(3, 10, 8, '2027-02-01')]]]);
        const r = R.refreshHoldPlan([line(31), line(32)], [plan[0], plan[0]], shared);
        assert.equal(r.replanned, true);
        assert.deepEqual(r.plan[1].allocated, [{id: 2, qty_select: 2}, {id: 3, qty_select: 4}]);
    });

    it('should report the shortage per product when current stock is not enough', () => {
        const stock = new Map([[501, [lot(2, 10, 1, '2027-01-01')]]]);
        assert.throws(() => R.refreshHoldPlan([line(31)], plan, stock),
            e => e instanceof R.RequestError && /SP1: cần 6, tồn khả dụng có hạn dùng 1 — thiếu 5/.test(e.details[0]));
    });

    it('should ignore lines already held (only NEW lines are checked and re-planned)', () => {
        const r = R.refreshHoldPlan([line(31, {status: 2})], plan, new Map());
        assert.deepEqual(r, {plan, replanned: false});
    });

    it('should save the new plan and hold the fresh lots on "Thử lại"', async () => {
        const held = [];
        let readied = null;
        const routes = [
            ['SELECT o.id, o.status, o.owner, c.provider', [{id: 700, status: 1, owner: 20, provider: 'xeca'}]],
            ['SELECT DISTINCT l.inventory', [{inventory: 900}]],
            ['SELECT id, meta, source, owner FROM wh_inventory', [{id: 900, meta: null, source: 173, owner: 20}]],
            ['SELECT hold_plan FROM xeca_link', [{hold_plan: plan}]],
            ['SELECT l.id, l.unit', [{id: 31, unit: 124, quantity: 6, qty_base: 6, status: 1, product: 501, product_code: 'SP1'}]],
            ['SELECT l.id, l.location', [lot(3, 10, 20, '2027-02-01')]],
            ['SELECT status FROM tp_order', [{status: 1}]],
        ];
        const {model, calls} = fakeModel({routes, hold: async (id, lines) => held.push(...lines), ready: async id => { readied = id; }});
        const r = await C.continueRequest(model, 700);
        assert.deepEqual(r, {tp_order: 700, status: 'ready'});
        const saved = calls.find(c => c.sql.startsWith('UPDATE xeca_link SET hold_plan'));
        assert.deepEqual(JSON.parse(saved.params[1]), [{loc_from: 10, allocated: [{id: 3, qty_select: 6}]}]);
        assert.deepEqual(held.map(h => h._allocated), [[{id: 3, qty_select: 6}]]);
        assert.equal(readied, 700);
    });
});
