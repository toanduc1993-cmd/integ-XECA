/**
 * YCBS-03 đợt 3, Phần 2, việc 11 (C2, C3) — gói lưu số kiện và mối nối dòng gốc lúc "Xuất kho XECA", gửi XECA theo dòng gốc.
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md mục 2 (tiêu chí 11.1–11.5).
 * Đi đường thật: shipOut (lib/ship-out.js) trên Lilog giả làm đúng như Lilog: xuất một phần thì tách dòng, mỗi dòng tính lại số kiện
 * = round(số cơ bản / quy cách, 2) (C2); nhập kho thì ghi org_line_id của dòng tách về chính nó (C3).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const shipOut = require('../lib/ship-out');
const {orderDetail} = require('../lib/order-detail');
const {LINE_STATUS} = require('../lib/payload');

const S = LINE_STATUS;
const round2 = n => Math.round(n * 100) / 100;

/** VD84 / CK46: dòng 130 NUOC500 25 chai = 2,08 kiện (quy cách 12); tồn lô 110 20 chai (vị trí 1), lô 125 5 chai (vị trí 2). */
function lilog({on = false, qtyBox = 2.08, origins} = {}){
    const st = {
        link: {tp_order: 84, inventory: 46, leg: 1, xeca_request_id: 'r', xeca_status: 'hn_accepted', shipped_report_no: 0, ship_origins: origins},
        lines: [{id: 130, inventory: 46, product: 7, unit: 1, quantity: 25, qty_base: 25, qty_box: qtyBox, status: S.NEW, org_line_id: null}],
        stock: [{id: 901, location: 1, qty_instock: 20, batch_id: 110, expired_date: '2027-11-30'}, {id: 902, location: 2, qty_instock: 5, batch_id: 125, expired_date: '2027-05-31'}],
        jobs: [], sql: [],
    };
    let next = 131;
    const rows = (sql, p) => {
        if (sql.startsWith('SELECT * FROM xeca_link')) return [JSON.parse(JSON.stringify(st.link))];
        if (sql.startsWith('SELECT _value FROM res_setting')) return p[0] === 'integ.xeca.packs_by_origin' ? [{_value: on ? 'true' : 'false'}] : [];
        if (sql.startsWith('SELECT * FROM wh_inventory WHERE')) return [{id: 46, code: 'CK46', source: 1, owner: 1}];
        if (sql.startsWith('SELECT * FROM wh_inventory_line WHERE inventory')) return st.lines.map(l => Object.assign({}, l));
        if (sql.startsWith('SELECT l.id, l.product')) return st.stock.filter(s => s.qty_instock > 0).map(s => Object.assign({product: 7}, s));
        return [];
    };
    const db = {
        pool: {query: async (sql, p) => {
            const s = sql.replace(/\s+/g, ' ').trim();
            st.sql.push(s);
            if (s.startsWith('UPDATE xeca_link SET ship_origins')) st.link.ship_origins = JSON.parse(p[1]);
            if (s.startsWith('UPDATE xeca_link SET shipped_report_no')) Object.assign(st.link, {shipped_report_no: p[1], shipped_lines: JSON.parse(p[2])});
            const r = rows(s, p);
            return {rowCount: r.length, rows: r};
        }},
        getModel(name){
            if (name === 'product') return {get_base_unit: async () => ({id: 1})};
            if (name === 'wh.inventory') return {ship: async (id, lines) => {
                for (const l of lines){
                    const cur = st.lines.find(x => x.id === l.id);
                    const stock = st.stock.find(x => x.location === l.loc_from);
                    stock.qty_instock -= l._approved;
                    // Như Lilog wh.inventory.js:865, 879 — tách dòng, tính lại số kiện từng dòng (làm tròn 2 chữ số, không đối chiếu số gốc).
                    if (l._approved < cur.qty_base){
                        cur.qty_base = cur.quantity = cur.qty_base - l._approved;
                        cur.qty_box = cur.qty_box == null ? null : round2(cur.qty_base / 12);
                        st.lines.push({id: next++, inventory: 46, product: 7, unit: 1, quantity: l._approved, qty_base: l._approved, status: S.SHIPPED,
                            qty_box: cur.qty_box == null ? null : round2(l._approved / 12), org_line_id: cur.id, batch_id: stock.batch_id,
                            expired_date: stock.expired_date, loc_from: l.loc_from});
                    } else {
                        Object.assign(cur, {status: S.SHIPPED, batch_id: stock.batch_id, expired_date: stock.expired_date, loc_from: l.loc_from,
                            qty_box: cur.qty_box == null ? null : round2(cur.qty_base / 12)});
                    }
                }
            }};
            throw new Error('model lạ ' + name);
        },
    };
    return {db, st};
}
const enqueue = st => async job => { st.jobs.push(job); };
const sumBox = lines => round2(lines.reduce((s, l) => s + (l.qty_box || 0), 0));

