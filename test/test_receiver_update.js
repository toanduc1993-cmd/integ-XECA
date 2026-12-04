/**
 * YCBS-03 đợt 3, Gói D (mục 6.4) — "Đổi người nhận" vận đơn chặng 2 (lib/receiver-update.js) và sự kiện transport_request.receiver_updated.
 * Đặc tả: xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-D-nguoi-nhan.md mục 3. Tệp mẫu test/fixtures/dot3-goi-d/ dùng chung với XECA
 * (XECA đọc trong modules/xeca-khovan/test/test_receiver.js). XK_WRITE_FIXTURES=1 thì ghi lại tệp mẫu.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const R = require('../lib/receiver-update');
const push = require('../lib/push');
const payload = require('../lib/payload');

const DIR = path.join(__dirname, 'fixtures', 'dot3-goi-d');
const XECA_DIR = path.resolve(__dirname, '../../../modules/xeca-khovan');
const NEXT_TO_XECA = fs.existsSync(path.join(XECA_DIR, 'lib', 'receiver.js'));
function fixture(name, data){
    const text = JSON.stringify(data, null, 2) + '\n';
    if (process.env.XK_WRITE_FIXTURES){
        fs.mkdirSync(DIR, {recursive: true});
        fs.writeFileSync(path.join(DIR, `${name}.json`), text);
        if (NEXT_TO_XECA){
            fs.mkdirSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-d'), {recursive: true});
            fs.writeFileSync(path.join(XECA_DIR, 'test', 'fixtures', 'dot3-goi-d', `${name}.json`), text);
        }
    }
    assert.equal(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'), text, `tệp mẫu ${name}`);
}

/** Lilog giả: vận đơn chặng 2 (Sẵn sàng = đã khoá), xeca_link, thiết lập, hàm ghi vận đơn / lịch sử. */
function lilog({on = true, orderStatus = 20, xecaStatus = 'assigned', leg = 2, block = false} = {}){
    const st = {order: {id: 77, code: 'VD77', status: orderStatus, drop_point: 300, receiver_name: 'Lê Văn Nam', receiver_phone: '0912345678'},
        link: {tp_order: 77, leg, xeca_request_id: 'r77', xeca_status: xecaStatus, receiver_override: null}, writes: [], history: [], jobs: []};
    const settingsV = {'integ.xeca.receiver_update': on, 'integ.xeca.block_invalid_drop': block};
    const db = {pool: {query: async (sql, p) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        const rows = (() => {
            if (s.startsWith('SELECT _value FROM res_setting')) return p[0] in settingsV ? [{_value: String(settingsV[p[0]])}] : [];
            if (s.startsWith('SELECT id, code, status, drop_point')) return [Object.assign({}, st.order)];
            if (s.startsWith('SELECT * FROM xeca_link')) return [JSON.parse(JSON.stringify(st.link))];
            if (s.startsWith('UPDATE xeca_link SET receiver_override')){ st.link.receiver_override = JSON.parse(p[1]); return []; }
            if (s.startsWith('SELECT * FROM res_address')) return [{id: 300, name: 'Bưu điện TP Vinh', line1: '2 Nguyễn Thị Minh Khai', province: 'Nghệ An'}];
            if (s.startsWith('SELECT id, code, receiver_name')) return [Object.assign({}, st.order)];
            return [];
        })();
        return {rowCount: rows.length, rows};
    }}, getModel: name => {
        if (name === 'tp.order') return {write: async d => { st.writes.push(d); Object.assign(st.order, d); }};
        if (name === 'tp.order.history') return {write: async h => { st.history.push(h); }};
        throw new Error('model lạ ' + name);
    }};
    return {db, st};
}
const ctx = {user: {username: 'vanhanh.btcom'}};
const IN = {tp_order: 77, name: 'Trần Thị Hoa', phone: '0987 654 321', note: 'Gọi trước 15 phút'};

