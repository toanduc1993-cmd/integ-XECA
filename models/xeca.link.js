const {Model, DATATYPES} = require('template-core').models;
const auth = require('../auth');
const {withIndexes} = require('../lib/indexes');
const request = require('../lib/create-request');
const shipOut = require('../lib/ship-out');
const linkStatus = require('../lib/link-status');
const rejected = require('../lib/cancel-rejected');
const settings = require('../lib/settings');
const orderDetail = require('../lib/order-detail');
const shortage = require('../lib/shortage');
const {closeReturned} = require('../lib/close-returned');
const receiverUpdate = require('../lib/receiver-update');
const {LINE_STATUS} = require('../lib/payload');

/** Phiếu chuyển kho còn dòng đã xuất chưa nhận (k = xeca_link) — điều kiện "Chốt chênh lệch". */
const UNRECEIVED_SQL = `EXISTS (SELECT 1 FROM wh_inventory_line u WHERE u.inventory = k.inventory AND u.status = ${LINE_STATUS.SHIPPED})`;

/**
 * Lỗi của lib/ship-out.js mang mã ở `message`, câu cho người dùng ở `details` — giao diện chỉ hiện `message`, nên đổi sang câu chữ
 * (vd "Đối tác chưa xác nhận" thay cho "NOT_CONFIRMED"; trước YCBS-03 Gói H các lỗi cũ như "STOCK_SHORT" cũng hiện mã).
 */
async function readable(promise){
    try {
        return await promise;
    } catch (e){
        if (e instanceof shipOut.ShipOutError) throw Object.assign(new Error(e.details.join('; ')), {code: e.code, details: e.details});
        throw e;
    }
}

/**
 * xeca.link — liên kết vận đơn Lilog ↔ yêu cầu vận chuyển XECA (1-1). Ghi bởi lib/push.js và
 * lib/handlers.js; UI chỉ đọc + gửi lại.
 * Màn "Tạo yêu cầu XECA" (SPEC-lilog-btcom-tich-hop §7) gọi các method request_* — logic ở lib/create-request.js.
 */
class XecaLink extends Model {
    constructor(db){
        super('xeca_link', {
            tp_order: {pk: true, datatype: DATATYPES.INTEGER, label: 'Vận đơn', relationship: {model: 'tp.order', ondelete: 'CASCADE'}},
            inventory: {datatype: DATATYPES.INTEGER, label: 'Phiếu kho', relationship: {model: 'wh.inventory'}},
            leg: {datatype: DATATYPES.SMALLINT, label: 'Chặng'},
            xeca_request_id: {datatype: 'UUID', label: 'ID yêu cầu XECA'},
            xeca_code: {datatype: 'VARCHAR(30)', label: 'Mã XECA'},
            xeca_status: {datatype: DATATYPES.SHORT_STRING, label: 'Trạng thái XECA'},
            last_event_id: {datatype: 'UUID', label: 'Sự kiện gửi gần nhất'},
            last_seq: {datatype: DATATYPES.INTEGER, label: 'Seq sự kiện nhận gần nhất'},
            last_error: {datatype: DATATYPES.TEXT, label: 'Lỗi gần nhất'},
            // YCBS-01 (SPEC-ycbs01 §3.3). Chặng 1: mã nhóm đơn + người nhận tại bến nhập ở b1; báo xuất kho b7 (lib/ship-out.js).
            group_code: {datatype: 'VARCHAR(50)', label: 'Mã nhóm đơn'},
            receiver: {datatype: 'JSONB', label: 'Người nhận tại bến {name, phone, time, note}'},
            shipped_report_no: {datatype: DATATYPES.INTEGER, default: '0', label: 'Số lần báo xuất kho'},
            shipped_lines: {datatype: 'JSONB', label: 'Dòng đã báo xuất kho gần nhất (theo lô)'},
            returned: {datatype: 'JSONB', label: 'Đã nhập lại phần chênh {"dòng:lô": số}'},
            last_shipped_at: {datatype: 'TIMESTAMPTZ', label: 'Báo xuất kho gần nhất'},
            // Chặng 2 tạo từ phiếu OUT có sẵn (b14): kế hoạch giữ lô FEFO, dùng lại khi "Thử lại".
            hold_plan: {datatype: 'JSONB', label: 'Kế hoạch giữ lô (b14)'},
            // YCBS-03 Gói H (migration 1796113476493): ghi khi nhận sự kiện accepted / rejected — lib/handlers.js.
            accepted_at: {datatype: 'TIMESTAMPTZ', label: 'Đối tác xác nhận lúc'},
            rejected_at: {datatype: 'TIMESTAMPTZ', label: 'Đối tác từ chối lúc'},
            reject_reason: {datatype: DATATYPES.TEXT, label: 'Lý do đối tác từ chối'},
            // Bước 4.3, phương án A: tài xế XECA nhận việc (b6) — chặn "Xuất kho XECA" khi bật integ.xeca.require_driver_accepted;
            // XECA chưa nhận báo xuất kho (lý do) — cảnh báo lệch trên màn "Vận đơn gửi XECA".
            driver_accepted_at: {datatype: 'TIMESTAMPTZ', label: 'Tài xế XECA nhận việc lúc'},
            ship_report_error: {datatype: DATATYPES.TEXT, label: 'XECA chưa nhận báo xuất kho (lý do)'},
            // YCBS-03 Gói J (migration 1796300000000): báo thiếu gần nhất của tài xế XECA ở bước 7 — lib/shortage.js.
            shortage: {datatype: 'JSONB', label: 'Tài xế báo thiếu ở bước 7'},
            // YCBS-03 Gói C (migration 1796400000000): "Tổng số kiện thực giao" thủ kho nhập khi "Xuất kho XECA".
            handover_packs: {datatype: 'INTEGER', label: 'Tổng số kiện thực giao'},
        }, db);
    }

