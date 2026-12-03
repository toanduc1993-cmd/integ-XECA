/**
 * ĐÓNG BĂNG — NGOẠI LỆ RANH GIỚI MODULE (CLAUDE.md, quyết định 03/12/2026)
 * Script này ghi SQL thẳng vào bảng của module khác (wh_warehouse, wh_location, tp_carrier, role, account, account_role, res_party,
 * wh_warehouse_user, wh_storer_user, res_setting). Không chuyển sang model được vì:
 *  - model `user` (system) tự mở kết nối + transaction riêng trong write(), không nhận _client → mất "một transaction, lỗi thì rollback";
 *  - model `user` bỏ trường `admin` khi cập nhật → không bỏ được quyền admin của tài khoản dịch vụ qua model.
 * Quy định: KHÔNG sửa file này (kể cả thêm câu ghi mới). test/test_module_boundary.js khoá nội dung bằng SHA-256.
 * Cần đổi → Arch Lead duyệt, viết script mới đúng ranh giới (qua model), rồi bỏ script này.
 *
 * Cấu hình phía Lilog BTCOM cho tích hợp XECA Kho vận (bước B trong README module integ-xeca).
 *
 * Việc làm (idempotent — chạy lại không tạo trùng):
 *   1. Kiểm tra: '@liberico-ai/integ-xeca' (hoặc 'integ-xeca' khi còn ở modules/) có trong config.modules;
 *      migration 1793100000001_integ-xeca đã chạy.
 *   2. Kho trung chuyển + 1 vị trí nhận.
 *   3. Đơn vị vận chuyển provider 'xeca'.
 *   4. Tài khoản dịch vụ svc-xeca (KHÔNG admin) + role + chủ hàng; gán role tại mọi kho nguồn (--hn), kho trung chuyển
 *      và mọi kho đang có trong xeca_hub — ship/receive kiểm quyền theo từng kho (SPEC-lilog-btcom-tich-hop §8.1).
 *      Thêm hub trên màn Kho trung chuyển xong thì chạy lại script để gán kho mới.
 *   5. Bổ sung quyền XECA cho role vận hành BTCOM (tuỳ chọn --ops-role).
 *   6. Setting integ.xeca.* (tài khoản dịch vụ, id provider) + Hub XECA (xeca_hub) của kho trung chuyển.
 * KHÔNG tạo Service Provider 'xeca-khovan' (cần baseUrl/tài khoản/token XECA, lưu mã hoá) — làm trên UI
 * System → Settings → Service Providers, script chỉ kiểm tra và nhắc.
 *
 * AN TOÀN:
 *  - Mặc định DRY-RUN: chỉ in kế hoạch, KHÔNG ghi. Ghi thật cần --apply (1 transaction, lỗi -> rollback).
 *  - Tài khoản dịch vụ KHÔNG dùng để đăng nhập (handler nạp theo username): mật khẩu sinh NGẪU NHIÊN
 *    (32 byte), chỉ lưu bản băm, KHÔNG in ra — không ai biết nên không đăng nhập được bằng tài khoản này.
 *    Sinh khi TẠO MỚI, hoặc khi có --reset-password (xoay mật khẩu).
 *  - Không đụng dữ liệu nghiệp vụ (phiếu kho, vận đơn, tồn).
 *  - Mọi INSERT tự điền created_at/updated_at: DB cũ có cột NOT NULL mà không có DEFAULT now().
 *
 * CHẠY (từ thư mục gốc Lilog — config đọc từ ./config, chọn file bằng $SA_CONFIG như app):
 *   node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn HN                         # xem trước
 *   node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn HN --ops-role "Vận hành BTCOM" --apply
 *   node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn HN --sn-code XECA_VM --sn-location XECA_VM-01 --partner "Văn Minh" --apply
 *
 * THAM SỐ:
 *   --hn <mã kho>            Mã kho nguồn, vd kho tổng Hà Nội (bắt buộc, lặp lại được)
 *   --sn-code <mã>           Mã Kho trung chuyển (mặc định XECA_SN)
 *   --sn-name <tên>          Tên Kho trung chuyển (mặc định "Xeca - Kho trung chuyển")
 *   --sn-location <mã>       Mã vị trí nhận tại Kho trung chuyển (mặc định XECA_SN-01)
 *   --partner <tên>          Đối tác của hub tạo mới (mặc định "Sao Nghệ"); hub đã có thì sửa trên màn Kho trung chuyển
 *   --storer <mã>            Mã chủ hàng (mặc định BTCOM)
 *   --carrier-name <tên>     Tên đơn vị vận chuyển (mặc định "XECA Kho vận")
 *   --svc-user <username>    Tài khoản dịch vụ (mặc định svc-xeca)
 *   --svc-role <tên>         Tên role của tài khoản dịch vụ (mặc định "XECA - tài khoản dịch vụ")
 *   --ops-role <tên>         Role vận hành BTCOM được thêm quyền XECA (lặp lại được)
 *   --provider-id <id>       Id bản ghi Service Provider. Bỏ trống: giữ setting integ.xeca.provider nếu provider đó có thật
 *                            (vd lab dùng 'xecakv'), không thì 'xeca-khovan'
 *   --reset-password         Xoay mật khẩu ngẫu nhiên mới cho tài khoản dịch vụ
 *   --apply                  Ghi thật
 *   --config <thư mục|file>  Config của Lilog (mặc định ./config — chạy từ thư mục gốc Lilog)
 */
