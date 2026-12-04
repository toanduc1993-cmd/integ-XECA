const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/cancel-rejected');

/**
 * Lilog giả: vận đơn + dòng phiếu đổi trạng thái như hàm thật (kiểm trên bộ giả lập — SPEC Gói H §10 c): reset_status chỉ từ 20,
 * cancel chỉ từ 1, chạy lại thì lỗi; release dòng 9 -> 1, danh sách rỗng thì lỗi khoá ngoại; huỷ dòng chỉ khi 1 / 11.
 */
function lilog({order = 20, xeca = 'rejected', reference = 'H-C1', lines = [{id: 20, status: 9}], locked = false, failAt = null,
    requestId = 'r-8', lastError = null} = {}){
    const st = {order, lines: lines.map(l => Object.assign({}, l)), calls: [], history: [], resent: [], lock: locked};
    const fail = name => { if (failAt === name){ failAt = null; throw new Error(`lỗi giả ở ${name}`); } };
    const pool = {
        query: async (sql, params) => {
            if (sql.includes('FROM xeca_link k JOIN tp_order')){
                return {rows: [{tp_order: 8, inventory: 19, xeca_status: st.order === 99 ? 'cancelled' : xeca, order_status: st.order,
                    xeca_request_id: requestId, last_error: lastError,
                    order_code: 'VD9', inv_reference: reference, inv_code: 'XK15', reject_reason: 'Kho không đủ xe'}]};
            }
            if (sql.startsWith('SELECT status FROM tp_order')) return {rows: [{status: st.order}]};
            if (sql.startsWith('SELECT id FROM wh_inventory_line')) return {rows: st.lines.filter(l => params[1].includes(l.status)).map(l => ({id: l.id}))};
            throw new Error('SQL lạ: ' + sql);
        },
        connect: async () => ({
            query: async sql => {
                if (sql.includes('pg_try_advisory_lock')){ const ok = !st.lock; st.lock = true; return {rows: [{ok}]}; }
                if (sql.includes('pg_advisory_unlock')){ st.lock = false; return {rows: []}; }
                throw new Error('SQL lạ: ' + sql);
            },
            release(){},
        }),
    };
    const db = {pool, getModel: name => {
        if (name === 'tp.order') return {
            reset_status: async () => { fail('reset_status'); if (st.order !== 20) throw new Error('Không thể thay đổi trạng thái.'); st.order = 1; st.calls.push('reset_status'); },
            cancel: async () => { fail('cancel'); if (st.order !== 1) throw new Error('Không thể thay đổi trạng thái.'); st.order = 99; st.calls.push('cancel'); },
        };
        if (name === 'wh.inventory') return {
            release: async ls => { fail('release'); if (!ls.length) throw new Error('violates foreign key constraint'); for (const x of ls) st.lines.find(l => l.id === x.id).status = 1; st.calls.push('release'); },
            cancel: async (inv, ls) => { fail('cancel_inventory'); for (const x of ls){ const l = st.lines.find(y => y.id === x.id); if (![1, 11].includes(l.status)) throw new Error('Không thể hủy dòng ở trạng thái hiện tại'); l.status = 8; } st.calls.push('cancel_inventory'); },
        };
        if (name === 'tp.order.history') return {write: async h => { st.history.push(h); }};
        throw new Error('model lạ ' + name);
    }};
    return {db, st};
}
const ctx = {user: {username: 'vanhanh.btcom'}};