    permissions(){
        return {
            read: auth.VIEW.id, resend: auth.MANAGE.id,
            request_options: auth.CREATE.id, request_customers: auth.CREATE.id, request_stock: auth.CREATE.id,
            create_request: auth.CREATE.id, continue_request: auth.CREATE.id,
            request_outs: auth.CREATE.id, create_from_out: auth.CREATE.id, preview_out: auth.CREATE.id,
            ship_out: auth.SHIP.id, return_diff: auth.SHIP.id, send_lot_update: auth.SHIP.id, print_tokhai: auth.SHIP.id,
            resend_ship_report: auth.SHIP.id,
            // YCBS-03 Gói J: thủ kho kho tổng (quyền xuất kho XECA, được gán chủ hàng và kho nguồn).
            approve_shortage: auth.SHIP.id, decline_shortage: auth.SHIP.id,
            // Lỗi kiểm thử lab 03/12/2026 số 6: "Chốt chênh lệch" qua gói để kiểm điều kiện; hàm của Lilog tự kiểm quyền wh_inv_close_shortage.
            close_shortage: auth.SHIP.id,
            // YCBS-03 đợt 3, Gói D: "Đổi người nhận" (quyền xử lý lỗi tích hợp, như tài liệu mục 6.4).
            update_receiver: auth.MANAGE.id,
            // YCBS-03 đợt 3, Gói E phần 1: "Hàng đang đi đường" (chỉ đọc).
            in_transit: auth.VIEW.id,
            // YCBS-03 Gói H (quyết định 7): quyền tạo yêu cầu XECA + kiểm chủ hàng; hàm của Lilog tự kiểm quyền đổi trạng thái.
            list_tab: auth.VIEW.id, tab_counts: auth.VIEW.id, owners: auth.VIEW.id, order_detail: auth.VIEW.id,
            cancel_rejected: auth.CREATE.id, reopen_rejected: auth.CREATE.id, resend_rejected: auth.CREATE.id,
        };
    }

    async write(){
        throw new Error('xeca.link không ghi trực tiếp');
    }

