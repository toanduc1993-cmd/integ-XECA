const path = require('path');
const core = require('template-core'),
    RouteBuilder = core.RouteBuilder;
const rateLimit = require('express-rate-limit');
const p = require('./auth');
const {KEYS} = require('./lib/settings');
const {handleEvent, EventError} = require('./lib/handlers');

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
    models: ['xeca.link', 'xeca.event.inbox', 'xeca.lot.proposal'],
};

root.install = async function(db){
    const Setting = db.getModel('res.setting');
    const base = {category: 'integ.xeca', module: 'integ-xeca'};
    const settings = [
        {id: KEYS.PROVIDER, name: 'XECA - Service Provider', description: 'ID bản ghi System → Service Providers (class xeca-khovan)', datatype: 'string', _value: 'xeca-khovan'},
        {id: KEYS.SN_WAREHOUSE, name: 'XECA - Kho Sao Nghệ', description: 'ID kho (wh.warehouse) Kho Sao Nghệ', datatype: 'number', _value: '0'},
        {id: KEYS.SN_LOCATION, name: 'XECA - Vị trí nhận tại Kho Sao Nghệ', description: 'ID vị trí (wh.location) để nhập kho b12', datatype: 'number', _value: '0'},
        {id: KEYS.SERVICE_USER, name: 'XECA - Tài khoản dịch vụ', description: 'Username xử lý sự kiện từ XECA', datatype: 'string', _value: 'svc-xeca'},
    ];
    for (const s of settings){
        await Setting.write(Object.assign({}, base, s), {write_only: true});
    }
};

const providers = require('template-core/services/providers');
providers.register_file(path.resolve(__dirname, './providers/xeca-khovan'));

const worker = require('./worker');
root.init = function(app){
    root.install(app.db).catch(err => app.logger.error({err: err.message}, 'integ-xeca install failed'));
    worker.listen(app.db);
};

// ─── Webhook nhận sự kiện (không dùng session — xác thực bằng token của provider) ───────────
const eventLimit = rateLimit({windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false});
root.router.post('/:provider/events', eventLimit, async function(req, res){
    try {
        const SP = req.db.getModel('sys.service.provider');
        const exist = await req.db.pool.query('SELECT 1 FROM sys_service_provider WHERE id = $1', [req.params.provider]);
        const client = exist.rowCount ? await SP.get_provider(req.params.provider) : null;
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!client || typeof client.check_webhook_token !== 'function' || !client.check_webhook_token(token)){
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

// ─── Màn quản lý (đăng nhập) ────────────────────────────────────────────────────────────
root.router.use(core.auth.authenticated);
const modTransport = require('../transport');
root.router.use(function(req, res, next){
    res.locals.moduleNavigations = modTransport.nav.build(req);
    res.locals.moduleName = modTransport.name;
    next();
});
function render(view, perm){
    return function(req, res, next){
        try {
            req.required(perm);
            res.render(`integ-xeca:${view}`);
        } catch (e){
            next(e);
        }
    };
}
const rt = new RouteBuilder(root.prefix);
rt.get('integ-xeca-request-new', '/requests/new', render('request-new', p.CREATE));
rt.get('integ-xeca-links', '/links', render('links', p.VIEW));
rt.get('integ-xeca-lot-proposals', '/lot-proposals', render('lot-proposals', p.VIEW));
rt.build(root.router);

modTransport.nav.register([
    {parent: 'root', id: 'integ-xeca', url: '#', text: 'XECA', p: p.VIEW, children: [
        {text: 'Tạo yêu cầu XECA', id: 'integ-xeca-request-new', url: 'integ-xeca-request-new', p: p.CREATE},
        {text: 'Vận đơn gửi XECA', id: 'integ-xeca-links', url: 'integ-xeca-links', p: p.VIEW},
        {text: 'Đề xuất đổi lô', id: 'integ-xeca-lot-proposals', url: 'integ-xeca-lot-proposals', p: p.VIEW},
    ]},
]);

module.exports = root;
