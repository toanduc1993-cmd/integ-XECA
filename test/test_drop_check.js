const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const core = require('template-core');
const D = require('../lib/drop-check');
const C = require('../lib/create-request');
const {dropFields, dropContact} = require('../lib/payload');

// Quyền của transport / warehouse đăng ký giả (unit test không boot app) — như test_request.js.
const PERMS = {
    transport: {CREATE_ORDER: {id: 'tp_create_torder'}, STATUS_READY: {id: 'tp_status_20'}},
    warehouse: {INV_SHIP: {id: 'wh_inv_ship'}},
};
const saved = {};
before(() => {
    for (const name of Object.keys(PERMS)) saved[name] = core.modules.get(name);
    for (const [name, permissions] of Object.entries(PERMS)) core.modules.register(name, {name, permissions});
});
after(() => {
    for (const name of Object.keys(PERMS)) if (saved[name]) core.modules.register(name, saved[name]);
});

describe('Kiểm người nhận chặng 2 — cùng quy tắc với XECA Kho vận (YCBS-03 §2.5)', () => {
    const ok = {point_name: 'Bưu điện TP Vinh', address: '2 Nguyễn Thị Minh Khai, TP Vinh', receiver_name: 'Trần Văn Hùng', receiver_phone: '0912 345 678'};

    it('should accept a complete receiver; normalize the phone before checking', () => {
        assert.deepEqual(D.problems(ok), []);
        assert.equal(D.normalizePhone('+84 912.345-678'), '0912345678');
        assert.equal(D.phoneProblem('84912345678'), null);
    });

    it('should name the bad field and its value: empty, placeholder, bad phone', () => {
        assert.deepEqual(D.problems(Object.assign({}, ok, {address: 'Không có', receiver_name: '4749_Tuan', receiver_phone: '0000000000'})), [
            'Địa chỉ bưu điện không hợp lệ: "Không có"',
            'Số điện thoại người nhận không hợp lệ: "0000000000" (không được lặp một chữ số)',
        ]);
        assert.deepEqual(D.problems(Object.assign({}, ok, {receiver_phone: ''})), ['Thiếu Số điện thoại người nhận']);
        assert.deepEqual(D.problems(Object.assign({}, ok, {receiver_name: ' n/a '})), ['Họ tên người nhận không hợp lệ: "n/a"']);
        assert.deepEqual(D.problems(Object.assign({}, ok, {receiver_phone: '0912abc'})), ['Số điện thoại người nhận không hợp lệ: "0912abc" (chỉ gồm chữ số)']);
        assert.deepEqual(D.problems(Object.assign({}, ok, {receiver_phone: '09123'})), ['Số điện thoại người nhận không hợp lệ: "09123" (cần 9–11 chữ số)']);
    });

    it('should catch "Không có" as street line even when ward / district / province make the joined address look filled', () => {
        assert.deepEqual(D.problems(Object.assign({}, ok, {address: 'Không có, Hưng Bình, Vinh, Nghệ An', address_line: 'Không có'})),
            ['Địa chỉ bưu điện không hợp lệ: "Không có, Hưng Bình, Vinh, Nghệ An" (số nhà / đường "Không có")']);
        assert.deepEqual(D.problems(Object.assign({}, ok, {address_line: '2 Nguyễn Thị Minh Khai'})), []);
    });

    it('should check the first segment before the first comma when there is no street line (same rule as XECA)', () => {
        assert.deepEqual(D.problems(Object.assign({}, ok, {address: 'Không có, Hưng Bình, Vinh, Nghệ An'})),
            ['Địa chỉ bưu điện không hợp lệ: "Không có, Hưng Bình, Vinh, Nghệ An" (đoạn đầu "Không có")']);
        assert.equal(D.problems(Object.assign({}, ok, {address: ', Hưng Bình, Vinh'})).length, 1);
        assert.deepEqual(D.problems(Object.assign({}, ok, {address: 'Số 0 Lê Lợi, Vinh'})), []);
        // Có dòng số nhà / đường hợp lệ thì theo dòng đó, không suy từ chuỗi ghép.
        assert.deepEqual(D.problems(Object.assign({}, ok, {address: 'Không có, Vinh', address_line: '2 Lê Lợi'})), []);
    });

    it('should read the setting list ("|" separated; "-" or empty = default) and the block switch (off by default)', async () => {
        assert.deepEqual(D.parseInvalid('Không có|Chưa rõ'), ['Không có', 'Chưa rõ']);
        assert.deepEqual(D.parseInvalid('-'), D.DEFAULT_INVALID);
        const db = settings => ({pool: {query: async (sql, p) => (settings[p[0]] !== undefined
            ? {rowCount: 1, rows: [{_value: settings[p[0]]}]} : {rowCount: 0, rows: []})}});
        assert.deepEqual(await D.loadConfig(db({})), {invalid: D.DEFAULT_INVALID, block: false});
        assert.equal((await D.loadConfig(db({[D.KEYS.BLOCK]: 'true'}))).block, true);
        assert.equal((await D.loadConfig(db({[D.KEYS.BLOCK]: 'false'}))).block, false);
        const bad = Object.assign({}, ok, {receiver_phone: ''});
        assert.deepEqual(await D.check(db({}), bad), {errors: [], warnings: ['Thiếu Số điện thoại người nhận']}, 'tắt chặn: chỉ cảnh báo');
        const blocked = await D.check(db({[D.KEYS.BLOCK]: 'true'}), bad);
        assert.deepEqual(blocked.warnings, []);
        assert.match(blocked.errors[0], /^Thiếu Số điện thoại người nhận — .*nhập đè/);
    });
});

