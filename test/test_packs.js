/**
 * YCBS-03 Gói C — số kiện LẤY TỪ LILOG (quyết định Ban sản phẩm 01/12/2026 lần 2; xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-C-so-kien.md).
 * Gói gửi nguyên wh_inventory_line.qty_box; không tính từ quy cách. Đường thật: dòng phiếu Lilog -> lib/payload.js buildLines / lib/ship-out.js
 * reportLines -> "Xuất kho XECA" (models/xeca.link.js ship_out) -> lib/push.js -> sự kiện. Tệp mẫu test/fixtures/goi-c/*.json dùng chung với XECA
 * (XECA đọc đúng các tệp này). XK_WRITE_FIXTURES=1 thì ghi lại tệp mẫu (cả bản XECA khi chạy cạnh mã XECA).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const push = require('../lib/push');
const shipOut = require('../lib/ship-out');
const {buildLines, LINE_STATUS} = require('../lib/payload');
const {orderDetail} = require('../lib/order-detail');

const DIR = path.join(__dirname, 'fixtures', 'goi-c');
const XECA_DIR = path.resolve(__dirname, '../../../modules/xeca-khovan');
const NEXT_TO_XECA = fs.existsSync(path.join(XECA_DIR, 'lib', 'packs.js'));

/** So / ghi tệp mẫu dùng chung. */
function fixture(name, data){
    const text = JSON.stringify(data, null, 2) + '\n';
    if (process.env.XK_WRITE_FIXTURES){
        fs.mkdirSync(DIR, {recursive: true});
        fs.writeFileSync(path.join(DIR, `${name}.json`), text);
        if (NEXT_TO_XECA) fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'goi-c', `${name}.json`), text);
    }
    assert.equal(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'), text, `tệp mẫu ${name} đúng với dữ liệu gói gửi`);
}

describe('YCBS-03 Gói C — dòng gửi XECA mang số kiện Lilog nguyên giá trị', () => {
    it('chặng 1 tạo yêu cầu: qty_box của dòng phiếu (2,08; 3) gửi nguyên; dòng Lilog không có số -> null', () => {
        const rows = [{id: 126, product_code: 'NUOC500', product_name: 'Nước suối 500ml', unit_code: 'CHAI', quantity: 25, qty_base: 25, weight_kg: 13,
            items_per_box: 12, qty_box: 2.08},
        {id: 127, product_code: 'DAU1L', product_name: 'Dầu ăn Neptune 1L', unit_code: 'THUNG', quantity: 3, qty_base: 36, weight_kg: 34.2, items_per_box: 12, qty_box: 3},
        {id: 128, product_code: 'MUOI1', product_name: 'Muối i-ốt 1kg', unit_code: 'GOI', quantity: 2, qty_base: 2, weight_kg: 2, items_per_box: null, qty_box: null}];
        const lines = buildLines(1, rows);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.qty_box, l.pack_size, l.box_group]), [['126', 2.08, undefined, undefined],
            ['127', 3, undefined, undefined], ['128', null, undefined, undefined]], 'chặng 1 không gửi quy cách, không nhóm');
        fixture('created_leg1_lines', lines);
    });

    it('chặng 2: một dòng phiếu giữ hai lô -> hai dòng lô cùng box_group, cùng mang số kiện của dòng phiếu (XECA tính một lần)', () => {
        const rows = [{id: 300, product_code: 'NUOC500', product_name: 'Nước suối 500ml', unit_code: 'CHAI', quantity: 25, qty_base: 25, weight_kg: 13,
            items_per_box: 12, qty_box: 2.08, price: 5000, status: LINE_STATUS.PROPOSAL}];
        const lots = new Map([[300, [{line_source: 901, qty_base: 20, batch_id: 110, expired_date: '2027-11-30'},
            {line_source: 902, qty_base: 5, batch_id: 125, expired_date: '2027-05-31'}]]]);
        const lines = buildLines(2, rows, lots);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.qty, l.qty_box, l.box_group]), [['300:901', 20, 2.08, '300'], ['300:902', 5, 2.08, '300']]);
        fixture('created_leg2_lines', lines);
    });

    it('báo xuất kho: cộng qty_box các dòng đã xuất cùng lô; Lilog tách lô lệch tổng (1,67 + 0,42 = 2,09) thì gửi đúng như Lilog', () => {
        const S = LINE_STATUS.SHIPPED;
        const groups = [{origin: {id: 126, quantity: 25, qty_base: 25, status: S, batch_id: 110, expired_date: '2027-11-30', qty_box: 1.67},
            lines: [{id: 126, quantity: 20, qty_base: 20, status: S, batch_id: 110, expired_date: '2027-11-30', qty_box: 1.67},
                {id: 127, org_line_id: 126, quantity: 5, qty_base: 5, status: S, batch_id: 125, expired_date: '2027-05-31', qty_box: 0.42}]},
        {origin: {id: 200, quantity: 13, qty_base: 13, status: S}, lines: [
            {id: 200, quantity: 6, qty_base: 6, status: S, batch_id: 66, expired_date: '2027-09-30', qty_box: 0.5},
            {id: 201, org_line_id: 200, quantity: 7, qty_base: 7, status: S, batch_id: 66, expired_date: '2027-09-30', qty_box: 0.58}]},
        {origin: {id: 210, quantity: 2, qty_base: 2, status: S}, lines: [{id: 210, quantity: 2, qty_base: 2, status: S, batch_id: 111, qty_box: null}]}];
        const lines = shipOut.reportLines(groups);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.lot, l.qty, l.qty_box]),
            [['126', '110', 20, 1.67], ['126', '125', 5, 0.42], ['200', '66', 13, 1.08], ['210', '111', 2, null]]);
        // Gói J: lô đã nhập lại một phần -> Lilog không có số kiện cho phần còn lại -> để trống.
        const after = shipOut.reportLines(groups, new Map([['126:110', 4]]));
        assert.deepEqual(after.filter(l => l.lot === '110').map(l => [l.qty, l.qty_box]), [[16, null]]);
    });
});

