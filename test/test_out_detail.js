/**
 * YCBS-03 đợt 3, Gói I (mục 7.1–7.3) — bảng chi tiết mặt hàng khi chọn phiếu xuất kho có sẵn ở "Tạo yêu cầu XECA" chặng 2
 * (lib/create-request.js outDetail, previewOut). Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-I-chi-tiet-mat-hang.md.
 * Đường thật: previewOut (đúng hàm màn hình gọi) trên Lilog giả: dòng phiếu, danh mục sản phẩm, tồn theo lô (cùng câu truy vấn khi giữ lô).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../lib/create-request');

// Phiếu xuất kho XK2 ở kho trung chuyển 173: NUOC500 25 chai (2,08 kiện), DUONG1 40 túi (thiếu quy cách), MUOI1 2 gói (thiếu khối lượng).
const LINES = [
    {id: 31, product: 6, quantity: 25, qty_base: 25, qty_box: 2.08, status: 1, product_code: 'NUOC500', product_name: 'Nước suối 500ml', weight: 0.52, items_per_box: 12, unit_code: 'CHAI', unit_name: 'Chai'},
    {id: 32, product: 5, quantity: 40, qty_base: 40, qty_box: null, status: 1, product_code: 'DUONG1', product_name: 'Đường 1kg', weight: 1, items_per_box: null, unit_code: 'TUI', unit_name: 'Túi'},
    {id: 33, product: 7, quantity: 2, qty_base: 2, qty_box: null, status: 1, product_code: 'MUOI1', product_name: 'Muối 1kg', weight: null, items_per_box: 10, unit_code: 'GOI', unit_name: 'Gói'},
];
// Tồn tại kho trung chuyển theo FEFO: NUOC500 lô 143 (5, HSD 30/04/2027) rồi lô 129 (140); DUONG1 lô 67 có hạn; MUOI1 chỉ có lô không hạn dùng.
const STOCK = {
    6: [{id: 901, location: 1, qty_instock: 5, batch_id: 143, expired_date: '2027-04-30'}, {id: 902, location: 1, qty_instock: 140, batch_id: 129, expired_date: '2027-12-31'}],
    5: [{id: 903, location: 1, qty_instock: 235, batch_id: 67, expired_date: '2027-09-30'}],
    7: [{id: 904, location: 1, qty_instock: 96, batch_id: 111, expired_date: null}],
};

function fake({on = true, blockPack = false, packaging = false} = {}){
    const setting = {'integ.xeca.out_detail_table': on, 'integ.xeca.block_missing_pack': blockPack, 'integ.xeca.packs_from_packaging': packaging};
    const routes = [
        ['SELECT id, code, owner, operation FROM wh_inventory', [{id: 900, code: 'XK2', owner: 1, operation: 2}]],
        ['SELECT id, source, owner FROM wh_inventory', [{id: 900, source: 173, owner: 1}]],
        ['SELECT * FROM wh_inventory_buyer', [{id: 900, customer: 9, shipto: 300, name: 'Lê Văn Nam', phone: '0912345678'}]],
        ['SELECT c.id, c.name, c.contact_number', [{id: 9, name: 'Bưu điện TP Vinh', address: 300, contact_number: '0912345678'}]],
        ['SELECT * FROM res_address', [{id: 300, name: 'Bưu điện TP Vinh', line1: '2 Nguyễn Thị Minh Khai', province: 'Nghệ An'}]],
        ['SELECT _value FROM res_setting', p => (p[0] in setting ? [{_value: String(setting[p[0]])}] : [])],
        ['SELECT l.id, l.product, l.quantity, l.qty_base, l.qty_box', LINES],
        ['SELECT l.id, l.location', p => (STOCK[p[1]] || []).map(r => Object.assign({}, r))],
    ];
    const query = async (sql, params) => {
        const s = sql.trim().replace(/\s+/g, ' ');
        for (const [prefix, fn] of routes) if (s.startsWith(prefix)){ const rows = typeof fn === 'function' ? fn(params) : fn; return {rowCount: rows.length, rows}; }
        return {rowCount: 0, rows: []};
    };
    return {context: {user: {username: 'vanhanh.btcom'}}, _user_can: () => true,
        db: {pool: {query}, getModel: () => ({has_access: async () => true})}};
}

describe('Gói I (7.1–7.3) — chi tiết mặt hàng khi chọn phiếu xuất kho', () => {
    it('tắt (mặc định): dữ liệu trả về như cũ, không có bảng', async () => {
        const p = await C.previewOut(fake({on: false}), {inventory: 900});
        assert.equal('detail' in p, false);
        assert.equal(p.point_name, 'Bưu điện TP Vinh');
    });

    it('7.1: mã, tên, đơn vị, số lượng, quy cách, số kiện (số Lilog), khối lượng, lô và hạn dùng dự kiến theo FEFO; dòng tổng', async () => {
        const d = (await C.previewOut(fake(), {inventory: 900})).detail;
        const n = d.lines[0];
        assert.deepEqual([n.product_code, n.product_name, n.unit, n.quantity, n.items_per_box, n.qty_box, n.weight],
            ['NUOC500', 'Nước suối 500ml', 'Chai', 25, 12, 2.08, 13]);
        assert.deepEqual(n.lots, [{lot: '143', expired_date: '2027-04-30', quantity: 5}, {lot: '129', expired_date: '2027-12-31', quantity: 20}],
            'hết hạn trước xuất trước, đúng cách giữ lô khi tạo lệnh');
        assert.deepEqual(d.total, {quantity: 67, qty_box: null, weight: 53}, 'có dòng chưa có số kiện -> tổng số kiện trống');
    });

    it('7.3: đánh dấu đỏ thiếu quy cách (cảnh báo / chặn theo thiết lập), thiếu khối lượng (chặn), không có lô có hạn dùng (chặn)', async () => {
        const d = (await C.previewOut(fake(), {inventory: 900})).detail;
        assert.deepEqual(d.lines[0].problems, []);
        assert.deepEqual(d.lines[1].problems, [{text: 'thiếu quy cách đóng gói', block: false}]);
        assert.deepEqual(d.lines[2].problems.map(p => [p.block, /thiếu khối lượng|chưa đủ lô có hạn dùng/.test(p.text)]), [[true, true], [true, true]]);
        assert.match(d.lines[2].problems[1].text, /tồn khả dụng có hạn dùng 0 — thiếu 2 .*chưa đủ lô có hạn dùng để giữ/);
        assert.equal(d.blocked, true);
        const b = (await C.previewOut(fake({blockPack: true}), {inventory: 900})).detail;
        assert.deepEqual(b.lines[1].problems, [{text: 'thiếu quy cách đóng gói', block: true}], 'bật chặn thiếu quy cách');
    });

    it('bật gói tính (việc 12): dòng trống số kiện có quy cách -> số tính kèm dấu', async () => {
        const d = (await C.previewOut(fake({packaging: true}), {inventory: 900})).detail;
        assert.deepEqual([d.lines[2].qty_box, d.lines[2].pack_estimated, d.lines[1].qty_box], [0.2, true, null]);
    });

    it('7.2 và màn hình: cột "Lô, hạn dùng (dự kiến)", mỗi lô ghi "(dự kiến)", bảng chỉ hiện khi máy chủ trả detail', () => {
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'request-new.pug'), 'utf8');
        assert.match(pug, /\.kt-portlet__body\(v-if="form\.inventory && preview && preview\.detail"\)/);
        assert.match(pug, /th Lô, hạn dùng \(dự kiến\)/);
        assert.match(pug, /Lô \{\{x\.lot \|\| '—'\}\} · HSD \{\{x\.expired_date \|\| 'thiếu'\}\} · \{\{numFmt\(x\.quantity\)\}\} \(dự kiến\)/);
        assert.match(pug, /div\.kt-font-danger\(v-for="p in l\.problems"/);
    });
});
