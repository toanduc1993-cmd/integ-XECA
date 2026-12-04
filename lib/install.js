/**
 * Cài đặt gói theo bước có tên (YCBS-03 đợt 2 — bảo vệ bước cài đặt; xecakhovan/docs/xeca/spec/GHI-CHU-PHAT-HANH-ycbs03-dot-2.md
 * mục "Bản mới không khởi động được" và "Gói integ-XECA cài đặt chưa hoàn tất").
 *
 * Khác XECA Kho vận (dừng khởi động): gói chạy BÊN TRONG Lilog nên KHÔNG BAO GIỜ làm Lilog ngừng khởi động.
 *  - Mỗi bước tự bắt lỗi, ghi nhật ký tên bước + lỗi gốc, làm tiếp các bước sau.
 *  - Ghi trạng thái cài đặt vào thiết lập integ.xeca.install_status (JSON: phiên bản gói, thời điểm, bước lỗi, lỗi gốc). Lần cài đặt sau
 *    thành công thì ghi {ok: true} — khung cảnh báo trên các màn Vận chuyển → XECA tự mất.
 *  - Có bước lỗi: báo chuông cho người có quyền integ_xeca_manage, kể cả tài khoản quản trị (một lần cho mỗi lỗi mới; khởi động lại vẫn lỗi y hệt thì không báo lặp).
 */
const VERSION = require('../package.json').version;
const p = require('../auth');

const STATUS_KEY = 'integ.xeca.install_status';
const STATUS_SETTING = {id: STATUS_KEY, category: 'integ.xeca', module: 'integ-xeca', datatype: 'string', _value: '-',
    name: 'XECA - Trạng thái cài đặt gói (máy tự ghi)',
    description: 'Gói tự ghi mỗi lần Lilog khởi động: phiên bản, thời điểm, bước lỗi. Không sửa tay. Hướng dẫn Lilog, mục 11'};

// Cột do migration của gói thêm (migrations/*.js). Thiếu cột = chưa chạy migration khi lên bản -> chức năng mới lỗi lúc dùng.
// Kiểm thử test_install.js đối chiếu danh sách này với các tệp migration.
const MIGRATION_COLUMNS = {
    xeca_link: ['accepted_at', 'rejected_at', 'reject_reason', 'driver_accepted_at', 'ship_report_error', 'shortage', 'handover_packs', 'ship_origins', 'receiver_override'],
};

const BANNER = steps => `Gói tích hợp XECA cài đặt chưa hoàn tất: bước ${steps.map(s => `"${s}"`).join(', ')} lỗi. Báo quản trị Lilog.`;

/**
 * Chạy lần lượt [[tên, hàm], ...]; bước lỗi được ghi lại và bỏ qua, các bước sau vẫn chạy. Không bao giờ ném lỗi.
 * @returns {{ok: boolean, version: string, at: string, done: string[], failed: {step: string, error: string, code?: string}[]}}
 */
async function runSteps(steps, logger){
    const done = [];
    const failed = [];
    for (const [name, fn] of steps){
        try {
            await fn();
            done.push(name);
            if (logger) logger.info({step: name}, 'integ-xeca cài đặt: xong bước');
        } catch (e){
            const f = {step: name, error: String((e && e.message) || e)};
            if (e && e.code) f.code = String(e.code);
            failed.push(f);
            if (logger) logger.error(Object.assign({}, f), `integ-xeca install failed ở bước "${name}" — làm tiếp các bước sau, Lilog vẫn chạy`);
        }
    }
    const status = {ok: failed.length === 0, version: VERSION, at: new Date().toISOString(), done: done.length, failed};
    if (logger) logger.info({steps: done.length, failed: failed.map(f => f.step)}, 'integ-xeca cài đặt: kết thúc');
    return status;
}

/** Bước kiểm cột do migration của gói thêm (chỉ đọc). */
async function checkMigrationColumns(pool){
    const missing = [];
    for (const [table, cols] of Object.entries(MIGRATION_COLUMNS)){
        const rs = await pool.query('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
            [table]);
        const have = new Set(rs.rows.map(r => r.column_name));
        for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
    }
    if (missing.length){
        throw Object.assign(new Error(`thiếu cột ${missing.join(', ')} — chưa chạy migration của gói (npm run migrate up)`), {code: 'MIGRATION_MISSING'});
    }
}