describe('Dữ liệu gửi XECA: hai trường riêng + giữ contact (YCBS-03 §2.5 mục 1)', () => {
    it('should send contact_name / contact_phone and keep the joined contact for old XECA', () => {
        const order = {receiver_name: ' Trần Văn Hùng ', receiver_phone: '0912 345 678'};
        assert.deepEqual(dropFields(order), {contact_name: 'Trần Văn Hùng', contact_phone: '0912 345 678'});
        assert.equal(dropContact(order), 'Trần Văn Hùng · 0912 345 678');
        assert.deepEqual(dropFields({receiver_name: 'Lan', receiver_phone: ''}), {contact_name: 'Lan'});
    });
});

describe('Tạo lệnh giao từ phiếu OUT: chặn, cảnh báo, nhập đè (YCBS-03 §2.5 mục 3–4)', () => {
    const REF = '2b2f6c1e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';
    const HUB = '6f1c2d3e-4a5b-4c6d-8e7f-901234567890';
    const input = (over = {}) => Object.assign({inventory: 900, planned_date: '2026-12-02', client_ref: REF}, over);
    // Người mua thiếu số điện thoại; danh mục khách hàng cũng không có.
    function fake({block = false, buyer = {}} = {}){
        const calls = [];
        const history = [];
        const routes = [
            ['SELECT id, code, status FROM tp_order WHERE reference', []],
            ['SELECT id, code, owner, operation FROM wh_inventory', [{id: 900, code: 'OUT.2612.0001', owner: 20, operation: 2}]],
            ['SELECT * FROM wh_inventory WHERE id', [{id: 900, code: 'OUT.2612.0001', operation: 2, source: 173, status: 11, owner: 20}]],
            ['SELECT * FROM wh_inventory_buyer', [Object.assign({id: 900, customer: 9, shipto: 300, name: 'Bưu điện TP Vinh', phone: ''}, buyer)]],
            ['SELECT c.id, c.name, c.contact_number', [{id: 9, name: 'Bưu điện TP Vinh', address: 300, contact_number: null}]],
            ['SELECT * FROM res_address', [{id: 300, name: 'Bưu điện TP Vinh', line1: '2 Nguyễn Thị Minh Khai', province: 'Nghệ An'}]],
            ['SELECT _value FROM res_setting', p => (p[0] === D.KEYS.BLOCK ? [{_value: block ? 'true' : 'false'}] : [])],
            ['SELECT h.id, h.warehouse', [{id: HUB, warehouse: 173, code: 'SN', name: 'Kho SN', partner: 'Sao Nghệ'}]],
            ["SELECT id FROM tp_carrier WHERE provider = 'xeca'", [{id: 13}]],
            ['SELECT id FROM wh_warehouse WHERE type', [{id: 1}]],
            ['SELECT id, name, address FROM wh_warehouse', [{id: 173, name: 'Kho SN', address: 174}]],
            ['SELECT l.id, l.product, l.unit', [{id: 31, product: 501, unit: 124, quantity: 6, qty_base: 6, status: 1, product_code: 'SP1', name: 'Sp', code: 'SP1'}]],
            ['SELECT l.id, l.location', [{id: 5001, location: 1, qty_instock: 50, expired_date: '2027-01-01'}]],
            ['SELECT code FROM tp_order', [{code: 'TO.700'}]],
        ];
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
        const written = [];
        const models = {
            'wh.storer.user': {has_access: async () => true},
            'wh.inventory': {hold: async () => {}},
            'tp.order': {write: async d => { written.push(d); return {id: 700}; }, ready: async () => {}},
            'tp.order.history': {write: async h => { history.push(h); }},
        };
        const client = {query, release(){}, emit(){}};
        return {calls, written, history, model: {context: {user: {username: 'vanhanh.btcom'}}, _user_can: () => true,
            db: {pool: {query, connect: async () => client}, getModel: name => models[name]}}};
    }

    it('should create the order with a warning when blocking is off (default)', async () => {
        const f = fake();
        const r = await C.createFromOut(f.model, input());
        assert.equal(r.tp_order, 700);
        assert.deepEqual(r.warnings, ['Thiếu Số điện thoại người nhận']);
        assert.equal(f.history.length, 0, 'không nhập đè: không ghi lịch sử');
    });

    it('should refuse to create anything when blocking is on, naming the missing field and where to fix it', async () => {
        const f = fake({block: true});
        await assert.rejects(C.createFromOut(f.model, input()), e => e.message === 'Thiếu Số điện thoại người nhận. Nhập họ tên và số điện thoại '
            + 'ở khối «Người nhận tại bưu điện» ngay dưới danh sách phiếu xuất kho (nhập đè cho lệnh này), hoặc sửa danh mục khách hàng.');
        assert.ok(!f.calls.some(c => c.sql === 'BEGIN'), 'không ghi gì');
        assert.equal(f.written.length, 0);
    });

    it('should create after the user overrides name / phone; write them on the ORDER only, with history before → after', async () => {
        const f = fake({block: true});
        const r = await C.createFromOut(f.model, input({receiver_name: 'Trần Văn Hùng', receiver_phone: '0912 345 678'}));
        assert.equal(r.tp_order, 700);
        assert.equal(r.warnings, undefined);
        assert.deepEqual([f.written[0].receiver_name, f.written[0].receiver_phone], ['Trần Văn Hùng', '0912 345 678']);
        assert.deepEqual(f.history, [{tporder: 700, category: 'xeca', action: 'XECA: nhập đè người nhận khi tạo lệnh giao', who: 'vanhanh.btcom',
            info: {inventory: 'OUT.2612.0001', before: {name: 'Bưu điện TP Vinh', phone: ''}, after: {name: 'Trần Văn Hùng', phone: '0912 345 678'}}}]);
        assert.ok(!f.calls.some(c => /UPDATE wh_customer|UPDATE rt_customer_ext|INSERT INTO wh_customer/.test(c.sql)), 'không sửa danh mục khách hàng');
    });

    it('should preview the receiver that will be sent and its problems, without writing', async () => {
        const f = fake({block: true});
        const p = await C.previewOut(f.model, {inventory: 900});
        assert.deepEqual([p.used, p.block, p.problems], [{name: 'Bưu điện TP Vinh', phone: ''}, true, ['Thiếu Số điện thoại người nhận']]);
        // Góp ý bấm thử lần 2: ô bị lỗi (giao diện tô nổi, đưa con trỏ vào) và câu kèm cách xử lý.
        assert.deepEqual(p.fields, ['receiver_phone']);
        assert.match(p.messages[0], /^Thiếu Số điện thoại người nhận\. Nhập họ tên và số điện thoại ở khối «Người nhận tại bưu điện»/);
        assert.equal(p.point_name, 'Bưu điện TP Vinh');
        const p2 = await C.previewOut(f.model, {inventory: 900, receiver_phone: '0912345678'});
        assert.deepEqual(p2.problems, []);
        assert.ok(!f.calls.some(c => c.sql === 'BEGIN' || /^(INSERT|UPDATE)/.test(c.sql)));
    });

    it('should accept the override fields in the input schema and reject unknown ones', () => {
        const R = require('../lib/request');
        assert.doesNotThrow(() => R.checkOutInput(input({receiver_name: 'A', receiver_phone: '0912345678'})));
        assert.throws(() => R.checkOutInput(input({customer_phone: 'x'})), e => e.code === 'XECA_REQUEST_INVALID');
    });
});

