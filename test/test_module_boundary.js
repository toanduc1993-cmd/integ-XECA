/**
 * Ranh giới module (CLAUDE.md): gói chỉ ghi SQL thẳng vào bảng của chính nó (xeca_*); migration chỉ chứa DDL, không vá dữ liệu.
 * Quét mã nguồn chạy trong Lilog (index, worker, lib, models, providers) và migrations.
 */
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = ['index.js', 'worker.js', 'auth.js', 'lib', 'models', 'providers'];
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
    it('mã chạy trong Lilog không ghi SQL thẳng vào bảng của module khác hay lõi', () => {
        const bad = RUNTIME.flatMap(files).flatMap(f => writes(f).filter(w => !w.table.startsWith('xeca_'))
            .map(w => `${path.relative(ROOT, f)}: ${w.sql}`));
        assert.deepEqual(bad, [], 'ghi bảng module khác phải qua model / hàm của module đó');
    });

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