    /**
     * "Gửi lại" — chỉ khi lần gửi gần nhất bị lỗi; đơn đối tác đã xác nhận thì từ chối (lib/link-status.js resendBlock). Đơn bị đối tác
     * từ chối: gửi lại phải có lý do + lịch sử (YCBS-03 Gói H, quyết định 3) — dùng resend_rejected.
     */
    async resend(tpOrderId){
        const id = parseInt(tpOrderId, 10);
        const link = (await this.pool.query(
            'SELECT k.*, o.status AS order_status FROM xeca_link k LEFT JOIN tp_order o ON o.id = k.tp_order WHERE k.tp_order = $1', [id])).rows[0];
        const block = linkStatus.resendBlock(link, link && link.order_status);
        if (block) throw new Error(block);
        await require('../worker').resend(this.db, id);
        return {ok: true};
    }

    /**
     * "Gửi lại báo xuất kho" (thủ kho — quyền xuất kho): Lilog đã xuất kho nhưng XECA chưa nhận báo (vd xuất trước khi tài xế XECA
     * nhận việc). Gửi lần báo mới nhất; XECA nhận khi đơn đã ở bước 6. Không xuất thêm, không đổi tồn kho.
     */
    async resend_ship_report(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        const {link} = await readable(shipOut.loadLink(this.db, id));
        if (!linkStatus.shipReported(link)) throw new Error('Chưa "Xuất kho XECA" — chưa có báo xuất kho để gửi lại');
        await require('../worker').enqueue(this.db, {kind: 'stock_shipped', tp_order: id, report_no: Number(link.shipped_report_no)}, `manual-${Date.now()}`);
        return {ok: true, report_no: Number(link.shipped_report_no)};
    }

    /** Dữ liệu cho form tạo yêu cầu theo chặng (1 | 2). */
    async request_options(leg){
        return request.formOptions(this, leg);
    }

    /** Tìm khách hàng nhận chặng 2 theo mã / tên: {q?}. */
    async request_customers(args){
        return request.searchCustomers(this, args || {});
    }

    /** Đơn vị + tồn theo lô (+ gợi ý FEFO) của 1 sản phẩm: {owner, warehouse, product, quantity?}. */
    async request_stock(args){
        const a = args || {};
        return request.productStock(this, {owner: parseInt(a.owner, 10), warehouse: parseInt(a.warehouse, 10),
            product: parseInt(a.product, 10), quantity: Number(a.quantity) || 0});
    }

    /** Tạo phiếu kho + vận đơn XECA + (giữ lô) + Sẵn sàng — bước 1 / bước 14. */
    async create_request(data){
        return request.createRequest(this, data);
    }

    /** "Thử lại" cho vận đơn XECA còn nháp (giữ lô + Sẵn sàng). */
    async continue_request(tpOrderId){
        return request.continueRequest(this, tpOrderId);
    }

    /** b14 — phiếu xuất kho (OUT) có sẵn tại kho trung chuyển, chưa gắn lệnh giao XECA: {hub, customer?, q?, date?}. */
    async request_outs(args){
        return request.listOuts(this, args || {});
    }

    /** b14 — tạo lệnh giao XECA từ một phiếu OUT có sẵn: {inventory, planned_date, notes?, client_ref, receiver_name?, receiver_phone?}. */
    async create_from_out(data){
        return request.createFromOut(this, data || {});
    }

    /** b14 — người nhận sẽ dùng và lỗi / cảnh báo khi chọn phiếu OUT (YCBS-03 §2.5): {inventory, receiver_name?, receiver_phone?}. */
    async preview_out(args){
        return request.previewOut(this, args || {});
    }

    // ─── YCBS-03 Gói H — thẻ trạng thái, đơn bị đối tác từ chối ─────────────────────────────────

    /** Điều kiện chung của danh sách và số đếm: {filter: '' | 'error' | '1' | '2'} (bộ lọc có sẵn của màn hình). */
    _filterWhere(filter, params){
        if (filter === 'error') return ' AND k.last_error IS NOT NULL';
        if (filter === '1' || filter === '2'){
            params.push(Number(filter));
            return ' AND k.leg = $' + params.length;
        }
        return '';
    }