describe('YCBS-03 Gói A — câu báo lỗi người nhận chỉ tới chỗ sửa (góp ý bấm thử lần 2)', () => {
    const ok = {point_name: 'Bưu điện TP Vinh', address: '2 Nguyễn Thị Minh Khai, Vinh', receiver_name: 'Lan', receiver_phone: '0912345678'};
    it('should tell which field is wrong', () => {
        assert.deepEqual(D.problemList(Object.assign({}, ok, {address: 'Không có', receiver_name: '', receiver_phone: '0000000000'})).map(x => x.field),
            ['address', 'receiver_name', 'receiver_phone']);
        assert.deepEqual(D.problemList(ok), []);
        assert.deepEqual(D.OVERRIDABLE, ['receiver_name', 'receiver_phone']);
    });

    it('should point to the override box for name / phone, and to the OUT or customer catalog for the address', () => {
        assert.equal(D.outMessage({field: 'receiver_phone', text: 'Thiếu Số điện thoại người nhận'}), 'Thiếu Số điện thoại người nhận. Nhập họ tên và '
            + 'số điện thoại ở khối «Người nhận tại bưu điện» ngay dưới danh sách phiếu xuất kho (nhập đè cho lệnh này), hoặc sửa danh mục khách hàng.');
        assert.match(D.outMessage({field: 'address', text: 'Địa chỉ bưu điện không hợp lệ: "Không có"'}),
            /^Địa chỉ bưu điện không hợp lệ: "Không có"\. Sửa địa chỉ giao trên phiếu xuất kho hoặc danh mục khách hàng — ô này không nhập đè được\.$/);
        assert.match(D.outMessage({field: 'point_name', text: 'Thiếu Tên bưu điện'}), /Sửa tên điểm giao/);
    });

    it('should keep the old wording for the API path and warnings unchanged', async () => {
        const db = v => ({pool: {query: async (sql, p) => ({rowCount: p[0] === D.KEYS.BLOCK ? 1 : 0, rows: p[0] === D.KEYS.BLOCK ? [{_value: v}] : []})}});
        const bad = Object.assign({}, ok, {receiver_phone: ''});
        assert.deepEqual((await D.check(db('true'), bad)).errors, [`Thiếu Số điện thoại người nhận — ${D.FIX}`]);
        assert.match((await D.check(db('true'), bad, {out: true})).errors[0], /khối «Người nhận tại bưu điện»/);
        assert.deepEqual(await D.check(db('false'), bad, {out: true}), {errors: [], warnings: ['Thiếu Số điện thoại người nhận']});
    });
});
