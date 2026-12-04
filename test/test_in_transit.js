/**
 * YCBS-03 đợt 3, Gói E phần 1 (tài liệu mục 9.1) — "Hàng đang đi đường" (lib/in-transit.js, models/xeca.link.js in_transit, menu, CSV).
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-E-hang-dang-di-duong.md.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const T = require('../lib/in-transit');
const {LINE_STATUS} = require('../lib/payload');

const ROWS = [
    // VD105 chặng 1: BIA330 24 lon còn đi (lô 65), GAO25 2 bao (lô 1, chưa có số kiện)
    {tp_order: 104, order_code: 'VD105', leg: 1, xeca_code: 'KV1-261204-00336', xeca_status: 'in_transit', partner: 'Sao Nghệ', inventory_code: 'CK61',
        from_code: 'HN', from_name: 'Kho tổng HN', hub_name: 'Kho Nghi Lộc', line: 1, quantity: 24, qty_base: 24, qty_box: 1, batch_id: 65,
        expired_date: '2027-06-30', shipped_at: '2026-12-04T02:00:00Z', product_code: 'BIA330', product_name: 'Bia lon', kg_per_base: 0.36, unit_code: 'LON'},
    {tp_order: 104, order_code: 'VD105', leg: 1, xeca_code: 'KV1-261204-00336', xeca_status: 'in_transit', partner: 'Sao Nghệ', inventory_code: 'CK61',
        from_code: 'HN', from_name: 'Kho tổng HN', hub_name: 'Kho Nghi Lộc', line: 2, quantity: 2, qty_base: 2, qty_box: null, batch_id: 1,
        expired_date: '2027-03-31', shipped_at: '2026-12-04T02:01:00Z', product_code: 'GAO25', product_name: 'Gạo 25kg', kg_per_base: 25, unit_code: 'BAO'},
    // VD88 chặng 2: BIA330 cùng lô đi bưu điện
    {tp_order: 87, order_code: 'VD88', leg: 2, xeca_code: 'KV2-261201-00321', xeca_status: 'shipped', partner: 'Sao Nghệ', inventory_code: 'XK40',
        from_code: 'SN', hub_name: 'Kho Nghi Lộc', post_name: 'Bưu điện Cửa Lò', line: 3, quantity: 12, qty_base: 12, qty_box: 0.5, batch_id: 65,
        expired_date: '2027-06-30', shipped_at: '2026-12-01T13:00:00Z', product_code: 'BIA330', product_name: 'Bia lon', kg_per_base: 0.36, unit_code: 'LON'},
];

describe('Gói E phần 1 — dữ liệu', () => {
    it('nguồn: dòng "Đã xuất" của đơn đối tác đã xác nhận; không đơn chờ xác nhận, bị từ chối, đã huỷ; chặng 2 bỏ đơn đã giao xong', async () => {
        let call;
        const db = {pool: {query: async (sql, p) => { call = {sql: sql.replace(/\s+/g, ' '), p}; return {rows: []}; }}};
        await T.rows(db, {leg: 2, hub: 'h1', product: 'BIA', from: '2026-12-01', to: '2026-12-04'});
        assert.equal(call.p[0], LINE_STATUS.SHIPPED);
        assert.ok(!call.p[1].includes('waiting_confirm') && !call.p[1].includes('rejected') && !call.p[1].includes('cancelled'));
        assert.deepEqual(call.p[2], ['delivered', 'completed', 'archived', 'returned', 'cancelled']);
        assert.match(call.sql, /COALESCE\(o\.status, 0\) <> \$4 AND \(k\.leg = 1 OR NOT \(k\.xeca_status = ANY\(\$3::text\[\]\)\)\)/);
        assert.deepEqual(call.p.slice(4), [2, 'h1', '%BIA%', '2026-12-01', '2026-12-04']);
    });

    it('theo mặt hàng: gộp mặt hàng + lô + hạn dùng, số lượng, số kiện (trống nếu có dòng chưa có số), số vận đơn', () => {
        const p = T.byProduct(ROWS);
        assert.deepEqual(p.map(x => [x.product_code, x.lot, x.quantity, x.qty_box, x.order_count, x.orders]),
            [['BIA330', '65', 36, 1.5, 2, ['VD105', 'VD88']], ['GAO25', '1', 2, null, 1, ['VD105']]]);
    });

    it('theo vận đơn: chặng, kho đi, nơi đến, ngày xuất (mới nhất), số dòng, số kiện, khối lượng', () => {
        const o = T.byOrder(ROWS);
        assert.deepEqual(o.map(x => [x.order_code, x.leg, x.from, x.to, x.shipped_date, x.lines, x.qty_box, x.weight, x.status_text]), [
            ['VD105', 1, 'Kho tổng HN', 'Kho Nghi Lộc', '2026-12-04', 2, null, 58.64, 'Đang về kho Sao Nghệ'],
            ['VD88', 2, 'Kho Nghi Lộc', 'Bưu điện Cửa Lò', '2026-12-01', 1, 0.5, 4.32, 'Đã xuất kho – đang giao']]);
    });

    it('xuất Excel (CSV UTF-8 có BOM): tiêu đề tiếng Việt, số dùng dấu phẩy thập phân, ô có dấu phẩy được bao', async () => {
        const db = {pool: {query: async () => ({rows: ROWS})}};
        const text = await T.exportCsv(db, {}, 'product');
        assert.ok(text.startsWith('﻿Mã hàng,Tên hàng,Lô,Hạn dùng,Đơn vị,Số lượng,Số kiện,Số vận đơn,Vận đơn\r\n'));
        assert.match(text, /BIA330,Bia lon,65,2027-06-30,LON,36,"1,5",2,VD105 VD88\r\nGAO25,Gạo 25kg,1,2027-03-31,BAO,2,,1,VD105\r\n/);
        assert.equal(T.csv([['a', 'A']], [{a: 'x, "y"'}]), '﻿A\r\n"x, ""y"""\r\n');
        const byOrder = await T.exportCsv(db, {}, 'order');
        assert.match(byOrder, /^﻿Vận đơn,Chặng,Mã XECA,Trạng thái XECA,Kho đi,Nơi đến,Ngày xuất,Số dòng,Số kiện,Khối lượng \(kg\)\r\n/);
    });
});

describe('Gói E phần 1 — tắt mặc định (menu, trang, hàm) như 2.1.1', () => {
    it('menu: tắt không có mục; bật có "Hàng đang đi đường" sau "Vận đơn gửi XECA"', async () => {
        const core = require('template-core');
        const regs = [];
        const orig = core.modules.get;
        core.modules.get = name => (name === 'transport' ? {nav: {register: x => regs.push(x)}} : orig.call(core.modules, name));
        try {
            const root = require('../index');
            const dbOf = on => ({pool: {query: async (sql, p) => ({rowCount: 1, rows: [{_value: p[0] === 'integ.xeca.in_transit_screen' ? String(on) : 'false'}]})}});
            assert.deepEqual(await root._registerNav(dbOf(false)), ['integ-xeca-request-new', 'integ-xeca-links', 'integ-xeca-lot-proposals', 'integ-xeca-hubs']);
            assert.deepEqual(await root._registerNav(dbOf(true)), ['integ-xeca-request-new', 'integ-xeca-links', 'integ-xeca-in-transit', 'integ-xeca-lot-proposals', 'integ-xeca-hubs']);
        } finally {
            core.modules.get = orig;
        }
    });

    it('hàm in_transit từ chối khi tắt; trang và tệp CSV trả 404 khi tắt (index.js)', async () => {
        const XecaLink = require('../models/xeca.link');
        const m = Object.create(XecaLink.prototype);
        m.pool = {query: async () => ({rowCount: 0, rows: []})};
        await assert.rejects(m.in_transit({}), /Chưa bật màn "Hàng đang đi đường"/);
        const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        assert.match(src, /rt\.get\('integ-xeca-in-transit', '\/in-transit', \[inTransitOn, render\('in-transit', p\.VIEW\)\]\);/);
        assert.match(src, /rt\.get\('integ-xeca-in-transit-csv', '\/in-transit\.csv', \[inTransitOn, async function/);
    });

    it('trang dựng được (Pug) với hai cách xem, bộ lọc, nút Xuất Excel', () => {
        const pug = require('pug');
        const f = path.join(__dirname, '..', 'views', 'in-transit.pug');
        const html = pug.render(fs.readFileSync(f, 'utf8').replace(/^extends \/layout\n/, ''), {filename: f, url: n => '/' + n});
        for (const t of ['Theo mặt hàng', 'Theo vận đơn', 'Xuất Excel', 'Mọi chặng', 'Mọi kho trung chuyển', 'Ngày xuất', 'Số vận đơn']) assert.ok(html.includes(t), t);
    });
});

// YCBS-03 đợt 3, Gói E phần 2 (mục 9.2.2–9.2.3): cột vị trí hàng lấy từ XECA. Câu trả lời của cổng: tệp mẫu do XECA sinh
// (modules/xeca-khovan/test/test_locations.js -> test/fixtures/dot3-goi-e/locations.json).
describe('Gói E phần 2 — vị trí hàng từ XECA', () => {
    const LOC = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dot3-goi-e', 'locations.json'), 'utf8'));
    const orders = () => [{tp_order: 104, order_code: 'VD105'}, {tp_order: 87, order_code: 'VD88'}, {tp_order: 5, order_code: 'VD5'}];

    it('gắn bên giữ hàng, người giữ, bước, mốc, cảnh báo vào từng vận đơn; vận đơn XECA không có thì trống; không chép số điện thoại', async () => {
        const o = orders();
        const r = await T.attachLocations(o, {locations: async ids => { assert.deepEqual(ids, [104, 87, 5]); return LOC; }});
        assert.deepEqual(r, {});
        assert.deepEqual([o[0].location.holder_text, o[0].location.holder_name, o[0].location.step], ['Tài xế XECA', 'Nguyễn Văn Hải (XECA)', 7]);
        assert.equal(o[1].location.holder_text, 'Tài xế đối tác');
        assert.equal(o[2].location, null);
        assert.doesNotMatch(JSON.stringify(o), /phone|mobile/);
    });

    it('9.2.3: XECA tắt / lỗi mạng / XECA cũ -> phần 1 vẫn hiện, báo "Chưa lấy được vị trí từ XECA, bấm tải lại"', async () => {
        const o = orders();
        assert.deepEqual(await T.attachLocations(o, {locations: async () => { throw new Error('connect ECONNREFUSED'); }}),
            {location_error: 'Chưa lấy được vị trí từ XECA, bấm tải lại'});
        assert.deepEqual(await T.attachLocations(o, null), {location_error: 'Chưa lấy được vị trí từ XECA, bấm tải lại'});
        assert.equal(o[0].order_code, 'VD105', 'dữ liệu phần 1 giữ nguyên');
    });

    it('nhiều hơn 200 vận đơn: gọi theo lô 200', async () => {
        const many = Array.from({length: 450}, (_, i) => ({tp_order: i + 1}));
        const sizes = [];
        await T.attachLocations(many, {locations: async ids => { sizes.push(ids.length); return {items: []}; }});
        assert.deepEqual(sizes, [200, 200, 50]);
    });

    it('thiết lập tắt (mặc định): không gọi XECA, không có cột', async () => {
        const db = {pool: {query: async () => ({rowCount: 0, rows: []})}};
        const v = await T.view(db, {}, {provider: {locations: async () => { throw new Error('không được gọi'); }}});
        assert.equal('location_enabled' in v, false);
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'in-transit.pug'), 'utf8');
        assert.match(pug, /th\(v-if="data\.location_enabled"\) Vị trí \(XECA\)/);
    });
});