describe('YCBS-03 Gói H — "Huỷ" vận đơn bị đối tác từ chối: về Nháp → huỷ → nhả lô (→ huỷ phiếu do gói tạo)', () => {
    it('should cancel an order made from an existing OUT: release the lots, KEEP the OUT', async () => {
        const {db, st} = lilog();
        const r = await C.cancelRejected(db, ctx, 8, '  BTCOM thôi giao  ');
        assert.deepEqual(r, {tp_order: 8, steps: ['draft', 'cancel', 'release'], inventory_kept: true});
        assert.deepEqual(st.calls, ['reset_status', 'cancel', 'release'], 'nhả lô SAU khi huỷ vận đơn');
        assert.deepEqual(st.lines, [{id: 20, status: 1}], 'dòng phiếu về Mới, phiếu xuất kho còn nguyên');
        assert.equal(st.history.length, 1);
        assert.deepEqual([st.history[0].action, st.history[0].who, st.history[0].info.reason, st.history[0].info.inventory_kept],
            ['XECA: huỷ vận đơn bị đối tác từ chối', 'vanhanh.btcom', 'BTCOM thôi giao', true]);
        assert.equal(st.lock, false, 'mở khoá');
    });

    it('should also cancel the inventory lines when the package created the OUT ("Tạo yêu cầu XECA")', async () => {
        const {db, st} = lilog({reference: 'XECA-REQ-48397c6b-145e-42be-a2fa-5e7e90fde406', lines: [{id: 28, status: 9}, {id: 29, status: 11}]});
        const r = await C.cancelRejected(db, ctx, 8);
        assert.deepEqual(r.steps, ['draft', 'cancel', 'release', 'cancel_inventory']);
        assert.equal(r.inventory_kept, false);
        assert.deepEqual(st.lines.map(l => l.status), [8, 8]);
    });

    for (const failAt of ['reset_status', 'cancel', 'release', 'cancel_inventory']){
        it(`should finish safely when pressed again after stopping at "${failAt}"`, async () => {
            const {db, st} = lilog({failAt, reference: 'XECA-REQ-x', lines: [{id: 28, status: 9}]});
            await assert.rejects(C.cancelRejected(db, ctx, 8), /lỗi giả/);
            assert.equal(st.lock, false, 'lỗi vẫn mở khoá');
            const r = await C.cancelRejected(db, ctx, 8);
            assert.equal(st.order, 99);
            assert.deepEqual(st.lines.map(l => l.status), [8]);
            assert.ok(r.steps.length > 0);
            const again = await C.cancelRejected(db, ctx, 8);
            assert.deepEqual(again.steps, [], 'bấm lần nữa: không còn gì để làm, không lỗi');
        });
    }

    it('should not call release with an empty list, and refuse orders the partner did not reject', async () => {
        const {db, st} = lilog({lines: [{id: 20, status: 1}]});
        const r = await C.cancelRejected(db, ctx, 8);
        assert.deepEqual(r.steps, ['draft', 'cancel']);
        assert.ok(!st.calls.includes('release'));
        await assert.rejects(C.cancelRejected(lilog({xeca: 'confirmed'}).db, ctx, 8), /đối tác đã từ chối/);
        await assert.rejects(C.cancelRejected(lilog({xeca: 'waiting_confirm'}).db, ctx, 8), /đối tác đã từ chối/);
    });

    it('should not run twice at the same time (advisory lock)', async () => {
        await assert.rejects(C.cancelRejected(lilog({locked: true}).db, ctx, 8), /đang được xử lý/);
    });
});

