/**
 * YCBS-03 đợt 3, Gói F (mục 10.1) — cổng nhật ký nhập xuất kho trung chuyển (lib/hub-journal.js, GET /integ/xeca/:provider/journal).
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-F-ton-kho-trung-chuyen.md.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {hubJournal, range} = require('../lib/hub-journal');
const {StockError} = require('../lib/hub-stock');

// Tệp mẫu câu trả lời của cổng nhật ký, dùng chung với XECA (modules/xeca-khovan/test/test_hub_inventory.js). XK_WRITE_FIXTURES=1 thì ghi lại.
const DIR = path.join(__dirname, 'fixtures', 'dot3-goi-f');
const XECA_DIR = path.resolve(__dirname, '../../../modules/xeca-khovan');
function fixture(name, data){
    const text = JSON.stringify(data, null, 2) + '\n';
    if (process.env.XK_WRITE_FIXTURES){
        fs.mkdirSync(DIR, {recursive: true});
        fs.writeFileSync(path.join(DIR, `${name}.json`), text);
        if (fs.existsSync(path.join(XECA_DIR, 'lib', 'hub-inventory.js'))){
            fs.mkdirSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-f'), {recursive: true});
            fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-f', `${name}.json`), text);
        }
    }
    assert.equal(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'), text, `tệp mẫu ${name}`);
}

function db(rows){
    const calls = [];
    return {calls, pool: {query: async (sql, params) => {
        calls.push({sql: sql.replace(/\s+/g, ' '), params});
        if (sql.includes('FROM xeca_hub')) return {rowCount: 1, rows: [{id: 'h1', warehouse: 2, code: 'SN', name: 'Kho Nghi Lộc', partner: 'Sao Nghệ'}]};
        return {rowCount: rows.length, rows};
    }}};
}

describe('Gói F (10.1) — nhật ký nhập xuất kho trung chuyển', () => {
    it('khoảng ngày: tối đa 31 ngày, đúng dạng, to không trước from', () => {
        assert.deepEqual(range('2026-11-01', '2026-12-01'), {from: '2026-11-01', to: '2026-12-01'});
        assert.throws(() => range('2026-11-01', '2026-12-02'), e => e instanceof StockError && e.http === 400 && /31 ngày/.test(e.message));
        assert.throws(() => range('2026-12-04', '2026-12-01'), e => e.http === 400);
        assert.throws(() => range('04/12/2026', '2026-12-05'), e => e.http === 400);
    });

    it('chỉ kho trung chuyển đang hoạt động; thiếu kho thì 400', async () => {
        await assert.rejects(hubJournal(db([]), 'HN', '2026-12-01', '2026-12-04'), e => e.http === 404);
        await assert.rejects(hubJournal(db([]), '', '2026-12-01', '2026-12-04'), e => e.http === 400);
    });

    it('mỗi dòng: thời điểm, loại, phiếu, vận đơn, mã XECA, mặt hàng, lô, hạn dùng, số lượng có dấu, đơn vị; câu truy vấn đúng nguồn', async () => {
        const d = db([
            {id: 161, at: new Date('2026-12-04T03:10:00Z'), kind: 'nhap', qty: '48', inventory: 61, product: 3, batch_id: 65, expired_date: new Date(2027, 5, 30),
                inventory_code: 'CK61', product_code: 'BIA330', product_name: 'Bia lon', unit: 'LON', order_code: 'VD105', xeca_code: 'KV1-261204-00336'},
            {id: 170, at: new Date('2026-12-04T05:00:00Z'), kind: 'xuat', qty: '-12', inventory: 40, product: 3, batch_id: 65, expired_date: null,
                inventory_code: 'XK40', product_code: 'BIA330', product_name: 'Bia lon', unit: 'LON', order_code: 'VD88', xeca_code: 'KV2-261201-00321'}]);
        const r = await hubJournal(d, 'SN', '2026-12-01', '2026-12-04');
        assert.deepEqual([r.warehouse, r.from, r.to], [{code: 'SN', name: 'Kho Nghi Lộc'}, '2026-12-01', '2026-12-04']);
        assert.deepEqual(r.lines, [
            {at: '2026-12-04T03:10:00.000Z', kind: 'nhap', inventory_code: 'CK61', order_code: 'VD105', xeca_code: 'KV1-261204-00336', product_code: 'BIA330',
                product_name: 'Bia lon', lot: '65', expired_date: '2027-06-30', qty: 48, unit: 'LON'},
            {at: '2026-12-04T05:00:00.000Z', kind: 'xuat', inventory_code: 'XK40', order_code: 'VD88', xeca_code: 'KV2-261201-00321', product_code: 'BIA330',
                product_name: 'Bia lon', lot: '65', expired_date: null, qty: -12, unit: 'LON'}]);
        fixture('journal_sn', Object.assign({ok: true}, r, {fetched_at: '2026-12-04T06:00:00.000Z'}));
        const q = d.calls[1];
        assert.deepEqual(q.params, [2, '2026-12-01', '2026-12-04', 2, 11, 21, 3]);
        assert.match(q.sql, /WHERE i\.destination = \$1 AND COALESCE\(i\.source, 0\) <> \$1 AND l\.status = \$7/);
        assert.match(q.sql, /WHERE i\.source = \$1 AND COALESCE\(i\.destination, 0\) <> \$1 AND l\.status IN \(\$4, \$7\)/);
        assert.match(q.sql, /AT TIME ZONE 'Asia\/Ho_Chi_Minh'\)::date BETWEEN \$2::date AND \$3::date/);
        assert.match(q.sql, /LEFT JOIN wh_inventory_line_out lo ON lo\.line = l\.id LEFT JOIN wh_inventory_line src ON src\.id = lo\.line_source/,
            'dòng xuất giữ lô tách theo lô đang giữ (chạy cặp bản thử 04/12: thiếu lô làm tồn đầu kỳ âm)');
        assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/i.test(q.sql), 'chỉ đọc');
    });

    it('cổng dùng cùng token, cùng cách báo lỗi với cổng tra tồn (index.js)', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        assert.match(src, /root\.router\.get\('\/:provider\/journal', eventLimit, async function\(req, res\)\{\n\s+try \{\n\s+if \(!\(await providerAuthorized\(req\)\)\)\{/);
    });
});
