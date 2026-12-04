/**
 * Lỗi kiểm thử lab 03/12/2026 số 8: các màn của gói dùng prompt() / confirm() của trình duyệt — thay bằng hộp thoại trong trang
 * (views/_dialog.pug, xecaDialog). Kiểm: không trang nào còn prompt / confirm / alert; mọi trang dùng xecaDialog đều nạp _dialog.pug;
 * hộp thoại chạy đúng trên một DOM giả tối giản (bắt buộc nhập, bỏ khoảng trắng, huỷ / Esc / bấm ra ngoài, chữ vào bằng textContent).
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const VIEWS = path.join(__dirname, '..', 'views');
const pugFiles = () => fs.readdirSync(VIEWS).filter(f => f.endsWith('.pug') && f !== '_dialog.pug');
/** Mã chạy (bỏ dòng chú thích //- của Pug). */
const code = f => fs.readFileSync(path.join(VIEWS, f), 'utf8').split('\n').filter(l => !/^\s*\/\/-/.test(l)).join('\n');

/** Mã script của _dialog.pug (khối script. — thụt lề 2). */
function dialogScript(){
    const lines = fs.readFileSync(path.join(VIEWS, '_dialog.pug'), 'utf8').split('\n');
    const i = lines.findIndex(l => l.trim() === 'script.');
    return lines.slice(i + 1).map(l => l.replace(/^ {2}/, '')).join('\n');
}

/** DOM giả: đủ cho xecaDialog. */
function fakeDom(){
    const docListeners = {};
    const make = tag => {
        const e = {tagName: tag.toUpperCase(), children: [], listeners: {}, style: {}, attrs: {}, parentNode: null, hidden: false,
            className: '', value: '', focused: false, _text: '',
            appendChild(c){ c.parentNode = e; e.children.push(c); return c; },
            removeChild(c){ e.children = e.children.filter(x => x !== c); c.parentNode = null; },
            setAttribute(k, v){ e.attrs[k] = v; },
            addEventListener(ev, fn){ (e.listeners[ev] = e.listeners[ev] || []).push(fn); },
            focus(){ dom.focused = e; },
            click(target){ (e.listeners.click || []).forEach(fn => fn({target: target || e})); },
            get textContent(){ return e._text + e.children.map(c => c.textContent).join(''); },
            set textContent(v){ e._text = String(v); e.children = []; },
            set innerHTML(v){ throw new Error('không dùng innerHTML'); },
        };
        return e;
    };
    const body = make('body');
    const dom = {focused: null, body,
        document: {body, createElement: make,
            addEventListener(ev, fn){ (docListeners[ev] = docListeners[ev] || []).push(fn); },
            removeEventListener(ev, fn){ docListeners[ev] = (docListeners[ev] || []).filter(x => x !== fn); }},
        key(key, target){ (docListeners.keydown || []).slice().forEach(fn => fn({key, target, preventDefault(){}})); },
        find(pred, root = body){
            for (const c of root.children){
                if (pred(c)) return c;
                const f = dom.find(pred, c);
                if (f) return f;
            }
            return null;
        },
        listeners: docListeners,
    };
    const window = {};
    vm.runInNewContext(dialogScript(), {window, document: dom.document, Promise, String});
    dom.open = window.xecaDialog;
    dom.button = text => dom.find(e => e.tagName === 'BUTTON' && e.textContent === text);
    dom.input = () => dom.find(e => e.tagName === 'TEXTAREA');
    return dom;
}
const tick = () => new Promise(r => setImmediate(r));

describe('Lỗi lab 03/12 số 8 — hộp thoại trong trang thay prompt / confirm', () => {
    it('should leave no prompt / confirm / alert of the browser in any page of the package', () => {
        for (const f of pugFiles()) assert.doesNotMatch(code(f), /(^|[^.\w-])(window\.)?(prompt|confirm|alert)\s*\(/m, f); // .alert( là lớp CSS của Pug
    });

    it('should include _dialog.pug in every page that uses xecaDialog, before the page script', () => {
        const users = pugFiles().filter(f => /xecaDialog\(/.test(code(f)));
        assert.deepEqual(users.sort(), ['links.pug', 'lot-proposals.pug']);
        for (const f of users) assert.match(code(f), /block script\n {2}include _dialog\.pug\n {2}script\./, f);
    });

    it('should compile the pages with the dialog (Pug)', () => {
        const pug = require('pug');
        for (const f of ['links.pug', 'lot-proposals.pug']){
            const src = fs.readFileSync(path.join(VIEWS, f), 'utf8').replace(/^extends \/layout\n/, '');
            const html = pug.render(src, {filename: path.join(VIEWS, f), url: () => '/x', canShip: true, canCreate: true, canManage: true});
            assert.match(html, /window\.xecaDialog = function/, f);
        }
    });

    it('confirm: OK -> true, Không -> null, Esc -> null, bấm ra ngoài -> null; hộp được gỡ khỏi trang', async () => {
        const d = fakeDom();
        let p = d.open({title: 'Xuất kho XECA', message: 'Xuất phiếu <b>TRF</b>?', okText: 'Xuất kho'});
        assert.equal(d.body.children.length, 1);
        assert.ok(d.find(e => e.textContent === 'Xuất phiếu <b>TRF</b>?'), 'chữ vào bằng textContent, giữ nguyên ký tự');
        assert.equal(d.focused, d.button('Xuất kho'));
        d.button('Xuất kho').click();
        assert.equal(await p, true);
        assert.equal(d.body.children.length, 0);
        assert.equal((d.listeners.keydown || []).length, 0, 'gỡ nghe phím');

        p = d.open({message: 'x'});
        d.button('Không').click();
        assert.equal(await p, null);
        p = d.open({message: 'x'});
        d.key('Escape');
        assert.equal(await p, null);
        p = d.open({message: 'x'});
        const wrap = d.body.children[0];
        wrap.click(d.find(e => e.className === 'modal-content'));
        await tick();
        assert.equal(d.body.children.length, 1, 'bấm trong hộp không đóng');
        wrap.click(wrap);
        assert.equal(await p, null);
    });

    it('input bắt buộc: chưa nhập thì không đóng và báo; nhập thì trả chữ đã bỏ khoảng trắng; Enter = đồng ý', async () => {
        const d = fakeDom();
        const p = d.open({title: 'Chốt chênh lệch', message: 'Lý do:', input: true, required: true, okText: 'Chốt hao hụt', maxLength: 250});
        const input = d.input();
        assert.equal(d.focused, input);
        assert.equal(input.maxLength, 250);
        input.value = '   ';
        d.button('Chốt hao hụt').click();
        await tick();
        const err = d.find(e => /kt-font-danger/.test(e.className));
        assert.deepEqual([err.hidden, err.textContent, d.body.children.length], [false, 'Phải nhập lý do', 1]);
        input.value = '  hao hụt khi vận chuyển  ';
        d.key('Enter', input);
        assert.equal(await p, 'hao hụt khi vận chuyển');
    });

    it('input không bắt buộc: để trống -> chuỗi rỗng (khác huỷ = null)', async () => {
        const d = fakeDom();
        const p = d.open({message: 'Lý do huỷ:', input: true, required: false, okText: 'Huỷ vận đơn', cancelText: 'Không huỷ'});
        d.button('Huỷ vận đơn').click();
        assert.equal(await p, '');
        const q = d.open({message: 'Lý do huỷ:', input: true, okText: 'Huỷ vận đơn', cancelText: 'Không huỷ'});
        d.button('Không huỷ').click();
        assert.equal(await q, null);
    });
});
