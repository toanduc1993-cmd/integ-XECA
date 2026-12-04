const path = require('path');
const core = require('template-core'),
    RouteBuilder = core.RouteBuilder;
const rateLimit = require('express-rate-limit');
const p = require('./auth');
const {KEYS} = require('./lib/settings');
const settings = require('./lib/settings');
const dropCheck = require('./lib/drop-check');
const {handleEvent, EventError} = require('./lib/handlers');
const {hubStock, StockError} = require('./lib/hub-stock');
const installer = require('./lib/install');

/**
 * Tích hợp XECA Kho vận (ADR XK-0002/0003; PLAN-lilog-btcom-tich-hop-xeca).
 *  - Đẩy yêu cầu: vận đơn có carrier provider 'xeca' chuyển READY/CANCELLED -> worker xeca-push.
 *  - Nhận sự kiện: POST /integ/xeca/:provider/events (Bearer = webhookToken của Service Provider).
 */
const root = {
    id: 'integ-xeca',
    prefix: '/integ/xeca',
    name: 'Tích hợp XECA Kho vận',
    permissions: p,
    router: core.Router(),
    models: ['xeca.hub', 'xeca.link', 'xeca.event.inbox', 'xeca.lot.proposal'],
};

/** Thiết lập của gói (mô tả dưới 200 ký tự — cột res_setting.description cho 250; kiểm thử test_install.js). */
function settingDefs(){
    const base = {category: 'integ.xeca', module: 'integ-xeca'};
    const settings = [
        {id: KEYS.PROVIDER, name: 'XECA - Service Provider', description: 'ID bản ghi System → Service Providers (class xeca-khovan)', datatype: 'string', _value: 'xeca-khovan'},
        {id: KEYS.SERVICE_USER, name: 'XECA - Tài khoản dịch vụ', description: 'Username xử lý sự kiện từ XECA', datatype: 'string', _value: 'svc-xeca'},
        // YCBS-03 gói A (2.0.0): kiểm người nhận khi tạo lệnh giao chặng 2 — cùng danh sách với xeca-khovan.print.invalid_values của XECA.
        {id: dropCheck.KEYS.INVALID, name: 'XECA - Giá trị không hợp lệ (người nhận)',
            description: 'Phân cách bằng dấu |, không phân biệt hoa thường. Giống thiết lập xeca-khovan.print.invalid_values của XECA',
            datatype: 'string', _value: dropCheck.DEFAULT_INVALID.join('|')},
        {id: dropCheck.KEYS.BLOCK, name: 'XECA - Chặn tạo lệnh chặng 2 khi người nhận không hợp lệ',
            description: 'true = không tạo lệnh; false (mặc định) = vẫn tạo, chỉ cảnh báo. Bật sau khi BTCOM sửa xong danh mục khách hàng',
            datatype: 'string', _value: 'false'},
        // YCBS-03 Gói H (bước 4.3, phương án A): bật SAU khi XECA Kho vận đã bật gửi sự kiện tài xế nhận việc và Lilog đã nhận được.
        {id: KEYS.REQUIRE_DRIVER, name: 'XECA - Chỉ xuất kho chặng 1 khi tài xế XECA đã nhận việc',
            description: 'true = ẩn nút "Xuất kho XECA" và từ chối xuất kho cho tới khi XECA báo tài xế đã nhận việc (bước 6); ' +
                'false (mặc định) = như cũ. Bật theo thứ tự trong ghi chú phát hành YCBS-03 Gói H',
            datatype: 'string', _value: 'false'},
        // YCBS-03 Gói J: bật SAU khi XECA Kho vận đã bật gửi sự kiện báo thiếu (xeca-khovan.lilog.pickup_shortage_events) cùng chế độ.
        {id: KEYS.SHORTAGE_MODE, name: 'XECA - Tài xế báo thiếu ở bước 7: cách nhập lại kho tổng',
            // Giải thích đầy đủ: HDSD_Lilog_BTCOM_Module_XECA.md mục 5a.
            description: 'off (mặc định) = ghi lịch sử, báo thủ kho, nhập lại tay; approve = thủ kho duyệt nhập lại; auto = tự nhập lại. ' +
                'Đặt giống thiết lập XECA. Chi tiết: hướng dẫn Lilog, mục 5a',
            datatype: 'string', _value: 'off'},
        // YCBS-03 Gói C (2.1.0): số kiện. Bật SAU khi XECA Kho vận đợt 2 đã lên (XECA cũ không nhận trường handover_packs).
        {id: KEYS.HANDOVER_PACKS_INPUT, name: 'XECA - Nhập "Tổng số kiện thực giao" khi "Xuất kho XECA"',
            description: 'true = ô "Tổng số kiện thực giao" khi "Xuất kho XECA" (gửi kèm báo xuất kho; tài xế đếm theo ở bước 7, 9) ' +
                'và cột Số kiện ở chi tiết đơn hàng; false (mặc định) = như cũ',
            datatype: 'string', _value: 'false'},
        {id: KEYS.BLOCK_MISSING_PACK, name: 'XECA - Chặn tạo yêu cầu khi mặt hàng thiếu quy cách đóng gói',
            description: 'true = không tạo yêu cầu XECA khi có mặt hàng thiếu quy cách (số đơn vị một thùng); false (mặc định) = chỉ cảnh báo. ' +
                'Bật khi BTCOM bổ sung xong danh mục (lệnh xuat-ban-ke.js)',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3 (Phần 2, việc 10 — C1). Tài khoản dịch vụ cần quyền wh_inv_close_shortage (quản trị Lilog cấp — ghi chú phát hành).
        {id: KEYS.AUTO_CLOSE_RETURNED, name: 'XECA - Tự đóng phần đã nhập lại kho tổng trên phiếu chuyển kho',
            description: 'true = kho trung chuyển nhập kho xong thì gói tự chốt phần đã nhập lại kho tổng còn treo trên phiếu chuyển kho, ' +
                'lý do ghi mã phiếu nhập trả; false (mặc định) = như cũ',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3 (Phần 2, việc 11 — C2, C3). Bật khi đã bật số kiện (Gói C); không đổi kiểu dữ liệu gửi XECA.
        {id: KEYS.PACKS_BY_ORIGIN, name: 'XECA - Số kiện báo xuất kho theo dòng gốc',
            description: 'true = số kiện gửi XECA khi báo xuất kho lấy theo dòng gốc gói lưu lúc xuất kho, chia cho các lô, tổng đúng số Lilog ' +
                'của dòng gốc; false (mặc định) = cộng các dòng tách như cũ',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3 (Phần 2, việc 12 — C4). Đổi dữ liệu gửi XECA (trường qty_box_source): chỉ bật khi XECA Kho vận đợt 3 đã lên.
        {id: KEYS.PACKS_FROM_PACKAGING, name: 'XECA - Gói tính số kiện khi Lilog để trống',
            description: 'true = dòng Lilog chưa có số kiện mà mặt hàng có quy cách thì gói tính số lượng ÷ số đơn vị một thùng, gửi XECA kèm dấu ' +
                '"gói tính"; false (mặc định) = để trống. Bật sau khi XECA đợt 3 đã lên',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3, Gói I (mục 7.1–7.3). Chỉ đổi màn hình Lilog, không đổi dữ liệu gửi XECA.
        {id: KEYS.OUT_DETAIL_TABLE, name: 'XECA - Bảng chi tiết mặt hàng khi chọn phiếu xuất kho',
            description: 'true = chọn phiếu xuất kho ở "Tạo yêu cầu XECA" chặng 2 thì hiện bảng mặt hàng, lô và hạn dùng dự kiến, số kiện, ' +
                'khối lượng, đánh dấu đỏ dòng thiếu; false (mặc định) = như cũ',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3, Gói D. Sự kiện mới gửi XECA: chỉ bật khi XECA Kho vận đợt 3 đã lên.
        {id: KEYS.RECEIVER_UPDATE, name: 'XECA - Đổi người nhận vận đơn chặng 2',
            description: 'true = nút "Đổi người nhận" (họ tên, số điện thoại, ghi chú) ở vận đơn chặng 2 chưa giao xong, gửi XECA; ' +
                'false (mặc định) = không có nút. Bật sau khi XECA đợt 3 đã lên',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3, Gói E phần 1. Menu đọc thiết lập lúc Lilog khởi động.
        {id: KEYS.IN_TRANSIT_SCREEN, name: 'XECA - Màn "Hàng đang đi đường"',
            description: 'true = menu Vận chuyển → XECA → Hàng đang đi đường (theo mặt hàng / vận đơn, lọc, xuất Excel). Đổi xong khởi động lại Lilog. ' +
                'false (mặc định) = không có',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3, Gói E phần 2. Gọi cổng mới của XECA: chỉ bật khi XECA Kho vận đợt 3 đã lên.
        {id: KEYS.IN_TRANSIT_LOCATION, name: 'XECA - Vị trí hàng từ XECA trên màn "Hàng đang đi đường"',
            description: 'true = màn Hàng đang đi đường thêm cột bước, bên đang giữ hàng, người giữ, mốc gần nhất, cảnh báo chậm lấy từ XECA. ' +
                'Bật sau khi XECA đợt 3 đã lên',
            datatype: 'string', _value: 'false'},
        // YCBS-03 đợt 3, việc nhỏ (mục 19; quyết định 8 của Gói H để sau).
        {id: KEYS.LINKS_BY_OWNER, name: 'XECA - Vận đơn gửi XECA theo chủ hàng',
            description: 'true = màn Vận đơn gửi XECA chỉ hiện vận đơn của chủ hàng được gán cho người dùng, có ô lọc chủ hàng. ' +
                'false (mặc định) = mọi chủ hàng',
            datatype: 'string', _value: 'false'},
    ];
    return settings.map(s => Object.assign({}, base, s));
}

/** Các bước cài đặt ghi vào cơ sở dữ liệu: mỗi thiết lập một bước (một thiết lập lỗi không chặn thiết lập khác), rồi kiểm cột migration. */
function installSteps(db){
    const Setting = db.getModel('res.setting');
    return settingDefs().map(s => [`thiết lập ${s.id}`, () => Setting.write(s, {write_only: true})])
        .concat([['kiểm tra cột do migration của gói thêm', () => installer.checkMigrationColumns(db.pool)]]);
}

/**
 * Cài đặt (lib/install.js): mỗi bước tự bắt lỗi, làm tiếp bước sau; lưu trạng thái integ.xeca.install_status; lỗi thì báo người có quyền
 * integ_xeca_manage. KHÔNG ném lỗi — gói không bao giờ làm Lilog ngừng khởi động.
 * @param {Array} [extra] bước chạy trước (init(): menu, hàng đợi)
 */
root.install = async function(db, extra = []){
    return installer.install(db, extra.concat(installSteps(db)), db.app && db.app.logger);
};
root.settingDefs = settingDefs;

const providers = require('template-core/services/providers');
providers.register_file(path.resolve(__dirname, './providers/xeca-khovan'));

const worker = require('./worker');
root.init = function(app){
    // Menu và hàng đợi là bước cài đặt như các bước khác: lỗi thì ghi lại, Lilog vẫn khởi động (trước đây registerNav() ném lỗi làm hỏng
    // khởi động của cả Lilog). Bước đầu chạy đồng bộ ngay trong init() như cũ.
    root.install(app.db, [
        ['menu Vận chuyển → XECA', () => registerNav(app.db)],
        ['hàng đợi gửi vận đơn và nhận sự kiện', () => worker.listen(app.db)],
    ]).catch(err => app.logger.error({err: err.message}, 'integ-xeca install failed')); // install() không ném; phòng hờ
};

// ─── Webhook nhận sự kiện (không dùng session — xác thực bằng token của provider) ───────────
const eventLimit = rateLimit({windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false});

/** Xác thực Bearer = webhookToken của Service Provider :provider. */
async function providerAuthorized(req){
    const SP = req.db.getModel('sys.service.provider');
    const exist = await req.db.pool.query('SELECT 1 FROM sys_service_provider WHERE id = $1', [req.params.provider]);
    const client = exist.rowCount ? await SP.get_provider(req.params.provider) : null;
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return Boolean(client && typeof client.check_webhook_token === 'function' && client.check_webhook_token(token));
}

root.router.post('/:provider/events', eventLimit, async function(req, res){
    try {
        if (!(await providerAuthorized(req))){
            return res.status(401).json({ok: false, error: {code: 'UNAUTHORIZED'}});
        }
        const result = await handleEvent(req.db, req.body);
        res.json({ok: true, result});
    } catch (e){
        const http = e instanceof EventError ? e.http : 500;
        if (http >= 500) req.core.logger.error({stack: e.stack, category: 'integ-xeca.event'}, e.message);
        else req.core.logger.warn({code: e.code, details: e.details, category: 'integ-xeca.event'}, 'xeca event rejected');
        res.status(http).json({ok: false, error: {code: e.code || 'ERROR', message: e.message, details: e.details || []}});
    }
});

// Tra tồn kho trung chuyển cho XECA (YCBS-01 §11.3) — cùng token với webhook sự kiện.
root.router.get('/:provider/stock', eventLimit, async function(req, res){
    try {
        if (!(await providerAuthorized(req))){
            return res.status(401).json({ok: false, error: {code: 'UNAUTHORIZED'}});
        }
        res.json(Object.assign({ok: true}, await hubStock(req.db, req.query.warehouse)));
    } catch (e){
        const http = e instanceof StockError ? e.http : 500;
        if (http >= 500) req.core.logger.error({stack: e.stack, category: 'integ-xeca.stock'}, e.message);
        res.status(http).json({ok: false, error: {code: e.code || 'ERROR', message: e.message}});
    }
});

// YCBS-03 đợt 3, Gói F (mục 10.1): nhật ký nhập xuất kho trung chuyển cho XECA, tối đa 31 ngày — cùng token, cùng phạm vi với tra tồn.
root.router.get('/:provider/journal', eventLimit, async function(req, res){
    try {
        if (!(await providerAuthorized(req))){
            return res.status(401).json({ok: false, error: {code: 'UNAUTHORIZED'}});
        }
        res.json(Object.assign({ok: true}, await require('./lib/hub-journal').hubJournal(req.db, req.query.warehouse, req.query.from, req.query.to)));
    } catch (e){
        const http = e instanceof StockError ? e.http : 500;
        if (http >= 500) req.core.logger.error({stack: e.stack, category: 'integ-xeca.journal'}, e.message);
        res.status(http).json({ok: false, error: {code: e.code || 'ERROR', message: e.message}});
    }
});

// ─── Màn quản lý (đăng nhập) ────────────────────────────────────────────────────────────
root.router.use(core.auth.authenticated);
// Màn XECA nằm dưới menu Vận chuyển: lấy nav của module `transport` qua registry của lõi, lúc
// có request (không require('../transport') — gói không nằm cạnh module Lilog; SPEC-integ-xeca-tach-goi §4.2).
root.router.use(function(req, res, next){
    const modTransport = core.modules.get('transport');
    if (!modTransport) return next(new Error('integ-xeca cần module "transport" trong config.modules'));
    res.locals.moduleNavigations = modTransport.nav.build(req);
    res.locals.moduleName = modTransport.name;
    next();
});
/** Khung cảnh báo "cài đặt chưa hoàn tất" trên mọi màn Vận chuyển → XECA (views/_install-banner.pug) tới khi cài đặt lại thành công. */
function installBanner(req, res, next){
    installer.readStatus(req.db).then(s => {
        res.locals.xecaInstall = installer.bannerOf(s);
        next();
    }, () => next());
}
root.router.use(installBanner);
root.installBanner = installBanner;
function render(view, perm){
    return function(req, res, next){
        try {
            req.required(perm);
            // Quyền của người xem: trang ẩn nút mà người đó không được làm (máy chủ vẫn kiểm) — YCBS-03 Gói H.
            res.render(`integ-xeca:${view}`, {canShip: !!req.allowTo(p.SHIP), canCreate: !!req.allowTo(p.CREATE), canManage: !!req.allowTo(p.MANAGE)});
        } catch (e){
            next(e);
        }
    };
}
const rt = new RouteBuilder(root.prefix);
rt.get('integ-xeca-request-new', '/requests/new', render('request-new', p.CREATE));
rt.get('integ-xeca-links', '/links', render('links', p.VIEW));
rt.get('integ-xeca-hubs', '/hubs', render('hubs', p.MANAGE));
rt.get('integ-xeca-lot-proposals', '/lot-proposals', render('lot-proposals', p.VIEW));
// YCBS-03 đợt 3, Gói E phần 1: "Hàng đang đi đường" (trang + tệp CSV) — chỉ khi bật integ.xeca.in_transit_screen.
function inTransitOn(req, res, next){
    settings.readBool(req.db, KEYS.IN_TRANSIT_SCREEN).then(on => (on ? next() : res.status(404).type('text/plain; charset=utf-8')
        .send('Chưa bật màn "Hàng đang đi đường" (integ.xeca.in_transit_screen)')), next);
}
rt.get('integ-xeca-in-transit', '/in-transit', [inTransitOn, render('in-transit', p.VIEW)]);
rt.get('integ-xeca-in-transit-csv', '/in-transit.csv', [inTransitOn, async function(req, res){
    try {
        req.required(p.VIEW);
        const body = await require('./lib/in-transit').exportCsv(req.db, req.query, req.query.by === 'order' ? 'order' : 'product');
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="hang-dang-di-duong-${req.query.by === 'order' ? 'theo-van-don' : 'theo-mat-hang'}.csv"`);
        res.send(body);
    } catch (e){
        res.status(422).type('text/plain; charset=utf-8').send(e.message);
    }
}]);
// b7 — "In tờ khai": PDF 02 liên do XECA cấp (SPEC-ycbs01 §11.2 L5). ?reprint=1&reason=… khi in lại.
rt.get('integ-xeca-tokhai', '/links/:id/tokhai.pdf', async function(req, res, next){
    try {
        req.required(p.SHIP);
        const Link = req.db.getModel('xeca.link', {user: req.user});
        const r = await Link.print_tokhai({tp_order: req.params.id, reprint: req.query.reprint === '1', reason: req.query.reason || undefined});
        res.set('Content-Type', 'application/pdf');
        res.set('Content-Disposition', `inline; filename="${encodeURIComponent(r.file.name || r.no + '.pdf')}"`);
        res.send(Buffer.from(r.file.base64, 'base64'));
    } catch (e){
        res.status(422).type('text/plain; charset=utf-8').send(e.message);
    }
});
rt.build(root.router);

/**
 * Menu Vận chuyển → XECA. Gọi trong init() (chỉ chạy khi app boot qua core/module.js), KHÔNG lúc require
 * file: script CLI (setup.js db --sync…) require module mà không nạp registry. `transport` đứng trước
 * integ-xeca trong config.modules nên đã có trong registry khi init() chạy.
 */
async function registerNav(db){
    const modTransport = core.modules.get('transport');
    if (!modTransport) throw new Error('integ-xeca cần module "transport" đứng trước nó trong config.modules');
    const children = [
        {text: 'Tạo yêu cầu XECA', id: 'integ-xeca-request-new', url: 'integ-xeca-request-new', p: p.CREATE},
        {text: 'Vận đơn gửi XECA', id: 'integ-xeca-links', url: 'integ-xeca-links', p: p.VIEW},
        {text: 'Đề xuất đổi lô', id: 'integ-xeca-lot-proposals', url: 'integ-xeca-lot-proposals', p: p.VIEW},
        {text: 'Kho trung chuyển', id: 'integ-xeca-hubs', url: 'integ-xeca-hubs', p: p.MANAGE},
    ];
    // YCBS-03 đợt 3, Gói E phần 1: chỉ khi bật integ.xeca.in_transit_screen (tắt: menu như 2.1.1). Lỗi đọc thiết lập -> coi như tắt.
    const inTransit = db ? await settings.readBool(db, KEYS.IN_TRANSIT_SCREEN).catch(() => false) : false;
    if (inTransit) children.splice(2, 0, {text: 'Hàng đang đi đường', id: 'integ-xeca-in-transit', url: 'integ-xeca-in-transit', p: p.VIEW});
    modTransport.nav.register([{parent: 'root', id: 'integ-xeca', url: '#', text: 'XECA', p: p.VIEW, children}]);
    return children.map(c => c.id);
}

// Cho kiểm thử: menu theo thiết lập (đợt 3, Gói E phần 1).
root._registerNav = registerNav;
module.exports = root;
