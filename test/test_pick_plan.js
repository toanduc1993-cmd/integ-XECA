const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {planPick} = require('../lib/pick-plan');

const lot = (id, location, qty) => ({id, location, location_name: 'VT' + location, qty_instock: qty});
const stock = obj => new Map(Object.entries(obj).map(([k, v]) => [Number(k), v]));

describe('b7 — kế hoạch xuất FEFO trên cả kho, gom theo vị trí', () => {
    it('should lấy lô theo thứ tự FEFO và gom các lô cùng vị trí', () => {
        const {plans, errors} = planPick([{key: 1, product: 7, need: 25}],
            stock({7: [lot(1, 40, 10), lot(2, 41, 5), lot(3, 40, 30)]}));
        assert.deepEqual(errors, []);
        assert.deepEqual(plans.get(1), [{location: 40, qty: 20}, {location: 41, qty: 5}]);
    });

    it('should trừ dần tồn khi nhiều dòng cùng sản phẩm', () => {
        const {plans, errors} = planPick([{key: 1, product: 7, need: 8}, {key: 2, product: 7, need: 4}],
            stock({7: [lot(1, 40, 10), lot(2, 41, 5)]}));
        assert.deepEqual(errors, []);
        assert.deepEqual(plans.get(1), [{location: 40, qty: 8}]);
        assert.deepEqual(plans.get(2), [{location: 40, qty: 2}, {location: 41, qty: 2}]);
    });

    it('should báo thiếu kèm tồn từng vị trí, các dòng khác vẫn có kế hoạch', () => {
        const {plans, errors} = planPick([{key: 1, product: 7, need: 20}, {key: 2, product: 8, need: 1}],
            stock({7: [lot(1, 40, 10), lot(2, 41, 5)], 8: [lot(3, 40, 1)]}));
        assert.equal(errors.length, 1);
        assert.equal(errors[0].available, 15);
        assert.deepEqual([...errors[0].byLocation], [['VT40', 10], ['VT41', 5]]);
        assert.equal(plans.has(1), false);
        assert.deepEqual(plans.get(2), [{location: 40, qty: 1}]);
    });

    it('should giữ vị trí đã chọn nếu đủ, không đủ thì chọn FEFO trên cả kho', () => {
        assert.deepEqual(planPick([{key: 1, product: 7, need: 5, loc_from: 41}],
            stock({7: [lot(1, 40, 10), lot(2, 41, 5)]})).plans.get(1), [{location: 41, qty: 5}]);
        assert.deepEqual(planPick([{key: 1, product: 7, need: 8, loc_from: 41}],
            stock({7: [lot(1, 40, 10), lot(2, 41, 5)]})).plans.get(1), [{location: 40, qty: 8}]);
    });

    it('should cho tổng các phần đúng bằng số cần dù tồn lẻ 3 chữ số', () => {
        const {plans} = planPick([{key: 1, product: 7, need: 10}], stock({7: [lot(1, 40, 3.333), lot(2, 41, 100)]}));
        const parts = plans.get(1);
        assert.equal(Math.round(parts.reduce((s, p) => s + p.qty, 0) * 100) / 100, 10);
    });

    it('should báo thiếu khi kho không có tồn', () => {
        const {errors} = planPick([{key: 1, product: 9, need: 1}], stock({}));
        assert.equal(errors[0].available, 0);
    });
});