/** Trạng thái đã lưu; null nếu chưa có hoặc không đọc được. */
async function readStatus(db){
    try {
        const rs = await db.pool.query('SELECT _value FROM res_setting WHERE id = $1', [STATUS_KEY]);
        const v = rs.rowCount ? rs.rows[0]._value : null;
        if (!v || v === '-') return null;
        const s = JSON.parse(v);
        return s && typeof s === 'object' ? s : null;
    } catch (e){
        return null;
    }
}

/**
 * Lưu trạng thái (tạo thiết lập nếu chưa có, rồi ghi đè giá trị).
 * Chỉ qua model res.setting của lõi — gói không ghi thẳng bảng của module khác (CLAUDE.md, "Ranh giới module").
 * write_only: chỉ tạo khi chưa có (có rồi thì bỏ qua); write thường: id đã có thì cập nhật _value.
 */
async function saveStatus(db, status){
    const value = JSON.stringify(status);
    const Setting = db.getModel('res.setting');
    await Setting.write(Object.assign({}, STATUS_SETTING, {_value: value}), {write_only: true});
    await Setting.write({id: STATUS_KEY, _value: value});
}

/** Câu cảnh báo cho màn Vận chuyển → XECA; null khi cài đặt xong hoặc chưa có trạng thái. */
function bannerOf(status){
    if (!status || status.ok || !Array.isArray(status.failed) || !status.failed.length) return null;
    return {text: BANNER(status.failed.map(f => f.step)), version: status.version, at: status.at, failed: status.failed};
}

const failKey = s => `${s.version}|${s.failed.map(f => `${f.step}:${f.error}`).join('|')}`;

/** Người dùng đang hoạt động có quyền integ_xeca_manage: qua vai trò, hoặc tài khoản quản trị (lõi cho admin mọi quyền — core/auth.js). */
async function managers(db){
    const rs = await db.pool.query(
        `SELECT DISTINCT a.id FROM account a LEFT JOIN account_role ar ON ar.user_id = a.id LEFT JOIN role r ON r.id = ar.role_id
         WHERE a.active AND (a.admin IS TRUE OR (',' || replace(COALESCE(r.granted, ''), ' ', '') || ',') LIKE $1) ORDER BY a.id`,
        [`%,${p.MANAGE.id},%`]);
    return rs.rows.map(r => r.id);
}

/** Báo chuông người có quyền integ_xeca_manage; bỏ qua nếu lần trước đã lỗi y hệt (đã báo). @returns số người được báo */
async function notifyManagers(db, status, previous){
    const b = bannerOf(status);
    if (!b) return 0;
    if (previous && !previous.ok && Array.isArray(previous.failed) && failKey(previous) === failKey(status)) return 0;
    const Noti = db.getModel('sys.notification');
    let n = 0;
    for (const id of await managers(db)){
        await Noti.write({message: b.text, receiver: id, is_read: false, target_url: '#',
            meta: {integ_xeca_install: failKey(status), url: {name: 'integ-xeca-links'}}});
        n++;
    }
    return n;
}

/**
 * Chạy các bước, lưu trạng thái, báo người quản lý khi lỗi. Không bao giờ ném lỗi (lỗi khi lưu / báo chỉ ghi nhật ký).
 * @returns trạng thái
 */
async function install(db, steps, logger){
    const status = await runSteps(steps, logger);
    const previous = await readStatus(db);
    try {
        await saveStatus(db, status);
    } catch (e){
        if (logger) logger.error({err: e.message}, 'integ-xeca: không lưu được trạng thái cài đặt');
    }
    try {
        const n = await notifyManagers(db, status, previous);
        if (n && logger) logger.warn({users: n}, 'integ-xeca: đã báo người quản lý tích hợp XECA — cài đặt chưa hoàn tất');
    } catch (e){
        if (logger) logger.error({err: e.message}, 'integ-xeca: không báo được người quản lý tích hợp XECA');
    }
    return status;
}

module.exports = {STATUS_KEY, STATUS_SETTING, MIGRATION_COLUMNS, VERSION, runSteps, checkMigrationColumns, readStatus, saveStatus,
    bannerOf, notifyManagers, managers, install};
