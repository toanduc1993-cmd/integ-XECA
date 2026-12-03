/**
 * Cài đặt gói theo bước có tên, KHÔNG làm Lilog ngừng khởi động (lib/install.js; ghi chú phát hành YCBS-03 đợt 2 mục
 * "Gói integ-XECA cài đặt chưa hoàn tất"). Bước lỗi: ghi lại, làm tiếp; lưu integ.xeca.install_status; khung cảnh báo trên các màn
 * Vận chuyển → XECA; báo chuông người có quyền integ_xeca_manage.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const installer = require('../lib/install');

function fakeLogger(){
    const lines = [];
    const rec = level => (obj, msg) => lines.push({level, obj, msg});
    // Đúng các mức của bộ ghi nhật ký lõi Lilog: info / warn / error / debug / trace (không có fatal).
    return {lines, info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug'), trace: rec('trace')};
}

/**
 * Cơ sở dữ liệu giả: res_setting trong bộ nhớ, cột xeca_link, vai trò, chuông.
 * @param {{columns?: string[], failSetting?: string, managers?: number[], status?: object}} o
 */
function fakeDb({columns = installer.MIGRATION_COLUMNS.xeca_link, failSetting = null, managers = [7, 8], status = null} = {}){
    const settings = new Map();
    if (status) settings.set(installer.STATUS_KEY, JSON.stringify(status));
    const notices = [];
    const sql = [];
    const log = fakeLogger();
    const pool = {query: async (text, params = []) => {
        sql.push(text);
        if (/FROM information_schema.columns/.test(text)) return {rows: params[0] === 'xeca_link' ? columns.map(c => ({column_name: c})) : [], rowCount: 1};
        if (/^SELECT _value FROM res_setting/.test(text)){
            return settings.has(params[0]) ? {rows: [{_value: settings.get(params[0])}], rowCount: 1} : {rows: [], rowCount: 0};
        }
        if (/FROM account a LEFT JOIN account_role/.test(text)){
            assert.equal(params[0], '%,integ_xeca_manage,%', 'lọc theo quyền integ_xeca_manage');
            assert.match(text, /a\.admin IS TRUE OR/, 'tài khoản quản trị có mọi quyền');
            return {rows: managers.map(id => ({id})), rowCount: managers.length};
        }
        throw new Error('SQL chưa giả lập: ' + text);
    }};
    const db = {
        pool, app: {logger: log},
        getModel(name){
            // Giống model res.setting của lõi: write_only chỉ tạo khi chưa có; write thường tạo hoặc cập nhật theo id.
            if (name === 'res.setting') return {write: async (s, opts = {}) => {
                if (s.id === failSetting) throw Object.assign(new Error('value too long for type character varying(250)'), {code: '22001'});
                if (String(s.description || '').length > 250) throw Object.assign(new Error('value too long for type character varying(250)'), {code: '22001'});
                if (opts.write_only && settings.has(s.id)) return;
                settings.set(s.id, s._value);
            }};
            if (name === 'sys.notification') return {write: async n => { notices.push(n); }};
            throw new Error('model chưa giả lập: ' + name);
        },
    };
    return {db, settings, notices, sql, log, status: () => JSON.parse(settings.get(installer.STATUS_KEY))};
}

describe('Bước cài đặt tự bắt lỗi, làm tiếp (runSteps)', () => {
    it('bước lỗi được ghi lại kèm tên bước và lỗi gốc, các bước sau vẫn chạy, không ném lỗi', async () => {
        const log = fakeLogger();
        const ran = [];
        const s = await installer.runSteps([
            ['một', () => ran.push(1)],
            ['hai', async () => { throw Object.assign(new Error('hỏng'), {code: '22001'}); }],
            ['ba', () => ran.push(3)],
        ], log);
        assert.deepEqual(ran, [1, 3]);
        assert.equal(s.ok, false);
        assert.equal(s.done, 2);
        assert.deepEqual(s.failed, [{step: 'hai', error: 'hỏng', code: '22001'}]);
        assert.equal(s.version, require('../package.json').version);
        assert.ok(!Number.isNaN(Date.parse(s.at)));
        const err = log.lines.find(l => l.level === 'error');
        assert.equal(err.obj.step, 'hai');
        assert.match(err.msg, /integ-xeca install failed ở bước "hai" — làm tiếp các bước sau, Lilog vẫn chạy/);
    });

    it('mọi bước xong: ok, không có bước lỗi', async () => {
        const s = await installer.runSteps([['một', () => {}]]);
        assert.deepEqual([s.ok, s.done, s.failed], [true, 1, []]);
    });
});

