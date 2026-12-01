/**
 * YCBS-03 Gói C — số kiện phía Lilog (xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-C-so-kien.md).
 * - lib/packs.js là bản chép phần thuần của XECA: cùng tệp ca mẫu; chạy cạnh mã XECA thì so cả đoạn mã và tệp ca mẫu.
 * - Đường thật: "Xuất kho XECA" có kiện gom lẻ (models/xeca.link.js ship_out) -> xeca_link.loose_packs -> lib/push.js gửi báo xuất kho
 *   -> sự kiện (tệp mẫu test/fixtures/goi-c/stock_shipped_loose_1.json, XECA đọc đúng tệp này qua ingest.handleStockShipped).
 *   XK_WRITE_FIXTURES=1 thì ghi lại tệp mẫu (cả bản của XECA khi chạy cạnh mã XECA).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const packs = require('../lib/packs');
const push = require('../lib/push');
const {orderDetail} = require('../lib/order-detail');

const DIR = path.join(__dirname, 'fixtures', 'goi-c');
const XECA_DIR = path.resolve(__dirname, '../../../modules/xeca-khovan');
const NEXT_TO_XECA = fs.existsSync(path.join(XECA_DIR, 'lib', 'packs.js'));
const CASES = require('./fixtures/goi-c/packs-cases.json');
const pure = src => src.slice(src.indexOf('// ---- Phần thuần'), src.indexOf('// ---- Hết phần thuần ----'));

describe('YCBS-03 Gói C — hàm số kiện của gói là bản chép của XECA', () => {
    it('tiêu chí 1: "2 thùng + 1 chai"; thêm 1 kiện gom lẻ -> 3 kiện; mọi ca mẫu khớp', () => {
        for (const c of CASES.text) assert.equal(packs.packText(c.qty, c.pack_size, c.unit), c.expect, JSON.stringify(c));
        for (const c of CASES.summary) assert.deepEqual(packs.summary(c.lines, c.opts), c.expect, c.name);
    });

    it('đoạn mã và tệp ca mẫu giống hệt bên XECA (khi chạy cạnh mã XECA)', {skip: !NEXT_TO_XECA && 'không có mã XECA cạnh gói'}, () => {
        assert.equal(pure(fs.readFileSync(path.join(__dirname, '..', 'lib', 'packs.js'), 'utf8')),
            pure(fs.readFileSync(path.join(XECA_DIR, 'lib', 'packs.js'), 'utf8')));
        for (const f of fs.readdirSync(DIR)){
            assert.equal(fs.readFileSync(path.join(DIR, f), 'utf8'), fs.readFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'goi-c', f), 'utf8'), f);
        }
    });
});

/** Thế giới giả: một vận đơn chặng 1, xeca_link, thiết lập; ghi lại câu SQL. */
function world({on = true, link = {}} = {}){
    const st = {link: Object.assign({tp_order: 901, inventory: 9, leg: 1, xeca_request_id: 'r-901', xeca_code: 'KV1-THU-C1', shipped_report_no: 1,
        shipped_lines: [{source_line_id: '501', lot: 'L25', expired_date: '2027-12-31', qty: 25}], last_shipped_at: '2026-12-02T02:00:00.000Z',
        loose_packs: null}, link), sql: []};
    const db = {pool: {query: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        st.sql.push(s);
        if (/FROM res_setting/.test(s)) return {rowCount: 1, rows: [{_value: on && p[0] === 'integ.xeca.loose_packs_input' ? 'true' : 'false'}]};
        if (/^UPDATE xeca_link SET loose_packs/.test(s)){ st.link.loose_packs = p[1]; return {rowCount: 1, rows: []}; }
        if (/^SELECT \* FROM xeca_link/.test(s)) return {rowCount: 1, rows: [st.link]};
        if (/^SELECT id, code FROM tp_order/.test(s)) return {rowCount: 1, rows: [{id: 901, code: 'VD-THU-C1'}]};
        if (/^SELECT id, code FROM wh_inventory/.test(s)) return {rowCount: 1, rows: [{id: 9, code: 'TRF.THU.C1'}]};
        if (/^UPDATE xeca_link SET last_event_id/.test(s)) return {rowCount: 1, rows: []};
        throw new Error(`câu SQL chưa giả lập: ${s.slice(0, 80)}`);
    }}};
    return {st, db};
}
function linkModel(t, w){
    const XecaLink = require('../models/xeca.link');
    const m = Object.create(XecaLink.prototype);
    m.db = w.db;
    m.pool = w.db.pool;
    m.context = {user: {username: 'thukho.hn', party_id: 7}};
    t.mock.method(m, '_check_ship', async id => Number(id));
    return m;
}
const shipOut = require('../lib/ship-out');