/** Thế giới giả: một vận đơn chặng 1, xeca_link, thiết lập; ghi lại câu SQL. */
function world({on = true, link = {}} = {}){
    const st = {link: Object.assign({tp_order: 901, inventory: 9, leg: 1, xeca_request_id: 'r-901', xeca_code: 'KV1-THU-C1', xeca_status: 'hn_accepted', shipped_report_no: 1,
        shipped_lines: [{source_line_id: '126', lot: '110', expired_date: '2027-11-30', qty: 20, qty_box: 1.67},
            {source_line_id: '126', lot: '125', expired_date: '2027-05-31', qty: 5, qty_box: 0.42}],
        last_shipped_at: '2026-12-02T02:00:00.000Z', handover_packs: null}, link), sql: []};
    const db = {pool: {query: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        st.sql.push(s);
        if (/FROM res_setting/.test(s)) return {rowCount: 1, rows: [{_value: on && p[0] === 'integ.xeca.handover_packs_input' ? 'true' : 'false'}]};
        if (/^UPDATE xeca_link SET handover_packs/.test(s)){ st.link.handover_packs = p[1]; return {rowCount: 1, rows: []}; }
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
const sendOf = async w => {
    const sent = [];
    await push.run(w.db, {kind: 'stock_shipped', tp_order: 901, report_no: 1}, {provider: {ingest: async env => { sent.push(env); return {ok: true}; }}});
    return sent[0];
};

describe('YCBS-03 Gói C — đường thật: "Xuất kho XECA" có "Tổng số kiện thực giao" -> báo xuất kho sang XECA', () => {
    it('thủ kho nhập 3 -> lưu trên vận đơn; mọi lần báo xuất kho kèm handover_packs = 3 và số kiện Lilog từng lô', async t => {
        const w = world();
        t.mock.method(shipOut, 'shipOut', async () => ({report_no: 1, lines: w.st.link.shipped_lines}));
        await linkModel(t, w).ship_out(901, {handover_packs: 3});
        assert.equal(w.st.link.handover_packs, 3);
        const env = await sendOf(w);
        assert.equal(env.event_type, 'transport_request.stock_shipped');
        assert.equal(env.payload.handover_packs, 3);
        assert.deepEqual(env.payload.lines.map(l => [l.lot, l.qty, l.qty_box]), [['110', 20, 1.67], ['125', 5, 0.42]]);
        fixture('stock_shipped_handover_3', Object.assign({}, env, {event_id: '00000000-0000-4000-8000-0000000000c1', timestamp: '2026-12-02T03:00:00.000Z'}));
    });

    it('để trống hoặc chưa bật thiết lập: không lưu, sự kiện không có handover_packs (XECA cũ vẫn nhận)', async t => {
        for (const [on, arg] of [[true, undefined], [true, {handover_packs: ''}], [false, {handover_packs: 3}]]){
            const w = world({on});
            t.mock.method(shipOut, 'shipOut', async () => ({report_no: 1, lines: []}));
            await linkModel(t, w).ship_out(901, arg);
            assert.equal(w.st.link.handover_packs, null);
            assert.equal('handover_packs' in (await sendOf(w)).payload, false);
        }
    });

    it('số không hợp lệ: báo lỗi, không xuất kho', async t => {
        const w = world();
        const called = t.mock.method(shipOut, 'shipOut', async () => ({}));
        await assert.rejects(linkModel(t, w).ship_out(901, {handover_packs: -1}), /Tổng số kiện thực giao phải là số nguyên từ 0/);
        await assert.rejects(linkModel(t, w).ship_out(901, {handover_packs: 2.5}), /số nguyên/);
        assert.equal(called.mock.callCount(), 0);
    });
});

describe('YCBS-03 Gói C — chi tiết đơn hàng trên Lilog: số kiện lấy thẳng qty_box', () => {
    // packsOn: thiết lập integ.xeca.handover_packs_input (mặc định bật trong các ca dưới; ca tắt truyền false).
    function detailDb(s){
        const packsOn = s.packsOn !== false;
        return {pool: {query: async (sql, p) => {
            const t = sql.trim();
            const rows = t.startsWith('SELECT _value FROM res_setting') ? (p[0] === 'integ.xeca.handover_packs_input' && packsOn ? [{_value: 'true'}] : [])
                : t.startsWith('SELECT id, code, status, drop_point') ? [{id: 901, code: 'VD-THU-C1', status: 20}]
                : t.startsWith('SELECT * FROM xeca_link') ? [s.link]
                    : t.startsWith('SELECT id, code, source, destination FROM wh_inventory') ? [{id: 9, code: 'TRF.THU.C1', source: 100, destination: 173}]
                        : t.startsWith('SELECT DISTINCT ON (l.id)') ? s.rows : [];
            return {rowCount: rows.length, rows};
        }}};
    }
    const row = o => Object.assign({id: 126, quantity: 25, qty_base: 25, order_qty: 25, order_weight: 13, kg_per_base: 0.52, product_code: 'NUOC500',
        product_name: 'Nước suối 500ml', unit_code: 'CHAI', unit_name: 'Chai', product: 501, box_product: 2.09, box_family: 1.67}, o);

    it('dòng hiện đúng số Lilog (mọi dòng phiếu cùng mặt hàng: 2,09 — mối nối dòng tách có thể mất sau nhập kho), tổng, tổng thực giao', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, xeca_status: 'hn_accepted', shipped_report_no: 0, handover_packs: 3},
            rows: [row(), row({id: 127, product: 502, product_code: 'DAU1L', quantity: 3, qty_base: 36, order_qty: 3, box_product: 3, box_family: 3})]}), 901);
        assert.deepEqual(d.lines.map(l => [l.product_code, l.packs, l.missing_pack]), [['NUOC500', '2,09', false], ['DAU1L', '3', false]]);
        assert.deepEqual([d.total.packs, d.total.packs_text, d.total.handover_packs], [5.09, '5,09', 3]);
    });

    it('dòng Lilog chưa có số kiện: đánh dấu, không có tổng', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, shipped_report_no: 0},
            rows: [row(), row({id: 128, product: 503, product_code: 'MUOI1', box_product: null, box_family: null})]}), 901);
        assert.deepEqual(d.lines.map(l => [l.product_code, l.missing_pack]), [['NUOC500', false], ['MUOI1', true]]);
        assert.deepEqual([d.total.packs, d.total.missing_pack], [null, ['MUOI1']]);
    });

    it('hai dòng cùng mặt hàng trên vận đơn: theo mối nối dòng gốc (không cộng trùng)', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, shipped_report_no: 0},
            rows: [row({box_family: 1.25}), row({id: 129, box_family: 0.83})]}), 901);
        assert.deepEqual(d.lines.map(l => l.packs), ['1,25', '0,83']);
    });

    it('tắt integ.xeca.handover_packs_input: không gửi số kiện (cột "Số kiện", tổng, "Thực giao", chữ đỏ ẩn) — như khi chưa có Gói C', async () => {
        const d = await orderDetail(detailDb({packsOn: false, link: {tp_order: 901, leg: 1, inventory: 9, shipped_report_no: 0, handover_packs: 3},
            rows: [row(), row({id: 128, product: 503, product_code: 'MUOI1', box_product: null, box_family: null})]}), 901);
        assert.equal(d.packs_enabled, false);
        for (const l of d.lines) for (const k of ['qty_box', 'packs', 'missing_pack']) assert.equal(k in l, false, `${l.product_code}: ${k}`);
        for (const k of ['packs', 'packs_text', 'missing_pack', 'handover_packs']) assert.equal(k in d.total, false, k);
        assert.deepEqual([d.total.quantity, d.lines.length], [50, 2], 'số lượng, khối lượng vẫn đủ');
    });

    it('bật: có cờ packs_enabled cho màn hình', async () => {
        const d = await orderDetail(detailDb({link: {tp_order: 901, leg: 1, inventory: 9, shipped_report_no: 0}, rows: [row()]}), 901);
        assert.equal(d.packs_enabled, true);
    });

    it('màn "Vận đơn gửi XECA": cột, ô tổng số kiện chỉ hiện khi packs_enabled', () => {
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /th\(v-if="details\[r\.tp_order\]\.packs_enabled"\) Số kiện/);
        assert.match(pug, /td\(v-if="details\[r\.tp_order\]\.packs_enabled", style="white-space:nowrap;"\)\n\s+span\(v-if="!l\.missing_pack"\)/);
        assert.match(pug, /th\(v-if="details\[r\.tp_order\]\.packs_enabled", style="white-space:nowrap;"\)\n\s+span \{\{details\[r\.tp_order\]\.total\.packs_text/);
    });
});