const path = require('path');
const yargs = require('yargs');
const {matches} = require('template-core/lib/module-path');

const SVC_GRANTS = ['wh_inv_ship', 'wh_inv_receive', 'wh_inv_create', 'wh_view', 'tp_view'];
const OPS_GRANTS = ['integ_xeca_view', 'integ_xeca_create', 'integ_xeca_manage', 'integ_xeca_lot_approve', 'integ_xeca_ship', 'wh_inv_close_shortage'];
const MIGRATION = '1793100000001_integ-xeca';
const MODULE = 'integ-xeca';
const PACKAGE = '@liberico-ai/integ-xeca';
const DEFAULT_PROVIDER = 'xeca-khovan';
// Role trên XECA cho tài khoản Lilog gọi ingest (ADR XK-0009) — chỉ để nhắc trong việc tiếp theo.
const XECA_INGEST_ROLE = 'XECA - Lilog BTCOM';

/** Gộp danh sách quyền CSV, giữ thứ tự cũ, không trùng. */
function mergeGrants(current, add){
    const list = String(current || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const g of add){
        if (!list.includes(g)) list.push(g);
    }
    return list.join(',');
}

function parseArgs(argv){
    const a = yargs(argv)
        .option('hn', {type: 'array', default: []})
        .option('sn-code', {type: 'string', default: 'XECA_SN'})
        .option('sn-name', {type: 'string', default: 'Xeca - Kho trung chuyển'})
        .option('sn-location', {type: 'string', default: 'XECA_SN-01'})
        .option('partner', {type: 'string', default: 'Sao Nghệ'})
        .option('storer', {type: 'string', default: 'BTCOM'})
        .option('carrier-name', {type: 'string', default: 'XECA Kho vận'})
        .option('svc-user', {type: 'string', default: 'svc-xeca'})
        .option('svc-role', {type: 'string', default: 'XECA - tài khoản dịch vụ'})
        .option('ops-role', {type: 'array', default: []})
        .option('provider-id', {type: 'string'})
        .option('reset-password', {type: 'boolean', default: false})
        .option('apply', {type: 'boolean', default: false})
        .option('config', {type: 'string', default: 'config'})
        .argv;
    return {
        hn: [...new Set((a.hn || []).map(String).map(s => s.trim()).filter(Boolean))],
        snCode: a['sn-code'], snName: a['sn-name'], snLocation: a['sn-location'],
        partner: String(a.partner || '').trim() || 'Sao Nghệ', storer: a.storer,
        carrierName: a['carrier-name'], svcUser: a['svc-user'], svcRole: a['svc-role'],
        opsRoles: (a['ops-role'] || []).map(String), providerId: a['provider-id'],
        resetPassword: a['reset-password'], apply: a.apply,
        config: a.config,
    };
}

/**
 * @param {object} client pg client (đã BEGIN nếu apply)
 * @param {object} opts   kết quả parseArgs
 * @param {object} env    {newPassword: () => string, hash: async fn, modules: string[]}
 * @returns {{plan: Array, errors: Array, warnings: Array, next: Array}}
 */