describe('YCBS-03 Gói C — đường thật: "Xuất kho XECA" có kiện gom lẻ -> báo xuất kho sang XECA', () => {
    it('tiêu chí 1: thủ kho nhập 1 kiện gom lẻ -> lưu trên vận đơn, mọi lần báo xuất kho (kể cả gửi lại) kèm loose_packs = 1', async t => {
        const w = world();
        t.mock.method(shipOut, 'shipOut', async () => ({report_no: 1, lines: w.st.link.shipped_lines}));
        await linkModel(t, w).ship_out(901, {loose_packs: 1});
        assert.equal(w.st.link.loose_packs, 1);
        const sent = [];
        await push.run(w.db, {kind: 'stock_shipped', tp_order: 901, report_no: 1}, {provider: {ingest: async env => { sent.push(env); return {ok: true}; }}});
        const env = sent[0];
        assert.equal(env.event_type, 'transport_request.stock_shipped');
        assert.equal(env.payload.loose_packs, 1);
        // Tệp mẫu dùng chung: XECA đọc đúng sự kiện này (test_packs.js phía XECA).
        const fixed = Object.assign({}, env, {event_id: '00000000-0000-4000-8000-0000000000c1', timestamp: '2026-12-02T03:00:00.000Z'});
        const text = JSON.stringify(fixed, null, 2) + '\n';
        if (process.env.XK_WRITE_FIXTURES){
            fs.writeFileSync(path.join(DIR, 'stock_shipped_loose_1.json'), text);
            if (NEXT_TO_XECA) fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'goi-c', 'stock_shipped_loose_1.json'), text);
        }
        assert.equal(fs.readFileSync(path.join(DIR, 'stock_shipped_loose_1.json'), 'utf8'), text, 'tệp mẫu đúng với sự kiện gói gửi');
    });

    it('để trống hoặc chưa bật thiết lập: không lưu, sự kiện không có loose_packs (XECA cũ vẫn nhận)', async t => {
        for (const [on, arg] of [[true, undefined], [true, {loose_packs: ''}], [false, {loose_packs: 1}]]){
            const w = world({on});
            t.mock.method(shipOut, 'shipOut', async () => ({report_no: 1, lines: []}));
            await linkModel(t, w).ship_out(901, arg);
            assert.equal(w.st.link.loose_packs, null);
            const sent = [];
            await push.run(w.db, {kind: 'stock_shipped', tp_order: 901, report_no: 1}, {provider: {ingest: async env => { sent.push(env); return {ok: true}; }}});
            assert.equal('loose_packs' in sent[0].payload, false);
        }
    });

    it('số kiện gom lẻ không hợp lệ: báo lỗi, không xuất kho', async t => {
        const w = world();
        const called = t.mock.method(shipOut, 'shipOut', async () => ({}));
        await assert.rejects(linkModel(t, w).ship_out(901, {loose_packs: -1}), /Số kiện gom hàng lẻ phải là số nguyên từ 0/);
        await assert.rejects(linkModel(t, w).ship_out(901, {loose_packs: 1.5}), /số nguyên/);
        assert.equal(called.mock.callCount(), 0);
    });
});