    /**
     * YCBS-03 đợt 3, việc nhỏ (mục 19): phạm vi chủ hàng khi bật integ.xeca.links_by_owner — chủ hàng người dùng được gán
     * (wh.storer.user.mine của Lilog; người có quyền mọi chủ hàng thì mọi chủ hàng); chọn một chủ hàng thì chỉ chủ hàng đó (nếu được gán).
     * Tắt (mặc định): null — không lọc, như 2.1.1.
     * @returns {Promise<number[]|null>}
     */
    async _ownerScope(owner){
        if (!(await settings.readBool(this, settings.KEYS.LINKS_BY_OWNER))) return null;
        const mine = (await this.db.getModel('wh.storer.user', this.context).mine()).map(s => Number(s.id));
        const pick = owner != null && owner !== '' ? Number(owner) : null;
        return pick != null ? mine.filter(id => id === pick) : mine;
    }

    _ownerWhere(ids, params){
        if (!ids) return '';
        params.push(ids);
        return ` AND o.owner = ANY($${params.length}::int[])`;
    }

    /** Ô lọc chủ hàng của màn "Vận đơn gửi XECA": {enabled, owners: [{id, code, name}]}; tắt thì enabled false. */
    async owners(){
        if (!(await settings.readBool(this, settings.KEYS.LINKS_BY_OWNER))) return {enabled: false, owners: []};
        const mine = await this.db.getModel('wh.storer.user', this.context).mine();
        return {enabled: true, owners: mine.map(s => ({id: s.id, code: s.code, name: s.name}))};
    }

    /**
     * Vận đơn của một thẻ ({tab: waiting | rejected | confirmed | other, filter}) — cùng tên cột với danh sách cũ (tp_order_code,
     * tp_order_status, inventory_code) + tên trạng thái tiếng Việt, đối tác, lý do từ chối, còn giữ lô.
     * Chủ hàng: tắt integ.xeca.links_by_owner thì mọi chủ hàng (như 2.1.1); bật thì chủ hàng được gán, lọc thêm {owner} (_ownerScope).
     */
    async list_tab(args){
        const a = args || {};
        const tab = linkStatus.TABS[a.tab] ? a.tab : linkStatus.DEFAULT_TAB;
        const w = linkStatus.tabWhere(tab);
        const params = w.params.slice();
        const extra = this._filterWhere(a.filter, params) + this._ownerWhere(await this._ownerScope(a.owner), params);
        const rows = (await this.pool.query(
            `SELECT k.*, o.code AS tp_order_code, o.status AS tp_order_status, i.code AS inventory_code, h.partner,
                    EXISTS (SELECT 1 FROM wh_inventory_line l WHERE l.inventory = k.inventory AND l.status = ${rejected.LINE.ON_HOLD}) AS has_held,
                    ${UNRECEIVED_SQL} AS has_unreceived
             FROM xeca_link k
             LEFT JOIN tp_order o ON o.id = k.tp_order
             LEFT JOIN wh_inventory i ON i.id = k.inventory
             LEFT JOIN xeca_hub h ON h.warehouse = CASE WHEN k.leg = 1 THEN i.destination ELSE i.source END
             WHERE ${w.sql}${extra}
             ORDER BY k.updated_at DESC NULLS LAST LIMIT 200`, params)).rows;
        const requireDriver = await settings.readBool(this, settings.KEYS.REQUIRE_DRIVER);
        const handoverInput = await settings.readBool(this, settings.KEYS.HANDOVER_PACKS_INPUT);
        const receiverOn = await settings.readBool(this, settings.KEYS.RECEIVER_UPDATE);
        return rows.map(r => Object.assign(r, {tab, handover_packs_input: handoverInput, status_text: linkStatus.statusText(r.xeca_status, r.partner),
            // Huỷ dừng giữa chừng (§10 c): vận đơn đã huỷ mà còn giữ lô — hiện cảnh báo + nút "Huỷ" làm tiếp.
            cancel_unfinished: r.tp_order_status === rejected.TP.CANCELLED && r.has_held,
            // Lỗi kiểm thử lab 03/12/2026 số 5: gửi XECA bị lỗi, chưa tới XECA (vd thiếu khối lượng) — nút "Huỷ"; thiếu khối lượng thì nhắc cách sửa.
            can_cancel_unsent: rejected.unsentFailed(r, r.tp_order_status),
            missing_weight: rejected.unsentFailed(r, r.tp_order_status) && /thiếu khối lượng/.test(r.last_error),
            // Bước 4.3 (phương án A): chờ tài xế XECA nhận việc thay cho nút "Xuất kho XECA" (khi bật thiết lập); lệch kho; "Gửi lại".
            require_driver: requireDriver,
            driver_wait: requireDriver && r.leg === 1 && !r.driver_accepted_at && !linkStatus.shipReported(r),
            // Lỗi kiểm thử lab 03/12/2026 số 4: nút "Xuất kho XECA" chỉ khi tài xế XECA chưa nhận hàng (máy chủ cũng chặn — lib/ship-out.js).
            ship_out_block: r.leg === 1 ? linkStatus.shipOutBlock(r) : null,
            // Lỗi kiểm thử lab 03/12/2026 số 6: "Chốt chênh lệch" chỉ khi đã xuất kho, kho trung chuyển nhập xong, còn dòng chưa nhận.
            can_close_shortage: !linkStatus.closeShortageBlock(r, r.has_unreceived),
            // YCBS-03 đợt 3, Gói D: nút "Đổi người nhận" (khi bật integ.xeca.receiver_update).
            can_update_receiver: receiverOn && !receiverUpdate.block(r, r.tp_order_status),
            ship_report_pending: linkStatus.shipReportPending(r),
            can_resend: !linkStatus.resendBlock(r, r.tp_order_status),
            // Gói J: báo thiếu của tài xế XECA ở bước 7.
            shortage_pending: shortage.isPending(r), shortage_label: shortage.label(r)}));
    }

