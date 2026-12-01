const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const banKe = require('../lib/ban-ke');
const {parseArgs, cell, toCsv, writeCsv} = require('../scripts/xuat-ban-ke');

/** DB giả: trả dòng theo tiền tố câu SQL; ghi lại mọi câu đã chạy. */
function fakeDb(routes){
    const calls = [];
    return {calls, pool: {query: async (sql, params) => {
        calls.push({sql: sql.trim(), params});
        for (const [re, rows] of routes) if (re.test(sql)) return {rowCount: rows.length, rows: typeof rows === 'function' ? rows(params) : rows};
        return {rowCount: 0, rows: []};
    }}};
}

describe('YCBS-03 Gói G việc 5 — bản kê điểm giao sai (dùng chung hàm kiểm của lib/drop-check.js)', () => {
    const out = (o) => Object.assign({id: 1, code: 'XK1', reference: 'V4-1', planned_date: '2026-12-01T00:00:00Z', status: 1, hub_code: 'SN',
        partner: 'Sao Nghệ', customer: 7, shipto: 70, name: '', phone: '', customer_code: 'BD1', customer_name: 'Bưu điện 1', xeca_order: null}, o);
    const routes = (addr, cust) => [
        [/FROM wh_customer c LEFT JOIN rt_customer_ext/, [Object.assign({id: 7, name: 'Bưu điện 1', contact_number: '', address: 70, code: 'BD1'}, cust)]],
        [/FROM res_address WHERE id/, [Object.assign({id: 70, name: 'Bưu điện Hưng Nguyên', line1: 'Khối 10', ward: 'TT Hưng Nguyên', district: 'Hưng Nguyên', province: 'Nghệ An'}, addr)]],
    ];

    it('should list the 3944 data (address "Không có", phone "0000000000") with both problems, and skip a valid drop point', async () => {
        const db = fakeDb(routes({line1: 'Không có', ward: '', district: '', province: ''}, {}));
        const rows = await banKe.dropRows(db, [out({name: '4749_Tuan', phone: '0000000000'})], undefined);
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].out_code, rows[0].address, rows[0].receiver_name, rows[0].receiver_phone], ['XK1', 'Không có', '4749_Tuan', '0000000000']);
        assert.match(rows[0].problems, /Địa chỉ bưu điện không hợp lệ: "Không có"; Số điện thoại người nhận không hợp lệ: "0000000000"/);
        assert.match(rows[0].fix, /người mua trên phiếu hoặc danh mục khách hàng BD1/);
        const ok = fakeDb(routes({}, {}));
        assert.deepEqual(await banKe.dropRows(ok, [out({name: 'Nguyễn Văn Bình', phone: '0912 345 678'})], undefined), [], 'phiếu hợp lệ không ghi');
    });

    it('should take the receiver like "Tạo yêu cầu XECA": buyer on the OUT first, else the customer catalog', async () => {
        const db = fakeDb(routes({}, {contact_number: ''}));
        const rows = await banKe.dropRows(db, [out({name: '', phone: ''})], undefined);
        assert.equal(rows[0].receiver_name, 'Bưu điện 1', 'lấy tên khách khi phiếu không có người mua');
        assert.match(rows[0].problems, /^Thiếu Số điện thoại người nhận$/);
        assert.match(rows[0].fix, /^Sửa địa chỉ giao trên phiếu hoặc danh mục khách hàng BD1$/);
    });

    it('should use the placeholder list of the setting and the "street line" check of the package', async () => {
        const db = fakeDb(routes({line1: 'Chưa rõ'}, {}));
        const rows = await banKe.dropRows(db, [out({name: 'Lan', phone: '0912345678'})], ['Chưa rõ']);
        assert.match(rows[0].problems, /số nhà \/ đường "Chưa rõ"/);
    });

    it('should read only open OUTs of active hubs by default; --all adds shipped / completed ones', async () => {
        const db = fakeDb([]);
        await banKe.loadOuts(db, {from: '2026-09-01', to: '2027-01-01'});
        await banKe.loadOuts(db, {from: '2026-09-01', to: '2027-01-01', all: true});
        assert.deepEqual(db.calls[0].params[1], [22, 30, 99]);
        assert.deepEqual(db.calls[1].params[1], [99]);
        assert.match(db.calls[0].sql, /JOIN xeca_hub h ON h.warehouse = i.source AND h.active/);
    });
});