describe('Kiểm cột do migration của gói thêm', () => {
    it('danh sách cột khớp mọi "ADD COLUMN" trong migrations/*.js', () => {
        const dir = path.join(__dirname, '..', 'migrations');
        const added = {};
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.js'))){
            for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/ALTER TABLE (\w+) ADD COLUMN IF NOT EXISTS (\w+)/g)){
                (added[m[1]] = added[m[1]] || []).push(m[2]);
            }
        }
        assert.deepEqual(Object.fromEntries(Object.entries(added).map(([t, c]) => [t, c.slice().sort()])),
            Object.fromEntries(Object.entries(installer.MIGRATION_COLUMNS).map(([t, c]) => [t, c.slice().sort()])));
    });

    it('thiếu cột (chưa chạy migration): lỗi nêu cột và cách sửa', async () => {
        const {db} = fakeDb({columns: installer.MIGRATION_COLUMNS.xeca_link.filter(c => c !== 'handover_packs')});
        await assert.rejects(installer.checkMigrationColumns(db.pool), e => e.code === 'MIGRATION_MISSING' &&
            /thiếu cột xeca_link.handover_packs — chưa chạy migration của gói/.test(e.message));
    });

    it('đủ cột: không lỗi', async () => {
        await installer.checkMigrationColumns(fakeDb().db.pool);
    });
});

describe('Trạng thái cài đặt, khung cảnh báo, báo người quản lý (install)', () => {
    const failing = [['thiết lập integ.xeca.x', async () => { throw new Error('value too long'); }], ['ổn', () => {}]];

    it('có bước lỗi: lưu trạng thái (phiên bản, thời điểm, bước lỗi, lỗi gốc), báo chuông người có quyền integ_xeca_manage', async () => {
        const f = fakeDb();
        const s = await installer.install(f.db, failing, f.log);
        assert.equal(s.ok, false);
        const saved = f.status();
        assert.deepEqual([saved.ok, saved.version, saved.failed], [false, installer.VERSION, [{step: 'thiết lập integ.xeca.x', error: 'value too long'}]]);
        assert.deepEqual(f.notices.map(n => n.receiver), [7, 8]);
        assert.equal(f.notices[0].message, 'Gói tích hợp XECA cài đặt chưa hoàn tất: bước "thiết lập integ.xeca.x" lỗi. Báo quản trị Lilog.');
        assert.deepEqual(f.notices[0].meta.url, {name: 'integ-xeca-links'});
    });

    it('khởi động lại vẫn lỗi y hệt: không báo chuông lặp; lỗi khác: báo lại', async () => {
        const f = fakeDb();
        await installer.install(f.db, failing, f.log);
        await installer.install(f.db, failing, f.log);
        assert.equal(f.notices.length, 2, 'chỉ lần đầu (2 người)');
        await installer.install(f.db, [['khác', () => { throw new Error('x'); }]], f.log);
        assert.equal(f.notices.length, 4);
    });

    it('cài đặt lại thành công: trạng thái ok, khung cảnh báo mất, không báo chuông', async () => {
        const f = fakeDb();
        await installer.install(f.db, failing, f.log);
        assert.ok(installer.bannerOf(await installer.readStatus(f.db)));
        const n = f.notices.length;
        await installer.install(f.db, [['ổn', () => {}]], f.log);
        assert.equal(f.status().ok, true);
        assert.equal(installer.bannerOf(await installer.readStatus(f.db)), null);
        assert.equal(f.notices.length, n);
    });

    it('lưu trạng thái chỉ qua model res.setting, không ghi thẳng bảng res_setting (ranh giới module)', async () => {
        const f = fakeDb({status: {ok: false, failed: [{step: 'cũ', error: 'x'}]}});
        await installer.install(f.db, [['ổn', () => {}]], f.log);
        assert.equal(f.status().ok, true, 'đã có trạng thái: ghi đè qua model');
        assert.ok(!f.sql.some(t => /^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\bres_setting\b/i.test(t)), 'không có câu ghi SQL thẳng vào res_setting');
    });

    it('chưa có thiết lập trạng thái: tạo mới qua model', async () => {
        const f = fakeDb();
        assert.ok(!f.settings.has(installer.STATUS_KEY));
        await installer.install(f.db, [['ổn', () => {}]], f.log);
        assert.equal(f.status().ok, true);
    });

    it('lưu trạng thái hoặc báo chuông lỗi: chỉ ghi nhật ký, không ném lỗi', async () => {
        const f = fakeDb();
        f.db.getModel = () => { throw new Error('không có model'); };
        const s = await installer.install(f.db, failing, f.log);
        assert.equal(s.ok, false);
        assert.ok(f.log.lines.some(l => /không lưu được trạng thái cài đặt/.test(l.msg)));
        assert.ok(f.log.lines.some(l => /không báo được người quản lý/.test(l.msg)));
    });

    it('khung cảnh báo nêu mọi bước lỗi', () => {
        const b = installer.bannerOf({ok: false, version: '2.1.1', at: 't', failed: [{step: 'a', error: 'x'}, {step: 'b', error: 'y'}]});
        assert.equal(b.text, 'Gói tích hợp XECA cài đặt chưa hoàn tất: bước "a", "b" lỗi. Báo quản trị Lilog.');
        assert.equal(installer.bannerOf(null), null);
        assert.equal(installer.bannerOf({ok: true, failed: []}), null);
    });

    it('trạng thái hỏng (không phải JSON) coi như chưa có', async () => {
        const f = fakeDb();
        f.settings.set(installer.STATUS_KEY, '{hỏng');
        assert.equal(await installer.readStatus(f.db), null);
    });
});