    /** Chi tiết đơn hàng của một dòng (chỉ đọc, quyền xem — lib/order-detail.js; YCBS-03 Gói I mục 4 kéo lên đợt 1). */
    async order_detail(tpOrderId){
        try {
            return await orderDetail.orderDetail(this.db, tpOrderId);
        } catch (e){
            if (e instanceof orderDetail.DetailError) throw new Error(e.message);
            throw e;
        }
    }

    /** Số đếm từng thẻ (cùng bộ lọc với danh sách): {waiting, rejected, confirmed, other}. */
    async tab_counts(args){
        const a = args || {};
        const params = [];
        const extra = this._filterWhere(a.filter, params) + this._ownerWhere(await this._ownerScope(a.owner), params);
        const rows = (await this.pool.query(
            `SELECT k.xeca_status, o.status AS order_status, count(*)::int AS n FROM xeca_link k LEFT JOIN tp_order o ON o.id = k.tp_order
             WHERE true${extra} GROUP BY k.xeca_status, o.status`, params)).rows;
        const out = {waiting: 0, rejected: 0, confirmed: 0, other: 0};
        for (const r of rows) out[linkStatus.tabOf(r.xeca_status, r.order_status)] += r.n;
        // Gói J: số đơn tài xế báo thiếu đang chờ thủ kho duyệt (hiện nổi trên thẻ "Đã xác nhận").
        out.shortage_pending = (await this.pool.query(
            `SELECT count(*)::int AS n FROM xeca_link k LEFT JOIN tp_order o ON o.id = k.tp_order WHERE k.shortage->>'state' = 'pending'
               AND (k.shortage->>'report_no')::int = COALESCE(k.shipped_report_no, 0)${extra}`, params)).rows[0].n;
        return out;
    }

