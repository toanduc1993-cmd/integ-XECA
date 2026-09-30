/**
 * Nạp tài khoản dịch vụ xử lý sự kiện từ XECA (mặc định 'svc-xeca') kèm quyền — giống cách API
 * xác thực (modules/api/index.js). Mọi thao tác kho/vận đơn chạy DƯỚI user này để lịch sử ghi đúng
 * người thực hiện và bị giới hạn bởi quyền của nó (không dùng admin).
 */
const {KEYS, read} = require('./settings');

let cache = null;
const TTL_MS = 5 * 60 * 1000;

async function loadServiceUser(db){
    if (cache && Date.now() - cache.at < TTL_MS) return cache.user;
    const username = (await read(db, KEYS.SERVICE_USER)) || 'svc-xeca';
    const User = db.getModel('user');
    const user = await User.first([['username', '=', username], ['active', '=', true]]);
    if (!user) throw new Error(`Chưa có tài khoản dịch vụ ${username} cho tích hợp XECA`);
    delete user.password;
    user.permissions = await db.app.auth.get_permission_dict(user.id);
    user.admin = false;
    cache = {user, at: Date.now()};
    return user;
}

function clearCache(){
    cache = null;
}

module.exports = {loadServiceUser, clearCache};
