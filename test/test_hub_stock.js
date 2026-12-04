const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {hubStock, StockError} = require('../lib/hub-stock');

function db(rows){
    const calls = [];
    return {calls, pool: {query: async (sql, params) => {
        calls.push({sql, params});
        if (sql.includes('FROM xeca_hub')) return {rowCount: 1, rows: [{id: 'h1', warehouse: 173, code: 'XECA_SN', name: 'Kho Sao Nghệ', partner: 'Sao Nghệ'}]};
        return {rowCount: rows.length, rows};
    }}};
}

describe('Tra tồn kho trung chuyển cho XECA (YCBS-01 §11.3)', () => {
    it('should return lots with available quantity, expiry and receive date of the hub', async () => {
        const d = db([{owner_code: 'BTCOM', product_code: 'SP1', product_name: 'Sp 1', batch_id: 7, expired_date: new Date(2027, 0, 1),
            receive_date: new Date(2026, 9, 20), available: 12.0004, held: 3, unit: 'CAI', items_per_box: 12}]);
        const r = await hubStock(d, 'XECA_SN');
        assert.deepEqual(r.warehouse, {code: 'XECA_SN', name: 'Kho Sao Nghệ'});
        assert.deepEqual(r.lines, [{owner_code: 'BTCOM', product_code: 'SP1', product_name: 'Sp 1', lot: '7', expired_date: '2027-01-01',
            receive_date: '2026-10-20', available: 12, held: 3, unit: 'CAI', items_per_box: 12}], 'đợt 3, Gói F: thêm số đang giữ, quy cách (trường thêm, XECA cũ bỏ qua)');
        assert.deepEqual(d.calls[1].params, [173, 3, 9]);
        assert.match(d.calls[1].sql, /AND \(l\.qty_instock > 0\.00001 OR COALESCE\(h\.q, 0\) > 0\.00001\)/, 'lô giữ hết vẫn có dòng');
        assert.equal(d.calls[1].params[0], 173, 'chỉ đọc tồn của kho trung chuyển');
    });

    it('should refuse warehouses that are not an active hub', async () => {
        await assert.rejects(hubStock(db([]), 'HN'), e => e instanceof StockError && e.http === 404);
        await assert.rejects(hubStock(db([]), ''), e => e.http === 400);
    });
});