    /**
     * "Chốt chênh lệch" (chặng 1): phần đã xuất mà kho trung chuyển không nhận là hao hụt — gọi wh.inventory.close_shortage của Lilog
     * (tự kiểm quyền, lý do bắt buộc) sau khi kiểm đơn đã xuất kho, kho trung chuyển đã nhập xong (lib/link-status.js closeShortageBlock).
     * @param {{tp_order, reason}} args
     */
    async close_shortage(args){
        const a = typeof args === 'object' && args ? args : {tp_order: args};
        const id = await this._check_ship(a.tp_order);
        const link = (await this.pool.query(`SELECT k.*, ${UNRECEIVED_SQL} AS has_unreceived FROM xeca_link k WHERE k.tp_order = $1`, [id])).rows[0];
        const block = linkStatus.closeShortageBlock(link, link && link.has_unreceived);
        if (block) throw new Error(block);
        return this.db.getModel('wh.inventory', this.context).close_shortage(link.inventory, [], a.reason);
    }

    /** YCBS-03 đợt 3, Gói E phần 1: "Hàng đang đi đường" theo bộ lọc {leg, hub, product, from, to} (lib/in-transit.js). */
    async in_transit(filter){
        if (!(await settings.readBool(this, settings.KEYS.IN_TRANSIT_SCREEN))) throw new Error('Chưa bật màn "Hàng đang đi đường"');
        return require('../lib/in-transit').view(this.db, filter || {});
    }

    /** YCBS-03 đợt 3, Gói D: "Đổi người nhận" vận đơn chặng 2 — {tp_order, name, phone, note} (lib/receiver-update.js). */
    async update_receiver(args){
        const a = args || {};
        const id = await this._check_ship(a.tp_order);
        try {
            return await receiverUpdate.updateReceiver(this.db, this.context, Object.assign({}, a, {tp_order: id}),
                job => require('../worker').enqueue(this.db, job));
        } catch (e){
            if (e instanceof receiverUpdate.ReceiverError) throw new Error(e.message);
            throw e;
        }
    }

    /** "Huỷ" vận đơn bị đối tác từ chối (hoặc làm tiếp lần huỷ dở): {tp_order, reason?}. */
    async cancel_rejected(args){
        const a = typeof args === 'object' && args ? args : {tp_order: args};
        const id = await this._check_ship(a.tp_order);
        return rejected.cancelRejected(this.db, this.context, id, a.reason);
    }

    /** "Sửa và gửi lại": về Nháp, giữ lô — sửa trên form vận đơn rồi "Thử lại". */
    async reopen_rejected(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        return rejected.reopenRejected(this.db, this.context, id);
    }

    /** "Gửi lại không sửa": {tp_order, reason} — lý do bắt buộc. */
    async resend_rejected(args){
        const a = args || {};
        const id = await this._check_ship(a.tp_order);
        return rejected.resendRejected(this.db, this.context, id, a.reason, (db, tp, opts) => require('../worker').resend(db, tp, opts));
    }

    // ─── YCBS-03 Gói J — tài xế báo thiếu ở bước 7 ───────────────────────────────────────────

    /** Báo thiếu đang chờ duyệt + kiểm người bấm được gán kho nguồn (kho tổng) của phiếu chuyển kho. */
    async _pending_shortage(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        const {link, inv} = await readable(shipOut.loadLink(this.db, id));
        if (!shortage.isPending(link)) throw new Error('Không có báo thiếu chờ duyệt cho vận đơn này (đã xử lý hoặc Lilog đã có lần báo xuất kho mới)');
        // Như Lilog kiểm khi xuất kho (wh.inventory._check_permission): quyền "Gắn tất cả các kho" coi như được gán mọi kho.
        const assigned = this._user_can('wh_all_warehouse') || (await this.pool.query('SELECT 1 FROM wh_warehouse_user WHERE party = $1 AND warehouse = $2 LIMIT 1',
            [this.user.party_id, inv.source])).rowCount > 0;
        if (!assigned){
            const wh = (await this.pool.query('SELECT code, name FROM wh_warehouse WHERE id = $1', [inv.source])).rows[0] || {};
            throw new Error(`Bạn chưa được gán kho ${wh.code || inv.source}${wh.name ? ` (${wh.name})` : ''} — chỉ thủ kho của kho tổng xuất hàng mới duyệt được`);
        }
        return {id, link, inv};
    }

