/**
 * Chi tiết đơn hàng trên màn "Vận đơn gửi XECA" (YCBS-03 Gói I mục 4 — YC3-05, kéo lên đợt 1 theo yêu cầu 01/12/2026). CHỈ ĐỌC.
 *  - Dòng hàng: mã hàng, tên hàng, đơn vị tính, số lượng, khối lượng (kg) — theo dòng phiếu kho gắn với vận đơn, số lượng lúc tạo lệnh
 *    (tp_order_line), khối lượng như dữ liệu gửi XECA (lib/payload.js: khối lượng dòng vận đơn, không có thì kg/đơn vị cơ bản × số cơ bản).
 *  - Chặng 2: lô, hạn dùng đang giữ (wh_inventory_line_out). Chặng 1 đã "Xuất kho XECA": lô, hạn dùng, số đã xuất (lần báo mới nhất —
 *    xeca_link.shipped_lines, đã trừ phần nhập lại).
 *  - Dòng tổng số lượng, khối lượng. Điểm đến: kho trung chuyển (chặng 1, kèm người nhận tại bến nếu có) hoặc bưu điện, người nhận, số
 *    điện thoại (chặng 2).
 * Số kiện: chưa làm ở đây (Gói C và phần còn lại của Gói I).
 */
const {LINE_STATUS, packsFromPackaging} = require('./payload');
const linkStatus = require('./link-status');
const settings = require('./settings');
// YCBS-03 Gói C: số kiện hiển thị đúng số Lilog (qty_box) — tối đa hai chữ số thập phân, dấu phẩy thập phân, bỏ số 0 thừa (2,08; 3).
const boxText = n => {
    if (n == null || !Number.isFinite(Number(n))) return '';
    const v = Math.round(Number(n) * 100) / 100;
    const [i, d] = String(Math.abs(v)).split('.');
    return (v < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (d ? ',' + d : '');
};

const round3 = n => Math.round(Number(n || 0) * 1000) / 1000;
const ymd = d => {
    if (!d) return null;
    if (typeof d === 'string') return d.slice(0, 10);
    const x = new Date(d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
const addressText = a => (a ? [a.line1, a.ward, a.district, a.province].filter(Boolean).join(', ') : '');

class DetailError extends Error {}

/**
 * @param {{pool: {query}}} db
 * @param {number} tpOrderId
 * @returns {{tp_order, code, leg, inventory_code, xeca_code, status_text, lines: Array, lot_mode: null|'held'|'shipped',
 *   total: {quantity, weight}, destination: object}}
 */
async function orderDetail(db, tpOrderId){
    const q = (sql, p) => db.pool.query(sql, p).then(r => r.rows);
    const id = parseInt(tpOrderId, 10);
    const order = (await q('SELECT id, code, status, drop_point, receiver_name, receiver_phone FROM tp_order WHERE id = $1', [id]))[0];
    if (!order) throw new DetailError(`Không có vận đơn ${tpOrderId}`);
    const link = (await q('SELECT * FROM xeca_link WHERE tp_order = $1', [id]))[0];
    if (!link) throw new DetailError(`Vận đơn ${order.code} chưa gửi sang XECA`);
    const inv = (await q('SELECT id, code, source, destination FROM wh_inventory WHERE id = $1', [link.inventory]))[0];

    const rows = await q(`
        SELECT DISTINCT ON (l.id) l.id, l.quantity, l.qty_base, tl.quantity AS order_qty, tl.weight AS order_weight, p.weight AS kg_per_base,
               p.code AS product_code, p.name AS product_name, u.code AS unit_code, u.name AS unit_name, p.items_per_box,
               -- YCBS-03 Gói C: số kiện Lilog của dòng (một dòng trống -> trống). Hai cách cộng (chọn ở dưới):
               --  box_family: dòng gốc + dòng tách trỏ org_line_id về nó (mối nối này Lilog đổi về chính dòng khi nhập kho — thử 01/12/2026);
               --  box_product: mọi dòng phiếu cùng mặt hàng (không phụ thuộc mối nối).
               l.product,
               (SELECT CASE WHEN bool_or(x.qty_box IS NULL) THEN NULL ELSE SUM(x.qty_box) END FROM wh_inventory_line x
                 WHERE x.inventory = l.inventory AND (x.id = l.id OR x.org_line_id = l.id) AND x.status <> $2) AS box_family,
               (SELECT CASE WHEN bool_or(x.qty_box IS NULL) THEN NULL ELSE SUM(x.qty_box) END FROM wh_inventory_line x
                 WHERE x.inventory = l.inventory AND x.product = l.product AND x.status <> $2) AS box_product
        FROM tp_order_line tl
        JOIN tp_order_wh m ON m.torder_line = tl.id
        JOIN wh_inventory_line l ON l.id = m.inventory_line
        JOIN product p ON p.id = l.product
        LEFT JOIN res_unit u ON u.id = l.unit
        WHERE tl.tporder = $1
          -- Dòng gốc bị huỷ sau "Chốt chênh lệch" (tay, hoặc gói tự đóng phần đã nhập lại — đợt 3 việc 10) mà phần đã nhận nằm ở dòng tách
          -- (Lilog tách khi nhập kho): vẫn hiện dòng hàng (chạy trên cặp bản thử 04/12/2026: VD105 mất dòng BIA330).
          AND (l.status <> $2 OR EXISTS (SELECT 1 FROM wh_inventory_line x WHERE x.inventory = l.inventory AND x.org_line_id = l.id
               AND x.id <> l.id AND x.status <> $2))
        ORDER BY l.id`, [id, LINE_STATUS.CANCELED]);

    const leg = Number(link.leg);
    const shipped = leg === 1 && linkStatus.shipReported(link);
    const lotsByLine = new Map();
    if (leg === 2 && rows.length){
        const held = await q(`
            SELECT lo.line, lo.quantity AS qty_base, lo.batch_id, s.expired_date
            FROM wh_inventory_line_out lo JOIN wh_inventory_line s ON s.id = lo.line_source
            WHERE lo.line = ANY($1::int[]) ORDER BY s.expired_date NULLS LAST, lo.line_source`, [rows.map(r => r.id)]);
        for (const h of held){
            const r = rows.find(x => x.id === h.line);
            const ratio = Number(r.qty_base) > 0 ? Number(r.quantity) / Number(r.qty_base) : 1;
            if (!lotsByLine.has(h.line)) lotsByLine.set(h.line, []);
            lotsByLine.get(h.line).push({lot: h.batch_id != null ? String(h.batch_id) : null, expired_date: ymd(h.expired_date),
                quantity: round3(Number(h.qty_base) * ratio)});
        }
    }
    if (shipped){
        for (const s of link.shipped_lines || []){
            const lineId = parseInt(String(s.source_line_id).split(':')[0], 10);
            if (!lotsByLine.has(lineId)) lotsByLine.set(lineId, []);
            lotsByLine.get(lineId).push({lot: s.lot != null ? String(s.lot) : null, expired_date: s.expired_date || null, quantity: round3(s.qty)});
        }
    }

    // Mặt hàng chỉ có một dòng trên vận đơn: cộng mọi dòng phiếu cùng mặt hàng (đúng cả sau khi nhập kho); nhiều dòng cùng mặt hàng: theo mối nối.
    const perProduct = new Map();
    for (const r of rows) perProduct.set(r.product, (perProduct.get(r.product) || 0) + 1);
    // YCBS-03 đợt 3, việc 11 (C3): bật integ.xeca.packs_by_origin và đã "Xuất kho XECA" -> số kiện dòng gốc lấy theo ảnh chụp gói lưu lúc xuất kho
    // (không phụ thuộc mối nối org_line_id mà Lilog đổi khi nhập kho).
    const origins = leg === 1 && link.ship_origins && await settings.readBool(db, settings.KEYS.PACKS_BY_ORIGIN) ? link.ship_origins : null;
    // YCBS-03 đợt 3, việc 12: Lilog trống mà mặt hàng có quy cách -> gói tính (khi bật integ.xeca.packs_from_packaging), đánh dấu "gói tính".
    const fromPackaging = await settings.readBool(db, settings.KEYS.PACKS_FROM_PACKAGING);
    const lines = rows.map(r => {
        // Số lượng lúc tạo lệnh (dòng phiếu gốc có thể bị tách khi xuất theo vị trí); tỉ lệ đơn vị dòng / đơn vị cơ bản không đổi.
        const quantity = round3(r.order_qty != null ? r.order_qty : r.quantity);
        const baseRatio = Number(r.quantity) > 0 ? Number(r.qty_base) / Number(r.quantity) : 1;
        const weight = Number(r.order_weight) > 0 ? round3(r.order_weight) : round3(Number(r.kg_per_base || 0) * quantity * baseRatio);
        const snap = origins && origins[String(r.id)];
        const raw = snap ? snap.qty_box : perProduct.get(r.product) === 1 ? r.box_product : r.box_family;
        let qtyBox = raw == null ? null : Math.round(Number(raw) * 10000) / 10000;
        const est = fromPackaging && qtyBox == null ? packsFromPackaging(quantity * baseRatio, r.items_per_box) : null;
        if (est != null) qtyBox = est;
        return {line: r.id, product_code: r.product_code, product_name: r.product_name, unit: r.unit_name || r.unit_code || '',
            quantity, weight, lots: lotsByLine.get(r.id) || [], qty_box: qtyBox, packs: boxText(qtyBox), missing_pack: qtyBox == null,
            ...(est != null ? {pack_estimated: true} : {})};
    });
    const missing = lines.filter(l => l.missing_pack).map(l => l.product_code);
    const boxSum = Math.round(lines.reduce((s, l) => s + (l.qty_box || 0), 0) * 10000) / 10000;
    const total = {quantity: round3(lines.reduce((s, l) => s + l.quantity, 0)), weight: round3(lines.reduce((s, l) => s + l.weight, 0)),
        packs: missing.length ? null : boxSum, packs_text: missing.length ? '' : boxText(boxSum), missing_pack: missing,
        ...(lines.some(l => l.pack_estimated) ? {pack_estimated: true} : {}),
        handover_packs: link.handover_packs == null ? null : Number(link.handover_packs)};

    // Kho trung chuyển: đích của chặng 1, nguồn của chặng 2 (đối tác dùng cho tên trạng thái).
    const hub = inv ? (await q(`SELECT w.code, w.name, w.address, h.partner FROM xeca_hub h JOIN wh_warehouse w ON w.id = h.warehouse
        WHERE h.warehouse = $1`, [leg === 1 ? inv.destination : inv.source]))[0] : null;
    let destination;
    if (leg === 1){
        const addr = hub && hub.address ? (await q('SELECT * FROM res_address WHERE id = $1', [hub.address]))[0] : null;
        const r = link.receiver || {};
        destination = {kind: 'hub', name: hub ? `${hub.name}` : '', code: hub ? hub.code : '', partner: hub ? hub.partner : '',
            address: addressText(addr), receiver_name: r.name || '', receiver_phone: r.phone || ''};
    } else {
        const addr = order.drop_point ? (await q('SELECT * FROM res_address WHERE id = $1', [order.drop_point]))[0] : null;
        // Tên điểm VNPOST: khách hàng (người mua) của phiếu xuất kho — địa chỉ giao thường không có tên riêng.
        const buyer = inv ? (await q(`SELECT c.code, c.name FROM wh_inventory_buyer b JOIN wh_customer c ON c.id = b.customer
            WHERE b.id = $1`, [inv.id]))[0] : null;
        destination = {kind: 'post', name: (buyer && buyer.name) || (addr && addr.name) || 'Bưu điện', code: buyer ? buyer.code : '',
            address: addressText(addr),
            receiver_name: order.receiver_name || '', receiver_phone: order.receiver_phone || ''};
        // YCBS-03 đợt 3, Gói D: đã "Đổi người nhận" khi vận đơn khoá -> hiện người nhận hiện hành và người nhận trên vận đơn Lilog.
        const ov = link.receiver_override;
        if (ov && (ov.name || ov.phone)){
            Object.assign(destination, {lilog_receiver_name: destination.receiver_name, lilog_receiver_phone: destination.receiver_phone,
                receiver_name: ov.name || '', receiver_phone: ov.phone || '', receiver_note: ov.note || '', receiver_changed_at: ov.at || null});
        }
    }

    // YCBS-03 Gói C: số kiện (cột "Số kiện", tổng, "Thực giao", chữ đỏ "chưa có số kiện") chỉ khi bật integ.xeca.handover_packs_input.
    // Tắt: không gửi số kiện — màn hình như khi chưa có Gói C (chốt bản 02/12/2026).
    const packsEnabled = await settings.readBool(db, settings.KEYS.HANDOVER_PACKS_INPUT);
    const outLines = packsEnabled ? lines : lines.map(({qty_box, packs, missing_pack, pack_estimated, ...rest}) => rest);
    const outTotal = packsEnabled ? total : {quantity: total.quantity, weight: total.weight};
    return {tp_order: order.id, code: order.code, leg, inventory_code: inv ? inv.code : '', xeca_code: link.xeca_code || '',
        status_text: linkStatus.statusText(link.xeca_status, hub && hub.partner), lines: outLines, lot_mode: leg === 2 ? 'held' : shipped ? 'shipped' : null,
        total: outTotal, destination, packs_enabled: packsEnabled};
}

module.exports = {orderDetail, DetailError};
