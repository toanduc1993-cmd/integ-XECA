/**
 * YCBS-03 đợt 3, Phần 2, việc 12 (C4) — gói tính số kiện từ quy cách khi Lilog để trống, đánh dấu "gói tính" (qty_box_source: "package").
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md mục 3 (tiêu chí 12.1–12.6).
 * Đường thật: payload.load (đọc thiết lập, dòng phiếu Lilog) -> sự kiện tạo yêu cầu; reportLines -> push.run -> sự kiện báo xuất kho.
 * Tệp mẫu test/fixtures/dot3-goi-tinh/*.json dùng chung với XECA (XECA đọc trong modules/xeca-khovan/test/test_packs.js).
 * XK_WRITE_FIXTURES=1 thì ghi lại tệp mẫu (cả bản XECA khi chạy cạnh mã XECA).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const payload = require('../lib/payload');
const shipOut = require('../lib/ship-out');
const push = require('../lib/push');
const {orderDetail} = require('../lib/order-detail');

const S = payload.LINE_STATUS;
const DIR = path.join(__dirname, 'fixtures', 'dot3-goi-tinh');
const XECA_DIR = path.resolve(__dirname, '../../../modules/xeca-khovan');
const NEXT_TO_XECA = fs.existsSync(path.join(XECA_DIR, 'lib', 'packs.js'));

function fixture(name, data){
    const text = JSON.stringify(data, null, 2) + '\n';
    if (process.env.XK_WRITE_FIXTURES){
        fs.mkdirSync(DIR, {recursive: true});
        fs.writeFileSync(path.join(DIR, `${name}.json`), text);
        if (NEXT_TO_XECA){
            fs.mkdirSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-tinh'), {recursive: true});
            fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-tinh', `${name}.json`), text);
        }
    }
    assert.equal(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'), text, `tệp mẫu ${name} đúng với dữ liệu gói gửi`);
}

// Dòng phiếu chặng 1: NUOC500 Lilog để trống (phiếu lập trước khi khai quy cách 12), DAU1L Lilog có số 3, MUOI1 không có quy cách.
const ROWS = [
    {id: 126, product_code: 'NUOC500', product_name: 'Nước suối 500ml', unit_code: 'CHAI', quantity: 25, qty_base: 25, weight_kg: 13, items_per_box: 12, qty_box: null},
    {id: 127, product_code: 'DAU1L', product_name: 'Dầu ăn Neptune 1L', unit_code: 'THUNG', quantity: 3, qty_base: 36, weight_kg: 34.2, items_per_box: 12, qty_box: 3},
    {id: 128, product_code: 'MUOI1', product_name: 'Muối i-ốt 1kg', unit_code: 'GOI', quantity: 2, qty_base: 2, weight_kg: 2, items_per_box: null, qty_box: null},
];

/** Lilog giả cho payload.load (sự kiện tạo yêu cầu chặng 1). */
function loadDb(on){
    return {pool: {query: async (sql, p) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        const rows = (() => {
            if (s.startsWith('SELECT * FROM tp_order WHERE id')) return [{id: 70, code: 'VD71', status: 20, owner: 1, pickup: null, drop_point: null}];
            if (s.startsWith('SELECT DISTINCT l.id, l.inventory')) return ROWS.map(r => Object.assign({inventory: 36, status: S.NEW, unit: 1}, r));
            if (s.startsWith('SELECT * FROM wh_inventory WHERE id')) return [{id: 36, code: 'CK36', operation: payload.OP.INTERNAL, source: 1, destination: 2, owner: 1}];
            if (/FROM xeca_hub h/.test(s)) return [{id: 'h1', warehouse: 2, code: 'SN', name: 'Kho Nghi Lộc', partner: 'Sao Nghệ'}];
            if (s.startsWith('SELECT code FROM wh_storer')) return [{code: 'BTCOM'}];
            if (s.startsWith('SELECT group_code, receiver FROM xeca_link')) return [];
            if (s.startsWith('SELECT _value FROM res_setting')) return p[0] === 'integ.xeca.packs_from_packaging' ? [{_value: String(on)}] : [];
            return [];
        })();
        return {rowCount: rows.length, rows};
    }}};
}
const linesOf = async on => (await payload.load(loadDb(on), 70, 'transport_request.created')).envelope.payload.lines;