    /** "Duyệt nhập lại": nhập lại phần chênh tài xế báo (dưới tài khoản thủ kho), báo XECA lần báo xuất kho mới. */
    async approve_shortage(tpOrderId){
        const {id, link, inv} = await this._pending_shortage(tpOrderId);
        const rec = link.shortage;
        const pl = shortage.plan(link, await shipOut.originLines(this.db, inv.id), rec);
        if (pl.errors.length) throw new Error(pl.errors.join('; '));
        const r = await readable(shortage.apply(this.db, this.context, id, pl.items,
            {enqueue: job => require('../worker').enqueue(this.db, job), report: !rec.all_zero}));
        Object.assign(rec, {state: shortage.STATE.RETURNED, receipt: r.receipt || null, returned_at: new Date().toISOString(), returned_by: this.user.username});
        await shortage.save(this.db, id, rec);
        await this.db.getModel('tp.order.history', this.context).write({tporder: id, category: 'xeca', who: this.user.username,
            action: 'XECA: thủ kho duyệt nhập lại phần chênh tài xế báo thiếu', info: {receipt: r.receipt, report_no: r.report_no, lines: rec.lines}});
        // YCBS-03 đợt 3 (việc 10 — C1): kho trung chuyển đã nhập kho xong thì tự đóng phần vừa nhập lại còn treo (khi bật thiết lập).
        await closeReturned(this.db, this.context, id).catch(() => {});
        return {ok: true, receipt: r.receipt, report_no: r.report_no, all_zero: !!rec.all_zero};
    }

    /** "Không đồng ý": {tp_order, reason} — lý do bắt buộc; báo XECA mở khoá nhận hàng (tài xế, nhóm XECA, BTCOM được báo). */
    async decline_shortage(args){
        const a = args || {};
        const reason = String(a.reason || '').trim();
        if (!reason) throw new Error('Phải nhập lý do không đồng ý');
        if (reason.length > shortage.REASON_MAX) throw new Error(`Lý do tối đa ${shortage.REASON_MAX} ký tự`);
        const {id, link} = await this._pending_shortage(a.tp_order);
        const rec = Object.assign(link.shortage, {state: shortage.STATE.DECLINED, declined_reason: reason, declined_by: this.user.username,
            declined_at: new Date().toISOString()});
        await shortage.save(this.db, id, rec);
        await this.db.getModel('tp.order.history', this.context).write({tporder: id, category: 'xeca', who: this.user.username,
            action: 'XECA: thủ kho không đồng ý số tài xế báo thiếu', info: {reason, lines: rec.lines}});
        await require('../worker').enqueue(this.db, {kind: 'shortage_declined', tp_order: id, report_no: rec.report_no, reason, by: this.user.username},
            `declined-${rec.report_no}-${Date.now()}`);
        return {ok: true};
    }

    // ─── b7 — thủ kho kho tổng (lib/ship-out.js) ──────────────────────────────────────────────

    _enqueue(){
        return job => require('../worker').enqueue(this.db, job);
    }

    async _check_ship(tpOrderId){
        const id = parseInt(tpOrderId, 10);
        const order = (await this.pool.query('SELECT owner FROM tp_order WHERE id = $1', [id])).rows[0];
        if (!order) throw new Error(`Không có vận đơn ${tpOrderId}`);
        const StorerUser = this.db.getModel('wh.storer.user', this.context);
        if (!(await StorerUser.has_access(order.owner))) throw new Error('Bạn không được gán chủ hàng của vận đơn này');
        return id;
    }

