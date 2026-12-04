const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const S = require('../lib/link-status');

describe('YCBS-03 Gói H — nhóm trạng thái XECA, thẻ, tên tiếng Việt', () => {
    it('should put each status in exactly one tab; confirmed = every status after waiting, except rejected / cancelled', () => {
        assert.equal(S.tabOf('waiting_confirm'), 'waiting');
        assert.equal(S.tabOf('rejected'), 'rejected');
        for (const s of ['confirmed', 'scheduled', 'hn_accepted', 'picked_up', 'closed', 'shipped', 'delivered', 'completed', 'archived']){
            assert.equal(S.tabOf(s), 'confirmed', s);
            assert.ok(S.isConfirmed(s), s);
        }
        for (const s of [null, undefined, '', 'cancelled', 'trạng-thái-lạ']) assert.equal(S.tabOf(s), 'other', String(s));
        for (const s of ['waiting_confirm', 'rejected', 'cancelled', null]) assert.ok(!S.isConfirmed(s), String(s));
        // Vận đơn Lilog đã huỷ (99) luôn ở "Chưa gửi / đã huỷ", kể cả khi XECA chưa nhận sự kiện huỷ (xeca_status vẫn rejected).
        for (const s of ['rejected', 'waiting_confirm', 'confirmed']) assert.equal(S.tabOf(s, 99), 'other', s);
        assert.equal(S.tabOf('rejected', 20), 'rejected');
        assert.equal(S.DEFAULT_TAB, 'confirmed');
    });

    it('should name statuses like XECA, with the partner of the hub', () => {
        assert.equal(S.statusText('waiting_confirm', 'Sao Nghệ'), 'Chờ Sao Nghệ xác nhận');
        assert.equal(S.statusText('rejected', 'Sao Nghệ'), 'Sao Nghệ từ chối');
        assert.equal(S.statusText('confirmed'), 'Đối tác đã xác nhận');
        assert.equal(S.statusText(null), 'Chưa gửi XECA');
        assert.equal(S.statusText('lạ'), 'lạ');
    });

    it('should explain why shipping is blocked', () => {
        assert.equal(S.notConfirmedError({xeca_status: 'hn_accepted'}), null);
        assert.equal(S.notConfirmedError({xeca_status: 'waiting_confirm'}), 'Đối tác chưa xác nhận');
        assert.equal(S.notConfirmedError({xeca_status: null}), 'Đối tác chưa xác nhận');
        assert.equal(S.notConfirmedError({xeca_status: 'rejected', reject_reason: 'Thiếu xe'}), 'Đối tác đã từ chối: Thiếu xe — huỷ hoặc gửi lại vận đơn');
        assert.equal(S.notConfirmedError({xeca_status: 'cancelled'}), 'Đơn XECA đã huỷ');
    });

    it('should build SQL for each tab; "other" = empty or unknown status', () => {
        assert.deepEqual(S.tabWhere('rejected'), {sql: 'k.xeca_status = ANY($1::text[]) AND COALESCE(o.status, 0) <> 99', params: [['rejected']]});
        const o = S.tabWhere('other');
        assert.match(o.sql, /^\(o\.status = 99 OR k\.xeca_status IS NULL OR NOT/);
        assert.ok(o.params[0].includes('waiting_confirm') && o.params[0].includes('rejected') && !o.params[0].includes('cancelled'));
        assert.deepEqual(S.tabWhere('không-có').params, S.tabWhere('confirmed').params, 'thẻ lạ -> mặc định');
    });

    // Bảng tên chép từ XECA — so khoá khi chạy cạnh mã XECA (thư mục packages/integ-xeca của xecakhovan); chạy trong Lilog thì bỏ qua.
    // Đọc dạng văn bản, không require ra ngoài gói.
    const xecaFile = path.resolve(__dirname, '../../../modules/xeca-khovan/lib/state-machine.js');
    it('should keep the same status names as XECA (STATUS_TEXT_TPL)', {skip: !fs.existsSync(xecaFile) && 'không có mã XECA cạnh gói'}, () => {
        const src = fs.readFileSync(xecaFile, 'utf8');
        const block = src.slice(src.indexOf('const STATUS_TEXT_TPL = {'), src.indexOf('};', src.indexOf('const STATUS_TEXT_TPL = {')));
        const xeca = Object.fromEntries([...block.matchAll(/^\s+(\w+): '([^']*)',/gm)].map(m => [m[1], m[2]]));
        assert.deepEqual(S.STATUS_TEXT_TPL, xeca);
    });
});

describe('YCBS-03 Gói H — model xeca.link: danh sách theo thẻ, số đếm', () => {
    const XecaLink = require('../models/xeca.link');
    function model(rows){
        const calls = [];
        const m = Object.create(XecaLink.prototype);
        // Đọc thiết lập (đợt 3: integ.xeca.links_by_owner, mặc định tắt) không tính vào danh sách câu truy vấn.
        m.pool = {query: async (sql, params) => {
            if (/FROM res_setting/.test(sql)) return {rowCount: 0, rows: []};
            calls.push({sql, params}); return {rows: rows(sql)};
        }};
        return {m, calls};
    }

    it('should count every tab with the same filter as the list', async () => {
        const {m, calls} = model(() => [{xeca_status: 'waiting_confirm', order_status: 20, n: 2}, {xeca_status: 'rejected', order_status: 20, n: 1},
            {xeca_status: 'confirmed', order_status: 20, n: 3}, {xeca_status: 'closed', order_status: 30, n: 4}, {xeca_status: null, order_status: 1, n: 1},
            {xeca_status: 'cancelled', order_status: 99, n: 2}, {xeca_status: 'rejected', order_status: 99, n: 5}]);
        const c = await m.tab_counts({filter: '2'});
        assert.deepEqual([c.waiting, c.rejected, c.confirmed, c.other], [2, 1, 7, 8]);
        // Gói J: số đơn tài xế báo thiếu chờ duyệt, cùng bộ lọc.
        assert.match(calls[1].sql, /shortage->>'state' = 'pending'[\s\S]*AND k\.leg = \$1/);
        assert.match(calls[0].sql, /AND k\.leg = \$1/);
        assert.deepEqual(calls[0].params, [2]);
    });

    it('should list a tab with Vietnamese status, partner and the unfinished-cancel flag', async () => {
        const {m, calls} = model(() => [{tp_order: 8, xeca_status: 'cancelled', tp_order_status: 99, has_held: true, partner: 'Sao Nghệ'}]);
        const r = await m.list_tab({tab: 'other', filter: 'error'});
        assert.equal(r[0].status_text, 'Đã huỷ');
        assert.equal(r[0].cancel_unfinished, true);
        assert.equal(r[0].tab, 'other');
        assert.match(calls[0].sql, /\(o\.status = 99 OR k\.xeca_status IS NULL OR NOT \(k\.xeca_status = ANY\(\$1::text\[\]\)\)\) AND k\.last_error IS NOT NULL/);
        await m.list_tab({});
        assert.deepEqual(calls.filter(c => /FROM xeca_link k/.test(c.sql))[1].params, [S.CONFIRMED_STATUSES], 'mặc định thẻ Đã xác nhận');
    });

    it('should refuse the generic "Gửi lại" for a rejected order (reason required)', async () => {
        const {m} = model(() => [{xeca_status: 'rejected'}]);
        await assert.rejects(m.resend(8), /Gửi lại không sửa/);
    });
});

describe('YCBS-03 Gói H — nút "Gửi lại" chỉ khi lần gửi gần nhất bị lỗi; đơn đã xác nhận thì không', () => {
    const shipped = {leg: 1, shipped_report_no: 1, shipped_lines: [{source_line_id: '11', lot: 'A', qty: 3}]};
    it('should allow resend only after a failed send, never re-sending a confirmed order as an update', () => {
        assert.match(S.resendBlock(null), /chưa gửi sang XECA/);
        assert.match(S.resendBlock({leg: 2, xeca_status: 'waiting_confirm', xeca_request_id: 'r'}, 20), /không lỗi/);
        assert.equal(S.resendBlock({leg: 2, xeca_status: null, last_error: 'PROVIDER_NOT_CONFIGURED'}, 20), null, 'chưa gửi được lần nào');
        assert.equal(S.resendBlock({leg: 2, xeca_status: 'waiting_confirm', xeca_request_id: 'r', last_error: 'mạng'}, 20), null);
        assert.match(S.resendBlock({leg: 2, xeca_status: 'rejected', xeca_request_id: 'r', last_error: 'x'}, 20), /Gửi lại không sửa/);
        for (const st of ['confirmed', 'scheduled', 'hn_accepted', 'assigned']){
            assert.match(S.resendBlock({leg: 2, xeca_status: st, xeca_request_id: 'r', last_error: 'transport_request.shipped: QTY_MISMATCH'}, 20),
                /Đối tác đã xác nhận — gửi lại sẽ đưa đơn XECA về "Chờ đối tác xác nhận" và gỡ tài xế/, st);
        }
        assert.equal(S.resendBlock({leg: 2, xeca_status: 'confirmed', xeca_request_id: 'r', last_error: 'huỷ chưa tới'}, 99), null, 'gửi lại lệnh huỷ');
    });

    it('should resend the stock report of a shipped leg-1 order only while XECA has not taken it', () => {
        assert.match(S.resendBlock(Object.assign({xeca_status: 'hn_accepted', xeca_request_id: 'r'}, shipped), 20), /XECA đã nhận báo xuất kho/);
        assert.equal(S.resendBlock(Object.assign({xeca_status: 'hn_accepted', ship_report_error: 'BÁO XUẤT KHO: LOCKED'}, shipped), 20), null);
        assert.equal(S.shipReportPending(Object.assign({ship_report_error: 'LOCKED'}, shipped)), true);
        assert.equal(S.shipReportPending(Object.assign({ship_report_error: 'LOCKED'}, shipped, {shipped_lines: []})), false);
        assert.equal(S.shipReportPending(shipped), false);
    });

    function model(rows, setting){
        const calls = [];
        const m = Object.create(require('../models/xeca.link').prototype);
        m.pool = {query: async (sql, params) => {
            // Thiết lập đợt 3 integ.xeca.links_by_owner giữ tắt (kiểm riêng ở test_links_by_owner.js); không tính vào danh sách câu truy vấn.
            if (/FROM res_setting/.test(sql) && params[0] === 'integ.xeca.links_by_owner') return {rowCount: 0, rows: []};
            calls.push({sql, params});
            if (/FROM res_setting/.test(sql)) return {rowCount: setting ? 1 : 0, rows: setting ? [{_value: setting}] : []};
            return {rows: rows(sql)};
        }};
        return {m, calls};
    }

    it('should refuse "Gửi lại" on the server for a confirmed order and when nothing failed', async () => {
        const {m} = model(() => [{leg: 2, xeca_status: 'hn_assigned', xeca_request_id: 'r', last_error: 'x', order_status: 20}]);
        await assert.rejects(m.resend(8), /Đối tác đã xác nhận/);
        const ok = model(() => [{leg: 2, xeca_status: 'waiting_confirm', xeca_request_id: 'r', last_error: null, order_status: 20}]);
        await assert.rejects(ok.m.resend(8), /không cần gửi lại/);
    });

    it('should flag rows: waiting for the XECA driver (setting on), stock report not taken, resend allowed', async () => {
        const rows = () => [
            {tp_order: 1, leg: 1, xeca_status: 'hn_assigned', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 0},
            {tp_order: 2, leg: 1, xeca_status: 'hn_accepted', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 0, driver_accepted_at: '2026-12-01T03:00:00Z'},
            Object.assign({tp_order: 3, xeca_status: 'scheduled', xeca_request_id: 'r', tp_order_status: 20, ship_report_error: 'BÁO XUẤT KHO: LOCKED',
                last_error: 'BÁO XUẤT KHO: LOCKED'}, shipped),
            {tp_order: 4, leg: 2, xeca_status: 'confirmed', xeca_request_id: 'r', tp_order_status: 20, last_error: 'x'},
        ];
        const on = await model(rows, 'true').m.list_tab({tab: 'confirmed'});
        assert.deepEqual(on.map(r => [r.tp_order, r.require_driver, r.driver_wait, r.ship_report_pending, r.can_resend]),
            [[1, true, true, false, false], [2, true, false, false, false], [3, true, false, true, true], [4, true, false, false, false]]);
        const off = await model(rows, 'false').m.list_tab({tab: 'confirmed'});
        assert.deepEqual(off.map(r => [r.require_driver, r.driver_wait]), [[false, false], [false, false], [false, false], [false, false]]);
    });

    it('should flag "Xuất kho XECA" as blocked for leg 1 orders past pickup (lỗi lab 03/12 số 4)', async () => {
        const rows = () => [
            {tp_order: 1, leg: 1, xeca_status: 'hn_accepted', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 0},
            {tp_order: 2, leg: 1, xeca_status: 'picked_up', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 1, shipped_lines: []},
            {tp_order: 3, leg: 1, xeca_status: 'in_transit', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 0, partner: 'Sao Nghệ'},
            {tp_order: 4, leg: 2, xeca_status: 'shipped', xeca_request_id: 'r', tp_order_status: 20},
        ];
        const r = await model(rows, 'false').m.list_tab({tab: 'confirmed'});
        assert.deepEqual(r.map(x => x.ship_out_block === null), [true, false, false, true]);
        assert.match(r[2].ship_out_block, /^Đơn XECA đang ở "Đang về kho Sao Nghệ" — tài xế XECA đã nhận hàng/);
    });

    it('should offer "Huỷ" for orders whose send failed before reaching XECA, with a hint for missing weight (lỗi lab 03/12 số 5)', async () => {
        const rows = () => [
            {tp_order: 1, leg: 1, xeca_status: null, xeca_request_id: null, tp_order_status: 20, last_error: 'XECA_PAYLOAD_INVALID | Dòng SP1: thiếu khối lượng (kg)'},
            {tp_order: 2, leg: 2, xeca_status: null, xeca_request_id: null, tp_order_status: 1, last_error: 'TẠO YÊU CẦU: lỗi giữ lô'},
            {tp_order: 3, leg: 1, xeca_status: 'confirmed', xeca_request_id: 'r', tp_order_status: 20, last_error: 'x'},
            {tp_order: 4, leg: 1, xeca_status: null, xeca_request_id: null, tp_order_status: 99, last_error: 'y'},
        ];
        const r = await model(rows, 'false').m.list_tab({tab: 'other'});
        assert.deepEqual(r.map(x => [x.tp_order, x.can_cancel_unsent, x.missing_weight]), [[1, true, true], [2, true, false], [3, false, false], [4, false, false]]);
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /button[^\n]*\(v-if="canCreate && r\.can_cancel_unsent", @click="cancelRejected\(r\)"/);
        assert.match(pug, /div\.kt-font-muted\(v-if="r\.missing_weight"[^)]*\) Bổ sung khối lượng trên danh mục sản phẩm/);
    });

    // Lỗi kiểm thử lab 03/12/2026 số 6: "Chốt chênh lệch" hiện cả khi chưa xuất kho.
    it('should allow "Chốt chênh lệch" only after ship-out and hub stock-in, with lines still unreceived', () => {
        const shippedLink = o => Object.assign({leg: 1, shipped_report_no: 1, shipped_lines: [{source_line_id: '1', qty: 2}]}, o);
        assert.match(S.closeShortageBlock({leg: 2, xeca_status: 'closed'}, true), /chặng 1/);
        assert.match(S.closeShortageBlock({leg: 1, xeca_status: 'hn_accepted', shipped_report_no: 0}, true), /^Chưa "Xuất kho XECA"/);
        assert.match(S.closeShortageBlock(shippedLink({xeca_status: 'in_transit', partner: 'Sao Nghệ'}), true),
            /^Đơn XECA đang ở "Đang về kho Sao Nghệ" — chỉ chốt chênh lệch sau khi kho trung chuyển nhập kho xong/);
        for (const st of ['picked_up', 'awaiting_handover', 'handed_over', 'awaiting_stock_in']) assert.ok(S.closeShortageBlock(shippedLink({xeca_status: st}), true), st);
        assert.match(S.closeShortageBlock(shippedLink({xeca_status: 'closed'}), false), /Không có dòng đã xuất nào chờ nhận/);
        for (const st of S.STOCKED_STATUSES) assert.equal(S.closeShortageBlock(shippedLink({xeca_status: st}), true), null, st);
    });

    it('should flag can_close_shortage on the list and gate the button and the server call on it', async () => {
        const shipped = {shipped_report_no: 1, shipped_lines: [{source_line_id: '1', qty: 2}]};
        const rows = () => [
            {tp_order: 1, leg: 1, xeca_status: 'hn_accepted', xeca_request_id: 'r', tp_order_status: 20, shipped_report_no: 0, has_unreceived: false},
            Object.assign({tp_order: 2, leg: 1, xeca_status: 'in_transit', xeca_request_id: 'r', tp_order_status: 20, has_unreceived: true}, shipped),
            Object.assign({tp_order: 3, leg: 1, xeca_status: 'closed', xeca_request_id: 'r', tp_order_status: 40, has_unreceived: true, inventory: 19}, shipped),
            Object.assign({tp_order: 4, leg: 1, xeca_status: 'closed', xeca_request_id: 'r', tp_order_status: 40, has_unreceived: false}, shipped),
        ];
        const {m, calls} = model(rows, 'false');
        const r = await m.list_tab({tab: 'confirmed'});
        assert.deepEqual(r.map(x => x.can_close_shortage), [false, false, true, false]);
        assert.match(calls[0].sql, /EXISTS \(SELECT 1 FROM wh_inventory_line u WHERE u\.inventory = k\.inventory AND u\.status = 2\) AS has_unreceived/);
        // Máy chủ: kiểm rồi mới gọi hàm của Lilog.
        const closed = [];
        for (const [id, ok] of [[1, false], [2, false], [3, true], [4, false]]){
            const one = model(() => [rows()[id - 1]], 'false').m;
            one.context = {};
            one._check_ship = async x => Number(x);
            one.db = {getModel: name => { assert.equal(name, 'wh.inventory'); return {close_shortage: async (inv, ids, reason) => { closed.push([inv, ids, reason]); return {ok: true, closed: 1}; }}; }};
            if (ok) assert.deepEqual(await one.close_shortage({tp_order: id, reason: 'hao hụt'}), {ok: true, closed: 1});
            else await assert.rejects(one.close_shortage({tp_order: id, reason: 'x'}), Error, String(id));
        }
        assert.deepEqual(closed, [[19, [], 'hao hụt']]);
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /button[^\n]*\(v-if="canShip && r\.can_close_shortage && r\.tab === 'confirmed'", @click="closeShortage\(r\)"/);
        assert.match(pug, /vm\.call\('xeca\.link', 'close_shortage', \[\{tp_order: r\.tp_order, reason: reason\}\]\)/);
        assert.doesNotMatch(pug, /vm\.call\('wh\.inventory', 'close_shortage'/);
    });

    it('should show the "Xuất kho XECA" button only when ship_out_block is empty (màn "Vận đơn gửi XECA")', () => {
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        const i = pug.indexOf(') Xuất kho XECA');
        const block = pug.lastIndexOf('template(v-else-if=', i);
        assert.match(pug.slice(block, pug.indexOf('\n', block)), /template\(v-else-if="!reported\(r\) && !r\.ship_out_block"\)/);
        assert.match(pug, /span\.kt-font-muted\(v-else-if="!reported\(r\)"[^)]*:title="r\.ship_out_block"\) Tài xế XECA đã nhận hàng/);
    });
});