describe('Khung cảnh báo trên mọi màn Vận chuyển → XECA (views)', () => {
    const VIEWS = path.join(__dirname, '..', 'views');
    it('bốn màn đều nạp khung cảnh báo ngay đầu nội dung', () => {
        for (const v of ['links', 'request-new', 'hubs', 'lot-proposals']){
            assert.match(fs.readFileSync(path.join(VIEWS, `${v}.pug`), 'utf8'), /\nblock main\n {2}include _install-banner\.pug\n/, v);
        }
    });

    let pug = null;
    try { pug = require('pug'); } catch (e){ /* chạy cạnh Lilog mới có pug */ }
    it('dựng khung: câu cảnh báo cho mọi người, chi tiết lỗi gốc chỉ cho người quản lý; không có lỗi thì không hiện', {skip: !pug && 'không có pug (chạy cạnh Lilog)'}, () => {
        const render = pug.compileFile(path.join(VIEWS, '_install-banner.pug'));
        const x = installer.bannerOf({ok: false, version: '2.1.1', at: '2026-12-02T01:00:00Z',
            failed: [{step: 'thiết lập integ.xeca.x', error: 'value too long {{x}}', code: '22001'}]});
        const viewer = render({xecaInstall: x, canManage: false});
        assert.match(viewer, /Gói tích hợp XECA cài đặt chưa hoàn tất: bước &quot;thiết lập integ.xeca.x&quot; lỗi. Báo quản trị Lilog./);
        assert.match(viewer, /v-pre/);
        assert.doesNotMatch(viewer, /value too long/);
        const manager = render({xecaInstall: x, canManage: true});
        assert.match(manager, /value too long \{\{x\}\}/);
        assert.match(manager, /mã 22001/);
        assert.equal(render({xecaInstall: null, canManage: true}).trim(), '');
    });
});

describe('Gói thật (index.js): thiết lập, cài đặt, khởi động', () => {
    let root = null;
    try { root = require('../index'); } catch (e){ /* cần template-core của Lilog */ }
    const skip = !root && 'cần template-core (chạy cạnh Lilog)';

    it('mọi thiết lập có tên, mô tả dưới 200 ký tự (cột res_setting.description cho 250)', {skip}, () => {
        const defs = root.settingDefs().concat([installer.STATUS_SETTING]);
        assert.ok(defs.length >= 8);
        for (const s of defs){
            assert.ok(s.name && s.name.length <= 250, `${s.id}: tên`);
            assert.ok(String(s.description || '').length < 200, `${s.id}: mô tả ${String(s.description).length} ký tự (phải dưới 200)`);
            assert.ok(s.id.length <= 50, `${s.id}: mã quá 50 ký tự`);
        }
    });

    it('một thiết lập lỗi: các thiết lập khác và bước kiểm cột vẫn chạy; trạng thái nêu đúng bước', {skip}, async () => {
        const f = fakeDb({failSetting: 'integ.xeca.pickup_shortage_mode'});
        const s = await root.install(f.db);
        assert.deepEqual(s.failed.map(x => x.step), ['thiết lập integ.xeca.pickup_shortage_mode']);
        assert.ok(f.settings.has('integ.xeca.handover_packs_input'), 'thiết lập sau bước lỗi vẫn ghi');
        assert.ok(f.sql.some(q => /information_schema.columns/.test(q)), 'bước kiểm cột vẫn chạy');
        assert.equal(f.status().failed[0].code, '22001');
    });

    it('thiếu module transport (menu lỗi): init() không ném — Lilog vẫn khởi động; hàng đợi vẫn chạy; trạng thái nêu bước menu', {skip}, async () => {
        const worker = require('../worker');
        const orig = worker.listen;
        let listened = 0;
        worker.listen = () => { listened++; };
        try {
            const f = fakeDb();
            const app = {db: f.db, logger: f.log};
            assert.doesNotThrow(() => root.init(app));
            for (let i = 0; i < 20 && !f.settings.has(installer.STATUS_KEY); i++) await new Promise(r => setImmediate(r));
            assert.equal(listened, 1);
            const st = f.status();
            assert.deepEqual(st.failed.map(x => x.step), ['menu Vận chuyển → XECA']);
            assert.match(st.failed[0].error, /cần module "transport"/);
            assert.equal(f.notices.length, 2);
        } finally {
            worker.listen = orig;
        }
    });

    it('middleware khung cảnh báo đặt res.locals.xecaInstall theo trạng thái', {skip}, async () => {
        const f = fakeDb({status: {ok: false, version: '2.1.1', at: 't', failed: [{step: 'a', error: 'x'}]}});
        const res = {locals: {}};
        await new Promise(r => root.installBanner({db: f.db}, res, r));
        assert.match(res.locals.xecaInstall.text, /bước "a" lỗi/);
        const ok = fakeDb({status: {ok: true, failed: []}});
        const res2 = {locals: {}};
        await new Promise(r => root.installBanner({db: ok.db}, res2, r));
        assert.equal(res2.locals.xecaInstall, null);
    });
});