    /**
     * "Xuất kho XECA": FEFO trên kho tổng, trừ tồn, báo XECA.
     * opts.handover_packs (YCBS-03 Gói C, không bắt buộc): "Tổng số kiện thực giao" (số nguyên) — chỉ nhận khi bật
     * integ.xeca.handover_packs_input; lưu trên xeca_link và gửi kèm mọi lần báo xuất kho. Lưu TRƯỚC khi xuất để lần báo đầu đã có số.
     */
    async ship_out(tpOrderId, opts){
        const id = await this._check_ship(tpOrderId);
        const hp = opts && opts.handover_packs;
        if (hp != null && hp !== '' && await settings.readBool(this, settings.KEYS.HANDOVER_PACKS_INPUT)){
            const n = Number(hp);
            if (!Number.isInteger(n) || n < 0 || n > 100000) throw new Error('Tổng số kiện thực giao phải là số nguyên từ 0');
            // Không ghi số kiện cho đơn không còn xuất kho được (đã qua bước nhận hàng — lỗi kiểm thử lab 03/12/2026 số 4).
            const link = (await this.pool.query('SELECT * FROM xeca_link WHERE tp_order = $1', [id])).rows[0];
            const blocked = link && linkStatus.shipOutBlock(link);
            if (blocked) throw new Error(blocked);
            await this.pool.query('UPDATE xeca_link SET handover_packs = $2, updated_at = NOW() WHERE tp_order = $1', [id, n]);
        }
        return readable(shipOut.shipOut(this.db, this.context, id, this._enqueue()));
    }

    /** "Nhập lại phần chênh": {tp_order, items: [{source_line_id, lot, qty}]}. */
    async return_diff(args){
        const a = args || {};
        const id = await this._check_ship(a.tp_order);
        const r = await readable(shipOut.returnDiff(this.db, this.context, id, a.items, this._enqueue()));
        // YCBS-03 đợt 3 (việc 10 — C1): như approve_shortage.
        await closeReturned(this.db, this.context, id).catch(() => {});
        return r;
    }

    /** "Gửi lại lô / HSD" sau khi BTCOM sửa trên phiếu. */
    async send_lot_update(tpOrderId){
        const id = await this._check_ship(tpOrderId);
        return readable(shipOut.sendLotUpdate(this.db, id, this._enqueue()));
    }

    /**
     * "In tờ khai": XECA cấp số (lần đầu) và trả PDF 02 liên; in lại có dòng "BẢN IN LẠI LẦN n" (SPEC-ycbs01 §11.2 L5).
     * @returns {{no, status, issued_at, print_no, file}}
     */
    async print_tokhai(args){
        const a = typeof args === 'object' && args ? args : {tp_order: args};
        const id = await this._check_ship(a.tp_order);
        // Chặn khi đối tác chưa xác nhận (YCBS-03 Gói H §3.4) — trước khi gọi XECA.
        const {link} = await readable(shipOut.loadLink(this.db, id));
        if (!(Number(link.shipped_report_no) > 0)) throw new Error('Chưa "Xuất kho XECA" — XECA chỉ cấp tờ khai sau khi nhận báo xuất kho');
        const provider = await require('../lib/push').getProvider(this.db);
        if (!provider) throw new Error('Chưa có Service Provider xeca-khovan');
        try {
            const out = await provider.tokhai({source_id: String(id), printed_by: this.user.username,
                reprint: !!a.reprint, reason: a.reason || undefined});
            // Gói J: in được tờ khai mới sau khi nhập lại phần thiếu -> hết nhãn "in tờ khai mới".
            if (link.shortage && link.shortage.state === shortage.STATE.RETURNED && Number(link.shortage.report_no) < Number(link.shipped_report_no)){
                await shortage.save(this.db, id, Object.assign(link.shortage, {state: shortage.STATE.DONE, tokhai_no: out && out.no}));
            }
            return out;
        } catch (e){
            // Hiện nguyên lý do cho thủ kho (xe không rời kho khi chưa có tờ khai — YCBS-01 §5.3).
            throw new Error(`Không cấp được tờ khai: ${[e.code || e.message].concat(e.details || []).join('; ')}`);
        }
    }
}

module.exports = withIndexes(XecaLink);