describe('Việc 12 (C4) — gói tính số kiện khi Lilog để trống', () => {
    it('12.1 tắt: không có trường mới, dòng Lilog trống vẫn trống — giống hệt 2.1.1 (tệp mẫu Gói C)', async () => {
        const lines = await linesOf(false);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.qty_box, 'qty_box_source' in l]), [['126', null, false], ['127', 3, false], ['128', null, false]]);
        assert.deepEqual(payload.buildLines(1, ROWS), lines);
    });

    it('12.2–12.4 bật: trống + có quy cách -> 25 ÷ 12 = 2,08 kèm "package"; Lilog có số giữ nguyên; không quy cách vẫn trống', async () => {
        const lines = await linesOf(true);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.qty_box, l.qty_box_source]), [['126', 2.08, 'package'], ['127', 3, undefined], ['128', null, undefined]]);
        fixture('created_leg1_goi_tinh', lines);
    });

    it('bật, chặng 2: dòng phiếu trống -> số tính cho cả dòng phiếu, mọi dòng lô cùng box_group mang số và dấu', () => {
        const rows = [{id: 300, product_code: 'NUOC500', product_name: 'Nước suối 500ml', unit_code: 'CHAI', quantity: 25, qty_base: 25, weight_kg: 13,
            items_per_box: 12, qty_box: null, price: 5000, status: S.PROPOSAL}];
        const lots = new Map([[300, [{line_source: 901, qty_base: 20, batch_id: 110}, {line_source: 902, qty_base: 5, batch_id: 125}]]]);
        assert.deepEqual(payload.buildLines(2, rows, lots, {fromPackaging: true}).map(l => [l.qty_box, l.qty_box_source, l.box_group]),
            [[2.08, 'package', '300'], [2.08, 'package', '300']]);
        assert.deepEqual(payload.buildLines(2, rows, lots).map(l => [l.qty_box, 'qty_box_source' in l]), [[null, false], [null, false]]);
    });

    it('12.5 bật: lô đã nhập lại một phần (Lilog không có số cho phần còn lại) -> gói tính theo số còn lại, kèm dấu; gửi XECA đúng', async () => {
        const groups = [{origin: {id: 201, product: 3, quantity: 72, qty_base: 72, status: S.SHIPPED, batch_id: 65, qty_box: 3},
            lines: [{id: 201, product: 3, quantity: 72, qty_base: 72, status: S.SHIPPED, batch_id: 65, expired_date: '2027-06-30', qty_box: 3}]}];
        const returned = new Map([['201:65', 24]]);
        assert.deepEqual(shipOut.reportLines(groups, returned).map(l => [l.qty, l.qty_box, 'qty_box_source' in l]), [[48, null, false]], 'tắt: trống như 2.1.1');
        const lines = shipOut.reportLines(groups, returned, {packaging: {3: 24}});
        assert.deepEqual(lines.map(l => [l.qty, l.qty_box, l.qty_box_source]), [[48, 2, 'package']]);
        const sent = [];
        const db = {pool: {query: async sql => {
            if (sql.includes('FROM xeca_link')) return {rowCount: 1, rows: [{tp_order: 64, inventory: 29, leg: 1, xeca_request_id: 'r', shipped_report_no: 2,
                shipped_lines: lines, last_shipped_at: '2026-12-04T02:00:00.000Z'}]};
            if (sql.includes('FROM tp_order')) return {rowCount: 1, rows: [{id: 64, code: 'VD64'}]};
            if (sql.includes('FROM wh_inventory')) return {rowCount: 1, rows: [{id: 29, code: 'CK29'}]};
            return {rowCount: 0, rows: []};
        }}};
        await push.run(db, {kind: 'stock_shipped', tp_order: 64, report_no: 2}, {provider: {ingest: async e => { sent.push(e); return {ok: true}; }}});
        assert.deepEqual(sent[0].payload.lines, [{source_line_id: '201', lot: '65', expired_date: '2027-06-30', qty: 48, qty_box: 2, qty_box_source: 'package'}]);
        fixture('stock_shipped_goi_tinh', Object.assign({}, sent[0], {event_id: '00000000-0000-4000-8000-0000000000d1', timestamp: '2026-12-04T03:00:00.000Z'}));
    });

    it('bật: "Xuất kho XECA" đọc quy cách của mặt hàng trên phiếu (một câu chỉ đọc) để tính', async () => {
        const calls = [];
        const db = {pool: {query: async (sql, p) => {
            calls.push(sql.replace(/\s+/g, ' ').trim());
            if (/FROM res_setting/.test(sql)) return {rowCount: 1, rows: [{_value: p[0] === 'integ.xeca.packs_from_packaging' ? 'true' : 'false'}]};
            if (/SELECT p.id, p.items_per_box FROM product/.test(sql)) return {rowCount: 1, rows: [{id: 3, items_per_box: 24}]};
            if (/FROM wh_inventory_line WHERE inventory/.test(sql)) return {rowCount: 1, rows: [{id: 201, product: 3, quantity: 72, qty_base: 72, status: S.SHIPPED,
                batch_id: 65, qty_box: null}]};
            return {rowCount: 0, rows: []};
        }}};
        const ri = await shipOut.reportInputs(db, 29, {});
        assert.deepEqual(ri.opts, {packaging: {3: 24}});
        assert.deepEqual(shipOut.reportLines(ri.groups, new Map(), ri.opts).map(l => [l.qty_box, l.qty_box_source]), [[3, 'package']]);
    });

    it('chi tiết đơn hàng trên Lilog: bật thì dòng trống có số tính kèm "(gói tính)", tổng ghi "có số gói tính"', async () => {
        const run = async on => {
            const db = {pool: {query: async (sql, p) => {
                const s = sql.replace(/\s+/g, ' ').trim();
                if (s.startsWith('SELECT id, code, status, drop_point')) return {rows: [{id: 70, code: 'VD71', status: 20}]};
                if (s.startsWith('SELECT * FROM xeca_link')) return {rows: [{tp_order: 70, inventory: 36, leg: 1, xeca_status: 'confirmed', shipped_report_no: 0}]};
                if (s.startsWith('SELECT id, code, source, destination FROM wh_inventory')) return {rows: [{id: 36, code: 'CK36', source: 1, destination: 2}]};
                if (s.startsWith('SELECT DISTINCT ON (l.id)')) return {rows: [{id: 126, quantity: 25, qty_base: 25, order_qty: 25, product: 7, product_code: 'NUOC500',
                    items_per_box: 12, kg_per_base: 0.52, box_family: null, box_product: null}]};
                if (s.startsWith('SELECT _value FROM res_setting')) return {rowCount: 1, rows: [{_value: p[0] === 'integ.xeca.packs_from_packaging' ? String(on) : 'true'}]};
                return {rows: []};
            }}};
            return orderDetail(db, 70);
        };
        const off = await run(false);
        assert.deepEqual([off.lines[0].missing_pack, off.lines[0].pack_estimated, off.total.pack_estimated], [true, undefined, undefined]);
        const on = await run(true);
        assert.deepEqual([on.lines[0].packs, on.lines[0].pack_estimated, on.total.packs_text, on.total.pack_estimated], ['2,08', true, '2,08', true]);
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /span\(v-if="!l\.missing_pack"\) \{\{l\.packs\}\}\{\{l\.pack_estimated \? ' \(gói tính\)' : ''\}\}\n\s+span\.kt-font-danger\.kt-font-bold\(v-else/,
            'dấu nằm trong thẻ v-if, không chen giữa v-if / v-else');
    });

    it('12.6 tệp mẫu dùng chung giống hệt bản XECA đọc (khi chạy cạnh mã XECA)', {skip: !NEXT_TO_XECA && 'không có mã XECA cạnh gói'}, () => {
        const x = path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-tinh');
        for (const f of fs.readdirSync(DIR)) assert.equal(fs.readFileSync(path.join(DIR, f), 'utf8'), fs.readFileSync(path.join(x, f), 'utf8'), f);
    });
});
