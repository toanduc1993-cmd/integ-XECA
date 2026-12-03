/**
 * Ranh giới module (CLAUDE.md): gói chỉ ghi SQL thẳng vào bảng của chính nó (xeca_*); migration chỉ chứa DDL, không vá dữ liệu.
 * Quét mã nguồn của gói (index, worker, lib, models, providers, scripts) và migrations.
 * Ngoại lệ duy nhất: scripts/setup-xeca.js — đóng băng bằng SHA-256 và danh sách bảng.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = ['index.js', 'worker.js', 'auth.js', 'lib', 'models', 'providers', 'scripts'];
// Ngoại lệ DUY NHẤT, đóng băng (CLAUDE.md "Ngoại lệ đóng băng"): không thêm bảng, không sửa file.
const FROZEN = {
    'scripts/setup-xeca.js': {
        sha256: 'cbf9180d0964d7a2df698ab19cdaf9387f193943e400501c53ef8f2b30d3ae8f',
        tables: ['account', 'account_role', 'res_party', 'res_setting', 'role', 'tp_carrier', 'wh_location', 'wh_storer_user',
            'wh_warehouse', 'wh_warehouse_user'],
    },
};
// Câu ghi SQL và bảng đích: INSERT INTO t / UPDATE t SET / DELETE FROM t / ALTER TABLE t / TRUNCATE t
const WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|ALTER\s+TABLE|TRUNCATE(?:\s+TABLE)?)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?(?=\s)/gi;

function files(rel){
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) return [];
    if (fs.statSync(p).isFile()) return p.endsWith('.js') ? [p] : [];
    return fs.readdirSync(p).flatMap(f => files(path.join(rel, f)));
}

function writes(file){
    const src = fs.readFileSync(file, 'utf8');
    const out = [];
    for (const m of src.matchAll(WRITE)){
        // "UPDATE" trong câu chữ (vd 'tp.order:update', comment) không có SET phía sau → bỏ qua
        if (/^UPDATE/i.test(m[0]) && !/^\s*SET\b/i.test(src.slice(m.index + m[0].length))) continue;
        out.push({table: m[1].toLowerCase(), sql: m[0]});
    }
    return out;
}

describe('Ranh giới module — gói chỉ ghi bảng xeca_*', () => {
    it('mã của gói (kể cả scripts/) không ghi SQL thẳng vào bảng của module khác hay lõi', () => {
        const bad = RUNTIME.flatMap(files).flatMap(f => {
            const rel = path.relative(ROOT, f).split(path.sep).join('/');
            const allowed = (FROZEN[rel] && FROZEN[rel].tables) || [];
            return writes(f).filter(w => !w.table.startsWith('xeca_') && !allowed.includes(w.table)).map(w => `${rel}: ${w.sql}`);
        });
        assert.deepEqual(bad, [], 'ghi bảng module khác phải qua model / hàm của module đó');
    });

    for (const [rel, frozen] of Object.entries(FROZEN)){
        it(`${rel} đóng băng: nội dung không đổi (ngoại lệ ranh giới module — đổi phải được Arch Lead duyệt)`, () => {
            const src = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
            const hash = crypto.createHash('sha256').update(src).digest('hex');
            assert.equal(hash, frozen.sha256, `${rel} đã bị sửa. File đóng băng (CLAUDE.md) — hoàn lại, hoặc viết script mới qua model`);
        });
        it(`${rel} đóng băng: chỉ ghi đúng các bảng đã ghi nhận`, () => {
            const tables = [...new Set(writes(path.join(ROOT, rel)).map(w => w.table).filter(t => !t.startsWith('xeca_')))].sort();
            assert.deepEqual(tables, frozen.tables);
        });
    }

    it('migration chỉ có DDL trên bảng xeca_*, không vá dữ liệu (INSERT / UPDATE / DELETE)', () => {
        const bad = [];
        for (const f of files('migrations')){
            for (const w of writes(f)){
                if (!/^ALTER\s+TABLE/i.test(w.sql)) bad.push(`${path.relative(ROOT, f)}: ${w.sql} (vá dữ liệu — chuyển sang scripts/)`);
                else if (!w.table.startsWith('xeca_')) bad.push(`${path.relative(ROOT, f)}: ${w.sql} (bảng module khác)`);
            }
        }
        assert.deepEqual(bad, []);
    });
});