async function run(client, opts, env){
    const plan = [];
    const errors = [];
    const warnings = [];
    const next = [];
    const q = (sql, p) => client.query(sql, p).then(r => r.rows);
    const step = (name, status, detail) => plan.push({step: name, status, detail});
    const write = async (sql, p) => (opts.apply ? q(sql, p) : []);

    // 1. Kiểm tra môi trường
    if (!opts.hn.length) errors.push('Thiếu --hn <mã kho nguồn> (vd kho tổng Hà Nội)');
    // Mục trong config.modules là '@liberico-ai/integ-xeca' (gói) hoặc 'integ-xeca' (còn ở modules/): so theo tên ngắn.
    if (!(env.modules || []).some(m => matches(m, MODULE))){
        warnings.push(`config.modules chưa có '${PACKAGE}' — thêm sau 'transport', trước 'nofrontend', rồi restart app`);
    }
    // Bảng xeca_* có thể tạo bằng migration HOẶC `setup.js db --sync` (model tự tạo đủ index trong
    // sync()/init()). Điều kiện cần: có bảng + có index UNIQUE mà handler đề xuất đổi lô dùng.
    const mig = await q("SELECT to_regclass('pgmigrations') AS t");
    const migDone = mig[0].t ? (await q('SELECT 1 FROM pgmigrations WHERE name = $1', [MIGRATION])).length > 0 : false;
    const tablesOk = (await q("SELECT to_regclass('xeca_link') AS t"))[0].t !== null;
    const uniqOk = (await q("SELECT to_regclass('xeca_lot_proposal_event_line_uniq') AS t"))[0].t !== null;
    const hubTable = (await q("SELECT to_regclass('xeca_hub') IS NOT NULL AS ok"))[0].ok;
    if (!tablesOk || (!migDone && !uniqOk)){
        errors.push(`Chưa có bảng/index xeca_* — chạy 'npm run migrate' (migration ${MIGRATION}) ` +
            `hoặc 'node scripts/setup.js db --sync --module integ-xeca'`);
    }

    const storer = (await q('SELECT id, name FROM wh_storer WHERE code = $1', [opts.storer]))[0];
    if (!storer) errors.push(`Không có chủ hàng mã ${opts.storer}`);
    const sources = [];
    for (const code of opts.hn){
        const w = (await q('SELECT id, code, name, type FROM wh_warehouse WHERE code = $1', [code]))[0];
        if (w) sources.push(w);
        else errors.push(`Không có kho mã ${code}`);
    }
    if (errors.length) return {plan, errors, warnings, next};
    for (const w of sources) step('Kho nguồn', 'exists', `${w.code} — #${w.id} ${w.name}`);
    step('Chủ hàng', 'exists', `#${storer.id} ${storer.name}`);

    // 2. Kho trung chuyển + vị trí nhận
    let sn = (await q('SELECT id, name, type, active FROM wh_warehouse WHERE code = $1', [opts.snCode]))[0];
    if (sn){
        if (sn.type !== 'warehouse') errors.push(`Kho ${opts.snCode} có type '${sn.type}', cần 'warehouse'`);
        step('Kho trung chuyển', 'exists', `#${sn.id} ${sn.name}`);
    } else {
        const r = await write(`INSERT INTO wh_warehouse (name, code, type, active, created_at, updated_at) VALUES ($1, $2, 'warehouse', true, NOW(), NOW()) RETURNING id, name`,
            [opts.snName, opts.snCode]);
        sn = r[0] || {id: '(mới)', name: opts.snName};
        step('Kho trung chuyển', 'create', `${opts.snCode} — ${opts.snName}`);
    }
    // wh_location.code là UNIQUE toàn hệ thống (không riêng từng kho).
    let loc = (await q('SELECT id, name, warehouse FROM wh_location WHERE code = $1', [opts.snLocation]))[0];
    if (loc && loc.warehouse !== sn.id){
        errors.push(`Mã vị trí ${opts.snLocation} đã dùng ở kho #${loc.warehouse} — chọn --sn-location khác`);
        return {plan, errors, warnings, next};
    }
    if (loc){
        step('Vị trí nhận Kho trung chuyển', 'exists', `#${loc.id} ${loc.name}`);
    } else {
        const r = await write('INSERT INTO wh_location (name, code, warehouse, created_at, updated_at) VALUES ($1, $1, $2, NOW(), NOW()) RETURNING id, name', [opts.snLocation, sn.id]);
        loc = r[0] || {id: '(mới)'};
        step('Vị trí nhận Kho trung chuyển', 'create', opts.snLocation);
    }

    // 3. Đơn vị vận chuyển XECA
    const carrier = (await q("SELECT id, name, status FROM tp_carrier WHERE provider = 'xeca' ORDER BY id LIMIT 1"))[0];
    if (carrier){
        step('Đơn vị vận chuyển XECA', 'exists', `#${carrier.id} ${carrier.name}`);
    } else {
        await write("INSERT INTO tp_carrier (name, provider, config, status, created_at, updated_at) VALUES ($1, 'xeca', '{}', 1, NOW(), NOW())", [opts.carrierName]);
        step('Đơn vị vận chuyển XECA', 'create', opts.carrierName);
    }

    // 4. Tài khoản dịch vụ + role + gán kho/chủ hàng
    let role = (await q('SELECT id, granted FROM role WHERE name = $1', [opts.svcRole]))[0];
    if (role){
        const merged = mergeGrants(role.granted, SVC_GRANTS);
        if (merged !== (role.granted || '')){
            await write('UPDATE role SET granted = $2, updated_at = NOW() WHERE id = $1', [role.id, merged]);
            step('Role tài khoản dịch vụ', 'update', `#${role.id} thêm quyền: ${merged}`);
        } else {
            step('Role tài khoản dịch vụ', 'exists', `#${role.id}`);
        }
    } else {
        const r = await write('INSERT INTO role (name, granted, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id', [opts.svcRole, SVC_GRANTS.join(',')]);
        role = r[0] || {id: null};
        step('Role tài khoản dịch vụ', 'create', `${opts.svcRole}: ${SVC_GRANTS.join(',')}`);
    }

    let user = (await q('SELECT id, party_id, admin, active FROM account WHERE username = $1', [opts.svcUser]))[0];
    if (user){
        if (user.admin || !user.active){
            await write('UPDATE account SET admin = false, active = true, updated_at = NOW() WHERE id = $1', [user.id]);
            step('Tài khoản dịch vụ', 'update', `${opts.svcUser}: bỏ quyền admin / kích hoạt`);
        } else {
            step('Tài khoản dịch vụ', 'exists', `#${user.id} ${opts.svcUser}`);
        }
        if (opts.resetPassword){
            if (opts.apply) await q('UPDATE account SET password = $2, updated_at = NOW() WHERE id = $1', [user.id, await env.hash(env.newPassword())]);
            step('Mật khẩu tài khoản dịch vụ', 'update', 'xoay mật khẩu ngẫu nhiên (không hiển thị)');
        }
    } else {
        if (opts.apply){
            const party = (await q('INSERT INTO res_party (name, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id', [`XECA service (${opts.svcUser})`]))[0];
            user = (await q(`INSERT INTO account (name, username, password, active, admin, is_external, party_id, created_at, updated_at)
                VALUES ($1, $2, $3, true, false, false, $4, NOW(), NOW()) RETURNING id, party_id`,
            ['XECA service', opts.svcUser, await env.hash(env.newPassword()), party.id]))[0];
        }
        step('Tài khoản dịch vụ', 'create', `${opts.svcUser} (không admin, mật khẩu ngẫu nhiên — không dùng để đăng nhập)`);
    }

    if (user && role && role.id){
        const has = (await q('SELECT 1 FROM account_role WHERE user_id = $1 AND role_id = $2', [user.id, role.id])).length;
        if (!has) await write('INSERT INTO account_role (user_id, role_id, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())', [user.id, role.id]);
        step('Gán role cho tài khoản dịch vụ', has ? 'exists' : 'create', '');
        // ship/receive kiểm quyền theo từng kho: gán cả kho của các hub đã có (hub thêm trên màn Kho trung chuyển).
        const hubWarehouses = hubTable
            ? await q('SELECT w.id, w.code, w.name FROM xeca_hub h JOIN wh_warehouse w ON w.id = h.warehouse ORDER BY w.code')
            : [];
        const targets = [];
        for (const wh of [...sources, sn, ...hubWarehouses]){
            if (!targets.some(t => t.id === wh.id)) targets.push(wh);
        }
        for (const wh of targets){
            if (typeof wh.id !== 'number') { step(`Gán kho ${wh.name}`, 'create', 'sau khi tạo kho'); continue; }
            const m = (await q('SELECT 1 FROM wh_warehouse_user WHERE warehouse = $1 AND party = $2 AND role = $3',
                [wh.id, user.party_id, role.id])).length;
            if (!m) await write('INSERT INTO wh_warehouse_user (warehouse, party, role, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())', [wh.id, user.party_id, role.id]);
            step(`Gán kho ${wh.name}`, m ? 'exists' : 'create', '');
        }
        const s = (await q('SELECT 1 FROM wh_storer_user WHERE storer = $1 AND party = $2', [storer.id, user.party_id])).length;
        if (!s) await write('INSERT INTO wh_storer_user (storer, party, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())', [storer.id, user.party_id]);
        step(`Gán chủ hàng ${opts.storer}`, s ? 'exists' : 'create', '');
    } else {
        step('Gán role / kho / chủ hàng', 'create', 'sau khi tạo tài khoản và role');
    }

    // 5. Quyền XECA cho role vận hành BTCOM
    for (const name of opts.opsRoles){
        const r = (await q('SELECT id, granted FROM role WHERE name = $1', [name]))[0];
        if (!r){ warnings.push(`Không có role "${name}" — bỏ qua`); continue; }
        const merged = mergeGrants(r.granted, OPS_GRANTS);
        if (merged !== (r.granted || '')){
            await write('UPDATE role SET granted = $2, updated_at = NOW() WHERE id = $1', [r.id, merged]);
            step(`Quyền XECA cho role "${name}"`, 'update', OPS_GRANTS.join(','));
        } else {
            step(`Quyền XECA cho role "${name}"`, 'exists', '');
        }
    }
    if (!opts.opsRoles.length) next.push(`Thêm quyền ${OPS_GRANTS.join(', ')} cho role vận hành BTCOM (hoặc chạy lại với --ops-role "<tên role>")`);

    // 6. Setting. Không truyền --provider-id thì giữ provider đang cấu hình (nếu có thật) — ghi đè bằng mặc định
    // làm hỏng cả đẩy yêu cầu lẫn webhook (lab dùng id 'xecakv').
    let providerId = opts.providerId;
    if (!providerId){
        const cur = (await q("SELECT _value FROM res_setting WHERE id = 'integ.xeca.provider'"))[0];
        const curOk = cur && cur._value && (await q('SELECT 1 FROM sys_service_provider WHERE id = $1', [cur._value])).length > 0;
        providerId = curOk ? cur._value : DEFAULT_PROVIDER;
    }
    const settings = [
        ['integ.xeca.service_user', 'XECA - Tài khoản dịch vụ', 'string', opts.svcUser],
        ['integ.xeca.provider', 'XECA - Service Provider', 'string', providerId],
    ];
    for (const [id, name, datatype, value] of settings){
        const cur = (await q('SELECT _value FROM res_setting WHERE id = $1', [id]))[0];
        if (cur && cur._value === value){ step(`Setting ${id}`, 'exists', value); continue; }
        // Không dùng ON CONFLICT: DB cũ có thể thiếu PRIMARY KEY/UNIQUE trên res_setting.id.
        if (cur){
            await write('UPDATE res_setting SET _value = $2, updated_at = NOW() WHERE id = $1', [id, value]);
        } else {
            await write(`INSERT INTO res_setting (id, name, description, module, category, datatype, _value, created_at, updated_at)
                VALUES ($1, $2, '', $3, 'integ.xeca', $4, $5, NOW(), NOW())`, [id, name, MODULE, datatype, value]);
        }
        step(`Setting ${id}`, cur ? 'update' : 'create', `${cur ? cur._value + ' → ' : ''}${value}`);
    }

    // 6b. Hub XECA (ADR XK-0006) — kho trung chuyển của lần chạy là 1 hub của đối tác --partner.
    if (hubTable && typeof sn.id !== 'number'){
        // Dry-run, kho trung chuyển chưa có: id là chữ '(mới)', không đem đi query cột INTEGER.
        step('Hub XECA', 'create', `${opts.snCode} · vị trí ${opts.snLocation} · ${opts.partner} (sau khi tạo kho)`);
    } else if (hubTable){
        const hub = (await q('SELECT id, receive_location, partner FROM xeca_hub WHERE warehouse = $1', [sn.id]))[0];
        if (!hub){
            await write(`INSERT INTO xeca_hub (id, warehouse, receive_location, partner, active, created_at, updated_at)
                VALUES (gen_random_uuid(), $1, $2, $3, true, NOW(), NOW())`, [sn.id, loc.id, opts.partner]);
            step('Hub XECA', 'create', `${opts.snCode} · vị trí ${loc.id} · ${opts.partner}`);
        } else {
            if (hub.partner !== opts.partner){
                warnings.push(`Hub ${opts.snCode} thuộc đối tác "${hub.partner}", khác --partner "${opts.partner}" — ` +
                    'script không đổi; sửa trên màn Vận chuyển → XECA → Kho trung chuyển nếu cần');
            }
            // Vị trí nhận b12 của hub đã có do màn Kho trung chuyển quản lý — không ghi đè bằng --sn-location.
            if (hub.receive_location !== loc.id){
                warnings.push(`Hub ${opts.snCode} đang nhận hàng (b12) ở vị trí #${hub.receive_location}, khác --sn-location ` +
                    `${opts.snLocation} (#${loc.id}) — script không đổi; sửa trên màn Vận chuyển → XECA → Kho trung chuyển nếu cần`);
            }
            step('Hub XECA', 'exists', `${opts.snCode} · ${hub.partner} · vị trí nhận #${hub.receive_location}`);
        }
    } else {
        next.push('Tạo bảng xeca_hub (setup.js db --sync -m xeca.hub hoặc migration) rồi chạy lại để khai báo kho trung chuyển');
    }

    // 7. Service Provider (chỉ kiểm tra)
    const sp = (await q('SELECT provider_class FROM sys_service_provider WHERE id = $1', [providerId]))[0];
    if (!sp){
        next.push(`Tạo Service Provider id "${providerId}", class "xeca-khovan" (System → Settings → Service Providers): ` +
            'baseUrl, username/password tài khoản svc-lilog-btcom trên XECA, webhookToken, timeoutMs — rồi bấm Test');
    } else if (sp.provider_class !== 'xeca-khovan'){
        errors.push(`Service Provider "${providerId}" có class "${sp.provider_class}", cần "xeca-khovan"`);
    } else {
        step('Service Provider', 'exists', `${providerId} — bấm Test trên UI để kiểm tra kết nối`);
    }
    next.push(`Phía XECA: tài khoản cho Lilog (svc-lilog-btcom) chỉ gán role "${XECA_INGEST_ROLE}" (kv_view, kv_b01_ingest — ADR XK-0009)`);
    next.push('Phía XECA: provider "xeca-lilog-btcom" mode=http, url=<Lilog>/integ/xeca/' + providerId + '/events, token = webhookToken');
    return {plan, errors, warnings, next};
}