describe('YCBS-03 Gói H — "Sửa và gửi lại", "Gửi lại không sửa"', () => {
    it('should move the order back to Draft keeping the held lots, with history', async () => {
        const {db, st} = lilog();
        assert.deepEqual(await C.reopenRejected(db, ctx, 8), {tp_order: 8, status: 'draft'});
        assert.deepEqual(st.calls, ['reset_status']);
        assert.deepEqual(st.lines, [{id: 20, status: 9}], 'giữ lô');
        assert.match(st.history[0].action, /về Nháp để sửa và gửi lại/);
        assert.deepEqual(await C.reopenRejected(db, ctx, 8), {tp_order: 8, status: 'draft'}, 'đã Nháp: không lỗi, không làm lại');
        assert.deepEqual(st.calls, ['reset_status']);
        await assert.rejects(C.reopenRejected(lilog({xeca: 'confirmed'}).db, ctx, 8), /đối tác đã từ chối/);
    });

    it('should require a reason to resend unchanged, write history, and send it with the update', async () => {
        const {db, st} = lilog();
        const sent = [];
        const resend = async (d, id, opts) => { sent.push([id, opts]); };
        await assert.rejects(C.resendRejected(db, ctx, 8, '   ', resend), /Nhập lý do/);
        await assert.rejects(C.resendRejected(db, ctx, 8, 'x'.repeat(251), resend), /tối đa 250/);
        assert.deepEqual(await C.resendRejected(db, ctx, 8, ' Đã thống nhất lại qua điện thoại ', resend), {tp_order: 8, queued: true});
        assert.deepEqual(sent, [[8, {reason: 'Đã thống nhất lại qua điện thoại'}]]);
        assert.deepEqual([st.history[0].action, st.history[0].info.reason],
            ['XECA: gửi lại không sửa sau khi đối tác từ chối', 'Đã thống nhất lại qua điện thoại']);
        await assert.rejects(C.resendRejected(lilog({order: 1}).db, ctx, 8, 'lý do', resend), /đang Nháp/);
    });
});

// Lỗi kiểm thử lab 03/12/2026 số 5: vận đơn đã tạo nhưng gửi XECA bị lỗi, chưa tới XECA (vd mặt hàng thiếu khối lượng) — nút "Huỷ".
describe('Lỗi lab 03/12 số 5 — "Huỷ" vận đơn gửi XECA bị lỗi, chưa tới XECA', () => {
    const ERR = 'XECA_PAYLOAD_INVALID | Dòng DAUAN: thiếu khối lượng (kg)';
    it('should cancel, release and cancel the package-made slip, with its own history line', async () => {
        const {db, st} = lilog({xeca: null, requestId: null, lastError: ERR, reference: 'XECA-REQ-x', lines: [{id: 28, status: 1}]});
        const r = await C.cancelRejected(db, ctx, 8);
        assert.deepEqual(r.steps, ['draft', 'cancel', 'cancel_inventory']);
        assert.equal(st.order, 99);
        assert.deepEqual([st.history[0].action, st.history[0].info.send_error], ['XECA: huỷ vận đơn gửi XECA bị lỗi (chưa tới XECA)', ERR]);
    });

    it('should cancel a draft left by a failed "Tạo yêu cầu" too', async () => {
        const {db, st} = lilog({order: 1, xeca: null, requestId: null, lastError: 'TẠO YÊU CẦU: lỗi', lines: [{id: 20, status: 9}]});
        assert.deepEqual((await C.cancelRejected(db, ctx, 8)).steps, ['cancel', 'release']);
        assert.equal(st.order, 99);
    });

    it('should refuse an order that reached XECA, or one without a send error', async () => {
        await assert.rejects(C.cancelRejected(lilog({xeca: 'confirmed', lastError: 'x'}).db, ctx, 8), /chưa tới XECA/);
        await assert.rejects(C.cancelRejected(lilog({xeca: null, requestId: null, lastError: null}).db, ctx, 8), /đối tác đã từ chối/);
    });

    it('should flag only unsent failed orders in Nháp / Sẵn sàng (unsentFailed)', () => {
        assert.equal(C.unsentFailed({xeca_request_id: null, last_error: ERR}, 20), true);
        assert.equal(C.unsentFailed({xeca_request_id: null, last_error: ERR}, 1), true);
        assert.equal(C.unsentFailed({xeca_request_id: null, last_error: ERR}, 99), false, 'đã huỷ');
        assert.equal(C.unsentFailed({xeca_request_id: 'r', last_error: ERR}, 20), false, 'đã tới XECA');
        assert.equal(C.unsentFailed({xeca_request_id: null, last_error: null}, 20), false, 'không lỗi');
    });
});
