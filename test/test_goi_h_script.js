const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {parseArgs, run} = require('../scripts/ycbs03-goi-h-loi-bao-xuat-kho');

function fakeClient(rows){
    const sql = [];
    return {sql, query: async text => {
        sql.push(text);
        if (/^SELECT tp_order/.test(text)) return {rows, rowCount: rows.length};
        if (/^UPDATE xeca_link SET ship_report_error = last_error/.test(text)) return {rowCount: rows.length};
        throw new Error('SQL chưa giả lập: ' + text);
    }};
}

describe('YCBS-03 Gói H — script chép lỗi báo xuất kho (tách khỏi migration)', () => {
    const rows = [{tp_order: 81116, xeca_code: 'KV1-261203-00022', last_error: 'BÁO XUẤT KHO: LOCKED'}];

    it('mặc định chạy thử: liệt kê đơn sẽ chép, không ghi', async () => {
        const c = fakeClient(rows);
        const r = await run(c, parseArgs([]));
        assert.equal(r.rows.length, 1);
        assert.equal(r.updated, 0);
        assert.ok(!c.sql.some(t => /^UPDATE/.test(t)));
    });

    it('--apply: chỉ ghi xeca_link, chỉ đơn chưa có ship_report_error', async () => {
        const c = fakeClient(rows);
        const r = await run(c, parseArgs(['--apply']));
        assert.equal(r.updated, 1);
        const upd = c.sql.find(t => /^UPDATE/.test(t));
        assert.match(upd, /^UPDATE xeca_link SET/);
        assert.match(upd, /ship_report_error IS NULL AND leg = 1 AND shipped_report_no > 0 AND last_error LIKE 'BÁO XUẤT KHO:%'/);
    });

    it('không có đơn nào: không chạy UPDATE', async () => {
        const c = fakeClient([]);
        const r = await run(c, parseArgs(['--apply']));
        assert.equal(r.updated, 0);
        assert.ok(!c.sql.some(t => /^UPDATE/.test(t)));
    });

    it('tham số lạ bị từ chối', () => {
        assert.throws(() => parseArgs(['--yes']), /Tham số lạ/);
    });
});
