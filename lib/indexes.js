/**
 * Index của các bảng xeca_* — DÙNG CHUNG cho migration 1793100000001_integ-xeca và sync()/init()
 * của model. DB tạo bảng bằng `setup.js db --sync` (không chạy migration) vẫn có đủ index, đặc biệt
 * UNIQUE (event_id, inventory_line, line_source) mà handler đề xuất đổi lô cần cho ON CONFLICT.
 * Tên index trùng tên node-pg-migrate tự sinh (<bảng>_<cột>_index) -> chạy migration sau đó
 * (IF NOT EXISTS) không tạo trùng.
 */
const INDEXES = {
    xeca_link: [
        {columns: ['inventory']},
        {columns: ['created_at']},
        {columns: ['xeca_status']}, // YCBS-03 Gói H: thẻ + số đếm "Vận đơn gửi XECA" (migration 1796113476493)
    ],
    xeca_event_inbox: [
        {columns: ['tp_order']},
        {columns: ['created_at']},
    ],
    xeca_hub: [
        {columns: ['receive_location']},
        {columns: ['created_at']},
    ],
    xeca_lot_proposal: [
        {columns: ['event_id', 'inventory_line', 'line_source'], unique: true, name: 'xeca_lot_proposal_event_line_uniq'},
        {columns: ['tp_order']},
        {columns: ['inventory_line']},
        {columns: ['status', 'created_at']},
    ],
};

function indexName(table, spec){
    return spec.name || `${table}_${spec.columns.join('_')}_index`;
}

function indexSql(table, spec){
    const cols = spec.columns.map(c => `"${c}"`).join(', ');
    return `CREATE ${spec.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${indexName(table, spec)}" ON "${table}" (${cols})`;
}

async function ensureIndexes(pool, table){
    for (const spec of INDEXES[table] || []){
        await pool.query(indexSql(table, spec));
    }
}

/** Gắn tạo index vào sau sync()/init() của model (bảng tạo theo model vẫn đủ index). */
function withIndexes(ModelClass){
    const baseSync = ModelClass.prototype.sync;
    const baseInit = ModelClass.prototype.init;
    ModelClass.prototype.sync = async function(){
        await baseSync.call(this);
        if (!this.db.dryrun) await ensureIndexes(this.pool, this.tableName);
    };
    ModelClass.prototype.init = async function(){
        await baseInit.call(this);
        await ensureIndexes(this.pool, this.tableName);
    };
    return ModelClass;
}

module.exports = {INDEXES, indexName, indexSql, ensureIndexes, withIndexes};
