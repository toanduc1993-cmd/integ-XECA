/**
 * b7 — kế hoạch xuất kho chặng 1: FEFO trên cả kho nguồn, gom theo vị trí (SPEC-lilog-btcom-tich-hop §4.1).
 *
 * Lilog chưa có chức năng xuất gom nhiều vị trí: ship() chỉ lấy hàng trong MỘT vị trí (loc_from). Ở đây chọn lô theo thứ tự
 * allocator của Lilog trên toàn kho rồi gom theo vị trí — mỗi vị trí một lần ship(). Dùng chung suggestFefo/groupLotsByLocation
 * với màn tạo yêu cầu chặng 2. Hàm thuần, không truy cập DB.
 */
const {suggestFefo, groupLotsByLocation, RequestError} = require('./request');

const round2 = n => Math.round(Number(n) * 100) / 100;
const round3 = n => Math.round(Number(n) * 1000) / 1000;
const total = rows => round3(rows.reduce((s, r) => s + Number(r.qty_instock), 0));

function byLocation(rows){
    const m = new Map();
    for (const r of rows){
        const k = r.location_name || String(r.location);
        m.set(k, round3((m.get(k) || 0) + Number(r.qty_instock)));
    }
    return m;
}

/**
 * @param {{key, product, need: number, loc_from?: number}[]} needs số cần theo đơn vị cơ bản, theo thứ tự dòng
 * @param {Map<number, {id, location, location_name, qty_instock}[]>} stockByProduct tồn khả dụng đã sắp FEFO.
 *        Bị trừ dần khi lập kế hoạch — nhiều dòng cùng sản phẩm không dùng trùng một lô.
 * @returns {{plans: Map<any, {location, qty}[]>, errors: {key, product, need, available, byLocation: Map<string, number>}[]}}
 */
function planPick(needs, stockByProduct){
    const plans = new Map();
    const errors = [];
    for (const n of needs){
        const pool = stockByProduct.get(n.product) || [];
        const avail = pool.filter(s => Number(s.qty_instock) > 0);
        // Vị trí người dùng đã chọn trên phiếu: giữ nếu đủ hàng, không thì chọn theo FEFO trên cả kho.
        let candidates = avail;
        if (n.loc_from){
            const atLoc = avail.filter(s => s.location === n.loc_from);
            if (total(atLoc) >= n.need) candidates = atLoc;
        }
        let lots;
        let groups;
        try {
            lots = suggestFefo(n.need, candidates);
            groups = groupLotsByLocation(n.need, lots, new Map(candidates.map(s => [s.id, s])));
        } catch (e){
            if (!(e instanceof RequestError)) throw e;
            errors.push({key: n.key, product: n.product, need: n.need, available: total(avail), byLocation: byLocation(avail)});
            continue;
        }
        for (const l of lots){
            const s = pool.find(x => x.id === l.source_line);
            s.qty_instock = round3(Number(s.qty_instock) - l.qty);
        }
        // ship() làm tròn 2 chữ số: phần cuối lấy đúng phần còn lại để tổng khớp số cần.
        let used = 0;
        plans.set(n.key, groups.map((g, i) => {
            const qty = i === groups.length - 1 ? round2(n.need - used) : round2(g.qty);
            used = round2(used + qty);
            return {location: g.location, qty};
        }));
    }
    return {plans, errors};
}

module.exports = {planPick, round2};