describe('Gói D (6.4) — "Đổi người nhận" trong gói', () => {
    it('tắt (mặc định): từ chối, không ghi gì', async () => {
        const w = lilog({on: false});
        await assert.rejects(R.updateReceiver(w.db, ctx, IN, async j => w.st.jobs.push(j)), /Chưa bật "Đổi người nhận"/);
        assert.deepEqual([w.st.writes.length, w.st.history.length, w.st.jobs.length], [0, 0, 0]);
    });

    it('vận đơn đã khoá (Sẵn sàng): lưu ở bảng của gói, lịch sử trước / sau, gửi XECA; không gọi hàm ghi vận đơn', async () => {
        const w = lilog();
        const r = await R.updateReceiver(w.db, ctx, IN, async j => w.st.jobs.push(j));
        assert.equal(r.stored, 'xeca_link');
        assert.equal(w.st.writes.length, 0);
        assert.deepEqual([w.st.link.receiver_override.name, w.st.link.receiver_override.phone, w.st.link.receiver_override.note, w.st.link.receiver_override.by],
            ['Trần Thị Hoa', '0987 654 321', 'Gọi trước 15 phút', 'vanhanh.btcom']);
        assert.deepEqual([w.st.history[0].action, w.st.history[0].info.before.name, w.st.history[0].info.after.name], ['XECA: đổi người nhận', 'Lê Văn Nam', 'Trần Thị Hoa']);
        assert.deepEqual(w.st.jobs, [{kind: 'receiver_updated', tp_order: 77}]);
    });

    it('vận đơn còn Nháp: ghi bằng hàm của Lilog (tp.order.write)', async () => {
        const w = lilog({orderStatus: 1});
        const r = await R.updateReceiver(w.db, ctx, IN, async j => w.st.jobs.push(j));
        assert.equal(r.stored, 'tp_order');
        assert.deepEqual(w.st.writes, [{id: 77, receiver_name: 'Trần Thị Hoa', receiver_phone: '0987 654 321'}]);
        assert.equal(w.st.link.receiver_override, null);
    });

    it('từ chối: chặng 1, đã giao xong, đã huỷ, thiếu họ tên / số điện thoại, số điện thoại sai khi bật chặn', async () => {
        await assert.rejects(R.updateReceiver(lilog({leg: 1}).db, ctx, IN, async () => {}), /chặng 2/);
        await assert.rejects(R.updateReceiver(lilog({xecaStatus: 'delivered'}).db, ctx, IN, async () => {}), /đã giao xong/);
        await assert.rejects(R.updateReceiver(lilog({orderStatus: 99}).db, ctx, IN, async () => {}), /đã huỷ/);
        await assert.rejects(R.updateReceiver(lilog().db, ctx, Object.assign({}, IN, {phone: ''}), async () => {}), /họ tên và số điện thoại/);
        await assert.rejects(R.updateReceiver(lilog({block: true}).db, ctx, Object.assign({}, IN, {phone: '0000000000'}), async () => {}), /điện thoại/i);
    });

    it('gửi XECA (push.run): transport_request.receiver_updated mang người nhận hiện hành', async () => {
        const w = lilog();
        await R.updateReceiver(w.db, ctx, IN, async () => {});
        const sent = [];
        const r = await push.run(w.db, {kind: 'receiver_updated', tp_order: 77}, {provider: {ingest: async e => { sent.push(e); return {ok: true}; }}});
        assert.equal(r.sent, 'transport_request.receiver_updated');
        assert.deepEqual(sent[0].payload, {source_id: '77', receiver: {name: 'Trần Thị Hoa', phone: '0987 654 321', note: 'Gọi trước 15 phút'}, by: 'vanhanh.btcom'});
        fixture('receiver_updated', Object.assign({}, sent[0], {event_id: '00000000-0000-4000-8000-0000000000e1', timestamp: '2026-12-04T04:00:00.000Z'}));
    });

    it('gửi lại vận đơn sau khi đổi (sự kiện updated): điểm giao mang người nhận hiện hành, không trả về người cũ', () => {
        const order = {receiver_name: 'Lê Văn Nam', receiver_phone: '0912345678'};
        const ov = {name: 'Trần Thị Hoa', phone: '0987654321'};
        const who = Object.assign({}, order, {receiver_name: ov.name, receiver_phone: ov.phone});
        assert.deepEqual(payload.dropFields(who), {contact_name: 'Trần Thị Hoa', contact_phone: '0987654321'});
        const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'payload.js'), 'utf8');
        assert.match(src, /const ov = link && link\.receiver_override;/);
    });

    it('màn hình: nút theo can_update_receiver, hộp thoại ba ô, chi tiết hiện người nhận trên vận đơn Lilog khi đã đổi', () => {
        const pug = fs.readFileSync(path.join(__dirname, '..', 'views', 'links.pug'), 'utf8');
        assert.match(pug, /button[^\n]*\(v-if="canManage && r\.can_update_receiver", @click="updateReceiver\(r\)"/);
        assert.match(pug, /fields: \[\{key: 'name', label: 'Họ tên'/);
        assert.match(pug, /Trên vận đơn Lilog: \{\{details\[r\.tp_order\]\.destination\.lilog_receiver_name/);
        assert.deepEqual(R.block({leg: 2, xeca_request_id: 'r', xeca_status: 'shipped'}, 20), null);
    });
});
