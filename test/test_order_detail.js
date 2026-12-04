const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {orderDetail, DetailError} = require('../lib/order-detail');

/** DB giả: trả dòng theo đoạn đầu câu SQL; ghi lại mọi câu. */
function fakeDb(s){
    const calls = [];
    const route = (sql, p) => {
        if (sql.startsWith('SELECT id, code, status, drop_point')) return s.order ? [s.order] : [];
        if (sql.startsWith('SELECT * FROM xeca_link')) return s.link ? [s.link] : [];
        if (sql.startsWith('SELECT id, code, source, destination FROM wh_inventory')) return [{id: 9, code: s.leg === 1 ? 'CK13' : 'XK43', source: 100, destination: 173}];
        if (sql.startsWith('SELECT DISTINCT ON (l.id)')) return s.rows;
        if (sql.startsWith('SELECT lo.line')) return (s.held || []).filter(h => p[0].includes(h.line));
        if (sql.startsWith('SELECT w.code, w.name, w.address, h.partner')) return p[0] === (s.leg === 1 ? 173 : 100) ? [{code: 'SN', name: 'Kho Nghi Lộc', address: 50, partner: 'Sao Nghệ'}] : [];
        if (sql.startsWith('SELECT c.code, c.name FROM wh_inventory_buyer')) return s.buyer ? [s.buyer] : [];
        if (sql.startsWith('SELECT * FROM res_address')) return p[0] === 50 ? [{line1: 'Khối 3', district: 'Nghi Lộc', province: 'Nghệ An'}]
            : [{name: 'Bưu điện Hưng Nguyên', line1: 'Khối 10', ward: 'TT Hưng Nguyên', province: 'Nghệ An'}];
        return [];
    };
    return {calls, pool: {query: async (sql, p) => { calls.push(sql.trim()); const rows = route(sql.trim(), p); return {rowCount: rows.length, rows}; }}};
}
const row = o => Object.assign({id: 57, quantity: 2, qty_base: 2, order_qty: 2, order_weight: null, kg_per_base: 25, product_code: 'GAO25',
    product_name: 'Gạo 25kg', unit_code: 'BAO', unit_name: 'Bao'}, o);