describe('Việc 11 (C2, C3) — số kiện báo xuất kho theo dòng gốc', () => {
    it('11.1 tắt: báo xuất kho cộng số kiện dòng tách như 2.1.1 (1,67 + 0,42 = 2,09); ảnh chụp dòng gốc vẫn được lưu (11.5)', async () => {
        const w = lilog();
        const r = await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        assert.deepEqual(r.lines.map(l => [l.lot, l.qty, l.qty_box]).sort(), [['110', 20, 1.67], ['125', 5, 0.42]]);
        assert.equal(sumBox(r.lines), 2.09, 'lệch 0,01 như hiện tượng C2');
        assert.deepEqual(w.st.link.ship_origins['130'], {quantity: 25, qty_base: 25, qty_box: 2.08, lines: [130, 131]});
    });

    it('11.2 bật, VD84: lô 20 + lô 5 -> 1,66 + 0,42 = 2,08 (đúng số Lilog của dòng gốc)', async () => {
        const w = lilog({on: true});
        const r = await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        assert.deepEqual(r.lines.map(l => [l.lot, l.qty, l.qty_box]).sort(), [['110', 20, 1.66], ['125', 5, 0.42]]);
        assert.equal(sumBox(r.lines), 2.08);
        assert.deepEqual(w.st.link.shipped_lines, r.lines, 'lần báo lưu đúng số gửi XECA');
        assert.deepEqual(w.st.jobs, [{kind: 'stock_shipped', tp_order: 84, report_no: 1}]);
    });

    it('11.3 bật, dòng gốc Lilog không có số kiện: các lô để trống, không lỗi', async () => {
        const w = lilog({on: true, qtyBox: null});
        const r = await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        assert.deepEqual(r.lines.map(l => l.qty_box), [null, null]);
    });

    it('11.4 bật: sau khi Lilog ghi org_line_id của dòng tách về chính nó (VD85, C3), báo lại vẫn gom đúng dòng gốc', async () => {
        const w = lilog({on: true});
        await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        w.st.lines.find(l => l.id === 131).org_line_id = 131; // như Lilog wh.inventory.js:1231 khi nhập kho
        const link = w.st.link;
        const on = await shipOut.reportInputs(w.db, 46, link);
        const lines = shipOut.reportLines(on.groups, new Map(), on.opts);
        assert.deepEqual(lines.map(l => [l.source_line_id, l.lot, l.qty_box]).sort(), [['130', '110', 1.66], ['130', '125', 0.42]]);
        // Tắt: cách cũ — dòng tách thành "dòng gốc" riêng (131), như 2.1.1.
        const off = lilog();
        Object.assign(off.st, {link: Object.assign({}, link), lines: w.st.lines});
        const o = await shipOut.reportInputs(off.db, 46, off.st.link);
        assert.deepEqual(shipOut.reportLines(o.groups, new Map(), o.opts).map(l => l.source_line_id).sort(), ['130', '131']);
    });

    it('11.5 bật, đơn xuất kho trước bản này (không có ảnh chụp): dùng cách cũ, không lỗi', async () => {
        const w = lilog({on: true});
        await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        const link = Object.assign({}, w.st.link, {ship_origins: null});
        const ri = await shipOut.reportInputs(w.db, 46, link);
        assert.deepEqual(ri.opts, {});
        assert.equal(sumBox(shipOut.reportLines(ri.groups, new Map(), ri.opts)), 2.09);
    });

    it('chia số kiện: xuất chưa đủ dòng gốc thì không dồn phần còn lại; dòng gốc 0 số lượng -> trống', () => {
        assert.deepEqual(shipOut.splitPacks({quantity: 25, qty_box: 2.08}, [{qty: 20}]), [1.66]);
        assert.deepEqual(shipOut.splitPacks({quantity: 24, qty_box: 2}, [{qty: 8}, {qty: 8}, {qty: 8}]), [0.67, 0.67, 0.66]);
        assert.deepEqual(shipOut.splitPacks({quantity: 0, qty_box: 1}, [{qty: 0}]), [null]);
    });

    it('chưa chạy migration (thiếu cột ship_origins): xuất kho vẫn được, không lưu ảnh chụp', async () => {
        const w = lilog({on: true});
        const orig = w.db.pool.query;
        w.db.pool.query = async (sql, p) => { if (/SET ship_origins/.test(sql)) throw new Error('column "ship_origins" does not exist'); return orig(sql, p); };
        const r = await shipOut.shipOut(w.db, {}, 84, enqueue(w.st));
        assert.equal(sumBox(r.lines), 2.09, 'không có ảnh chụp -> cách cũ');
    });

    it('chi tiết đơn hàng trên Lilog: bật thì số kiện dòng gốc theo ảnh chụp (2,08), kể cả sau khi Lilog đổi mối nối', async () => {
        const run = async on => {
            const db = {pool: {query: async (sql, p) => {
                const s = sql.replace(/\s+/g, ' ').trim();
                if (s.startsWith('SELECT id, code, status, drop_point')) return {rows: [{id: 84, code: 'VD84', status: 30}]};
                if (s.startsWith('SELECT * FROM xeca_link')) return {rows: [{tp_order: 84, inventory: 46, leg: 1, xeca_status: 'picked_up', shipped_report_no: 1,
                    shipped_lines: [{source_line_id: '130', lot: '110', qty: 20}, {source_line_id: '130', lot: '125', qty: 5}],
                    ship_origins: {130: {quantity: 25, qty_base: 25, qty_box: 2.08, lines: [130, 131]}}}]};
                if (s.startsWith('SELECT id, code, source, destination FROM wh_inventory')) return {rows: [{id: 46, code: 'CK46', source: 1, destination: 2}]};
                if (s.startsWith('SELECT DISTINCT ON (l.id)')) return {rows: [{id: 130, quantity: 5, qty_base: 5, order_qty: 25, product: 7, product_code: 'NUOC500',
                    kg_per_base: 0.52, box_family: 0.42, box_product: 2.09}]};
                if (s.startsWith('SELECT _value FROM res_setting')) return {rowCount: 1, rows: [{_value: p[0] === 'integ.xeca.packs_by_origin' ? String(on) : 'true'}]};
                return {rows: []};
            }}};
            return (await orderDetail(db, 84)).lines[0].qty_box;
        };
        assert.equal(await run(false), 2.09, 'tắt: cách cũ (cộng mọi dòng cùng mặt hàng)');
        assert.equal(await run(true), 2.08);
    });
});