describe('YCBS-03 Gói C — dòng chặng 1 gửi XECA có quy cách (tệp mẫu dùng chung)', () => {
    const {buildLines} = require('../lib/payload');
    it('tạo yêu cầu chặng 1: DAU1L 25 chai (12 chai một thùng) và 3 thùng (1 thùng một thùng) -> pack_size theo đơn vị dòng', () => {
        const rows = [{id: 107, product_code: 'DAU1L', product_name: 'Dầu ăn Neptune 1L', unit_code: 'CHAI', quantity: 25, qty_base: 25, weight_kg: 23.75, items_per_box: 12},
            {id: 108, product_code: 'DAU1L', product_name: 'Dầu ăn Neptune 1L', unit_code: 'THUNG', quantity: 3, qty_base: 36, weight_kg: 34.2, items_per_box: 12},
            {id: 109, product_code: 'GAOX', product_name: 'Gạo chưa khai quy cách', unit_code: 'BAO', quantity: 2, qty_base: 2, weight_kg: 50, items_per_box: null}];
        const lines = buildLines(1, rows);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.pack_size]), [['107', 12], ['108', 1], ['109', null]]);
        const text = JSON.stringify(lines, null, 2) + '\n';
        if (process.env.XK_WRITE_FIXTURES){
            fs.writeFileSync(path.join(DIR, 'created_leg1_lines.json'), text);
            if (NEXT_TO_XECA) fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'goi-c', 'created_leg1_lines.json'), text);
        }
        assert.equal(fs.readFileSync(path.join(DIR, 'created_leg1_lines.json'), 'utf8'), text, 'tệp mẫu đúng với dòng gói gửi');
    });
});

describe('YCBS-03 Gói C — chi tiết đơn hàng (Gói I mục 4) có số kiện', () => {
    function detailDb(s){
        return {pool: {query: async (sql) => {
            const t = sql.trim();
            const rows = t.startsWith('SELECT id, code, status, drop_point') ? [{id: 901, code: 'VD-THU-C1', status: 20}]
                : t.startsWith('SELECT * FROM xeca_link') ? [s.link]
                    : t.startsWith('SELECT id, code, source, destination FROM wh_inventory') ? [{id: 9, code: 'TRF.THU.C1', source: 100, destination: 173}]
                        : t.startsWith('SELECT DISTINCT ON (l.id)') ? s.rows : [];
            return {rowCount: rows.length, rows};
        }}};
    }
    const row = o => Object.assign({id: 501, quantity: 25, qty_base: 25, order_qty: 25, order_weight: 12.5, kg_per_base: 0.5, product_code: 'NUOC500',
        product_name: 'Nước suối 500ml', unit_code: 'CHAI', unit_name: 'Chai', items_per_box: 12}, o);

    it('tiêu chí 1: dòng 25 chai, 12 chai một thùng -> "2 thùng + 1 CHAI" (mã đơn vị, trùng XECA); có 1 kiện gom lẻ -> tổng 3 kiện', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, xeca_status: 'hn_accepted', shipped_report_no: 0, loose_packs: 1},
            rows: [row()]}), 901);
        assert.equal(d.lines[0].packs, '2 thùng + 1 CHAI');
        assert.deepEqual([d.total.packs, d.total.packs_text, d.lines[0].missing_pack], [3, '3 kiện (2 thùng + 1 kiện gom lẻ)', false]);
    });

    it('mặt hàng thiếu quy cách: đánh dấu, không có tổng số kiện; quy cách đổi theo đơn vị dòng (thùng 12 chai, dòng tính theo thùng)', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, shipped_report_no: 0},
            rows: [row({items_per_box: null}), row({id: 502, product_code: 'DAU1L', unit_name: 'Thùng', quantity: 3, qty_base: 36, order_qty: 3, items_per_box: 12})]}), 901);
        assert.deepEqual(d.lines.map(l => [l.product_code, l.missing_pack, l.pack_size, l.packs]),
            [['NUOC500', true, null, null], ['DAU1L', false, 1, '3 thùng']]);
        assert.deepEqual([d.total.packs, d.total.missing_pack], [null, ['NUOC500']]);
    });
});