describe('YCBS-03 — chi tiết đơn hàng trên "Vận đơn gửi XECA" (Gói I mục 4, kéo lên đợt 1)', () => {
    it('should list goods with unit, quantity, weight and totals; leg 1 not shipped has no lot column', async () => {
        const db = fakeDb({leg: 1, order: {id: 47, code: 'VD48', status: 20}, link: {tp_order: 47, leg: 1, inventory: 9, xeca_code: 'KV1-261201-00173',
            xeca_status: 'hn_assigned', shipped_report_no: 0, receiver: {name: 'Lê Văn Nam', phone: '0905123456'}},
        rows: [row(), row({id: 58, product_code: 'DAU1L', product_name: 'Dầu ăn 1L', unit_code: 'THUNG', unit_name: 'Thùng', quantity: 3, qty_base: 36,
            order_qty: 3, kg_per_base: 1})]});
        const d = await orderDetail(db, '47');
        assert.deepEqual(d.lines.map(l => [l.product_code, l.product_name, l.unit, l.quantity, l.weight, l.lots]),
            [['GAO25', 'Gạo 25kg', 'Bao', 2, 50, []], ['DAU1L', 'Dầu ăn 1L', 'Thùng', 3, 36, []]]);
        // YCBS-03 Gói C tắt (mặc định, integ.xeca.handover_packs_input chưa bật): tổng chỉ có số lượng, khối lượng — như khi chưa có Gói C.
        assert.deepEqual(d.total, {quantity: 5, weight: 86});
        assert.equal(d.packs_enabled, false);
        assert.equal(d.lot_mode, null);
        assert.deepEqual(d.destination, {kind: 'hub', name: 'Kho Nghi Lộc', code: 'SN', partner: 'Sao Nghệ', address: 'Khối 3, Nghi Lộc, Nghệ An',
            receiver_name: 'Lê Văn Nam', receiver_phone: '0905123456'});
        assert.equal(d.status_text, 'Đã phân công tài xế XECA');
        assert.deepEqual([d.code, d.inventory_code, d.xeca_code], ['VD48', 'CK13', 'KV1-261201-00173']);
    });

    it('should show lot, expiry and shipped quantity of the latest stock report once leg 1 is shipped', async () => {
        const db = fakeDb({leg: 1, order: {id: 44, code: 'VD45', status: 20}, link: {tp_order: 44, leg: 1, inventory: 9, xeca_status: 'hn_accepted',
            shipped_report_no: 2, shipped_lines: [{source_line_id: '57', lot: '1', expired_date: '2027-03-31', qty: 1.5},
                {source_line_id: '57', lot: '7', expired_date: '2027-05-01', qty: 0.5}]}, rows: [row({order_weight: 50})]});
        const d = await orderDetail(db, 44);
        assert.equal(d.lot_mode, 'shipped');
        assert.deepEqual(d.lines[0].lots, [{lot: '1', expired_date: '2027-03-31', quantity: 1.5}, {lot: '7', expired_date: '2027-05-01', quantity: 0.5}]);
        assert.equal(d.lines[0].weight, 50, 'khối lượng dòng vận đơn có sẵn thì dùng');
    });

    it('should keep the ordered quantity when the shipped line was split by location (origin line keeps only the rest)', async () => {
        const db = fakeDb({leg: 1, order: {id: 44, code: 'VD45'}, link: {tp_order: 44, leg: 1, inventory: 9, xeca_status: 'hn_accepted', shipped_report_no: 0},
            rows: [row({quantity: 0.5, qty_base: 0.5, order_qty: 2})]});
        assert.deepEqual((await orderDetail(db, 44)).lines.map(l => [l.quantity, l.weight]), [[2, 50]]);
    });

    it('should show held lots in the line unit, the post office, receiver and phone for leg 2', async () => {
        const db = fakeDb({leg: 2, order: {id: 38, code: 'VD39', drop_point: 300, receiver_name: 'Nguyễn Văn Bình', receiver_phone: '0912345678'},
            link: {tp_order: 38, leg: 2, inventory: 9, xeca_status: 'assigned'}, buyer: {code: 'BDHN', name: 'Bưu điện Hưng Nguyên (khách)'},
            rows: [row({id: 52, product_code: 'NUOCMAM', unit_name: 'Thùng', quantity: 2, qty_base: 24, order_qty: 2, kg_per_base: 0.6})],
            held: [{line: 52, qty_base: 12, batch_id: 31, expired_date: '2027-01-15'}, {line: 52, qty_base: 12, batch_id: null, expired_date: null}]});
        const d = await orderDetail(db, 38);
        assert.equal(d.lot_mode, 'held');
        assert.deepEqual(d.lines[0].lots, [{lot: '31', expired_date: '2027-01-15', quantity: 1}, {lot: null, expired_date: null, quantity: 1}]);
        assert.deepEqual([d.lines[0].weight, d.total.weight], [14.4, 14.4]);
        assert.deepEqual(d.destination, {kind: 'post', name: 'Bưu điện Hưng Nguyên (khách)', code: 'BDHN', address: 'Khối 10, TT Hưng Nguyên, Nghệ An',
            receiver_name: 'Nguyễn Văn Bình', receiver_phone: '0912345678'});
        assert.equal(d.status_text, 'Đã gán tài xế giao');
    });

    it('should explain an unknown order or an order never sent, and only read', async () => {
        await assert.rejects(orderDetail(fakeDb({}), 5), e => e instanceof DetailError && /Không có vận đơn 5/.test(e.message));
        await assert.rejects(orderDetail(fakeDb({order: {id: 5, code: 'VD5'}}), 5), /VD5 chưa gửi sang XECA/);
        const src = fs.readFileSync(path.join(__dirname, '../lib/order-detail.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        assert.doesNotMatch(src, /\b(INSERT|UPDATE|DELETE)\s/i);
    });

    it('should be readable with the view permission, on every tab', () => {
        const XecaLink = require('../models/xeca.link');
        const m = Object.create(XecaLink.prototype);
        assert.equal(m.permissions().order_detail, require('../auth').VIEW.id);
        assert.equal(m.permissions().order_detail, m.permissions().list_tab);
    });
});

// Chạy trên cặp bản thử riêng đợt 3 (04/12/2026, VD105): sau khi phần treo được chốt (tay, hoặc gói tự đóng — đợt 3 việc 10), Lilog huỷ dòng gốc,
// phần đã nhận ở dòng tách -> chi tiết đơn hàng không được mất dòng hàng.
describe('Chi tiết đơn hàng — dòng gốc đã huỷ sau chốt chênh lệch vẫn hiện khi còn dòng tách', () => {
    it('should keep a cancelled origin line that still has live split lines (câu truy vấn)', async () => {
        const {orderDetail} = require('../lib/order-detail');
        let sql = '';
        const db = {pool: {query: async (s, p) => {
            const t = s.replace(/\s+/g, ' ').trim();
            if (t.startsWith('SELECT id, code, status, drop_point')) return {rows: [{id: 104, code: 'VD105', status: 80}]};
            if (t.startsWith('SELECT * FROM xeca_link')) return {rows: [{tp_order: 104, inventory: 61, leg: 1, xeca_status: 'closed', shipped_report_no: 2, shipped_lines: []}]};
            if (t.startsWith('SELECT DISTINCT ON (l.id)')){ sql = t; return {rows: [{id: 156, quantity: 24, qty_base: 24, order_qty: 72, product: 3, product_code: 'BIA330'}]}; }
            return {rows: [], rowCount: 0};
        }}};
        const d = await orderDetail(db, 104);
        assert.match(sql, /AND \(l\.status <> \$2 OR EXISTS \(SELECT 1 FROM wh_inventory_line x WHERE x\.inventory = l\.inventory AND x\.org_line_id = l\.id AND x\.id <> l\.id AND x\.status <> \$2\)\)/);
        assert.deepEqual(d.lines.map(l => [l.product_code, l.quantity]), [['BIA330', 72]], 'số lượng lúc tạo lệnh');
    });
});