describe('YCBS-03 Gói G việc 5 — bản kê mặt hàng thiếu quy cách đóng gói', () => {
    it('should map rows and mark the source', async () => {
        const db = fakeDb([[/FROM wh_inventory_line l/, [{code: 'NUOCMAM', name: 'Nước mắm', items_per_box: null, base_unit: 'CHAI', phieu: 3, gan_nhat: '01/12/2026',
            vi_du: 'XK44, XK45', da_gan_xeca: true}]]]);
        const rows = await banKe.packRows(db, {from: '2026-09-01', to: '2027-01-01'});
        assert.deepEqual(rows, [{code: 'NUOCMAM', name: 'Nước mắm', pack: '(trống)', base_unit: 'CHAI', phieu: 3, gan_nhat: '01/12/2026', vi_du: 'XK44, XK45',
            nguon: 'Có phiếu đã gắn vận đơn XECA'}]);
        assert.match(db.calls[0].sql, /NOT \(COALESCE\(p\.items_per_box, 0\) > 0\)/);
    });
});

describe('YCBS-03 Gói G việc 5 — lệnh chỉ đọc', () => {
    it('should have no write statement in the library or the script, and run in a READ ONLY transaction', () => {
        const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        for (const f of ['../lib/ban-ke.js', '../scripts/xuat-ban-ke.js']){
            const src = strip(fs.readFileSync(path.join(__dirname, f), 'utf8'));
            assert.doesNotMatch(src, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\s/i, f);
        }
        assert.match(fs.readFileSync(path.join(__dirname, '../scripts/xuat-ban-ke.js'), 'utf8'), /BEGIN READ ONLY/);
    });

    it('should refuse unknown options (there is no write mode) and validate dates', () => {
        assert.throws(() => parseArgs(['--apply']), /Tham số lạ: --apply/);
        assert.deepEqual(parseArgs(['--from', '2026-09-01', '--all', '--out', '/tmp/x']), {out: '/tmp/x', config: 'config', all: true, from: '2026-09-01'});
        assert.throws(() => banKe.dateRange({from: '01/09/2026'}), /YYYY-MM-DD/);
        assert.deepEqual(banKe.dateRange({from: '2026-09-01', to: '2026-12-31'}), {from: '2026-09-01', to: '2027-01-01'});
        assert.deepEqual(banKe.dateRange({}, new Date('2026-12-01T03:00:00Z')), {from: '2026-09-02', to: '2027-01-01'});
    });
});

describe('YCBS-03 Gói G việc 5 — tệp CSV UTF-8 có BOM (mở bằng Excel, không cần thư viện ngoài)', () => {
    it('should quote commas, quotes and line breaks (RFC 4180) and keep numbers as numbers', () => {
        assert.equal(cell('Khối 10, TT Hưng Nguyên'), '"Khối 10, TT Hưng Nguyên"');
        assert.equal(cell('Bưu điện "Cửa Lò"'), '"Bưu điện ""Cửa Lò"""');
        assert.equal(cell('dòng 1\ndòng 2'), '"dòng 1\ndòng 2"');
        assert.equal(cell(3), '3');
        assert.equal(cell(null), '');
        assert.equal(cell('XK44'), 'XK44');
        assert.equal(cell('-'), '-', 'giá trị giữ chỗ "-" giữ nguyên');
    });

    it('should keep leading zeros and long digit strings as text, and never let data become an Excel formula', () => {
        assert.equal(cell('0000000000'), '"=""0000000000"""');
        assert.equal(cell('0912345678'), '"=""0912345678"""');
        assert.equal(cell('+84912345678'), '"=""+84912345678"""');
        assert.equal(cell('=HYPERLINK("x")'), '"=""=HYPERLINK(""""x"""")"""');
        assert.equal(cell('@SUM(A1)'), '"=""@SUM(A1)"""');
        assert.equal(cell('912345678'), '912345678', 'không có số 0 đầu, dưới 12 chữ số: để nguyên');
        assert.equal(cell('0'), '0');
    });

    it('should write title, note, header and rows with CRLF, UTF-8 with BOM', () => {
        const file = path.join(require('os').tmpdir(), `ban-ke-${process.pid}.csv`);
        writeCsv(file, 'Bản kê', 'Lập lúc 01/12/2026', [['a', 'Cột A'], ['b', 'Số điện thoại']], [{a: 'Nước mắm, chai', b: '0000000000'}]);
        const buf = fs.readFileSync(file);
        fs.unlinkSync(file);
        assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
        assert.equal(buf.subarray(3).toString('utf8'),
            'Bản kê\r\nLập lúc 01/12/2026\r\n\r\nCột A,Số điện thoại\r\n"Nước mắm, chai","=""0000000000"""\r\n');
        assert.match(toCsv('T', 'N', [['a', 'A']], []), /Không có dòng nào\r\n$/);
    });

    it('should not use aspose.cells.node nor any library outside Node and Lilog', () => {
        const src = fs.readFileSync(path.join(__dirname, '../scripts/xuat-ban-ke.js'), 'utf8');
        assert.doesNotMatch(src, /aspose/i);
        const mods = [...src.matchAll(/require\('([^']+)'\)/g)].map(m => m[1]);
        assert.deepEqual(mods.filter(m => !m.startsWith('.')).sort(), ['fs', 'path', 'pg']);
    });
});