function print(report, apply){
    const icon = {exists: '  =', create: '  +', update: '  ~'};
    console.log(`\n[setup-xeca] ${apply ? 'APPLY' : 'DRY-RUN (không ghi gì)'}\n`);
    for (const p of report.plan) console.log(`${icon[p.status] || '  ?'} ${p.step}${p.detail ? ' — ' + p.detail : ''}`);
    if (report.warnings.length){ console.log('\nCẢNH BÁO:'); report.warnings.forEach(w => console.log('  ! ' + w)); }
    if (report.errors.length){ console.log('\nLỖI:'); report.errors.forEach(e => console.log('  x ' + e)); }
    if (report.next.length){ console.log('\nVIỆC TIẾP THEO (làm tay):'); report.next.forEach(n => console.log('  - ' + n)); }
    if (!apply && !report.errors.length) console.log('\nChạy lại với --apply để ghi.');
}

async function main(){
    const opts = parseArgs(process.argv.slice(2));
    // Không require('../../../config'): module là gói, không nằm trong cây thư mục của Lilog.
    const config = require(path.resolve(opts.config));
    const {Pool} = require('pg');
    const argon2 = require('argon2');
    const pool = new Pool(config.database.pg);
    const client = await pool.connect();
    const env = {
        // Mật khẩu ngẫu nhiên 32 byte, không lưu/không in bản rõ ở đâu cả.
        newPassword: () => require('crypto').randomBytes(32).toString('base64url'),
        // Cùng tham số băm với core/auth.js (hashAsync) để đăng nhập/xác thực được.
        hash: text => argon2.hash(text, {type: argon2.argon2id, memoryCost: 65536, timeCost: 3}),
        modules: config.modules || [],
    };
    let report;
    try {
        if (opts.apply) await client.query('BEGIN');
        report = await run(client, opts, env);
        if (opts.apply){
            if (report.errors.length){
                await client.query('ROLLBACK');
            } else {
                await client.query('COMMIT');
            }
        }
    } catch (e){
        if (opts.apply) await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
        await pool.end();
    }
    print(report, opts.apply);
    if (opts.apply && report.errors.length) console.log('\nĐã ROLLBACK — không ghi gì.');
    process.exit(report.errors.length ? 1 : 0);
}

if (require.main === module){
    main().catch(e => { console.error('[setup-xeca] Fatal:', e.message); process.exit(1); });
}

module.exports = {run, mergeGrants, parseArgs, SVC_GRANTS, OPS_GRANTS};
