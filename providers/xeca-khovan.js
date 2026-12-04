const {BaseProvider} = require('template-core/services/providers');
const axios = require('axios');
const crypto = require('crypto');

/**
 * xeca-khovan — client gọi XECA Kho vận + xác thực webhook sự kiện XECA gửi về.
 * Cấu hình ở System → Settings → Service Providers (provider_class = 'xeca-khovan'), lưu MÃ HOÁ
 * trong DB (bám khuôn btcom26/minio). KHÔNG hardcode URL/tài khoản/token.
 *
 * config:
 *   baseUrl      : gốc XECA, vd https://khovan.xeca.vn
 *   username     : tài khoản dịch vụ trên XECA (quyền kv_b01_ingest — role "XECA - Lilog BTCOM")
 *   password     : mật khẩu tài khoản dịch vụ (HTTP Basic — API v2 của XECA nhận jwt|basic)
 *   webhookToken : Bearer token XECA dùng khi gọi POST /integ/xeca/:provider/events
 *   timeoutMs    : timeout mỗi lần gọi
 */
class BusinessError extends Error {
    constructor(code, details){
        super(code);
        this.code = code;
        this.details = details || [];
        this.retryable = false;
    }
}

// Mã lỗi nghiệp vụ của XECA (modules/xeca-khovan/lib/errors.js) — không gửi lại.
const BUSINESS_CODES = ['VALIDATION', 'LOCKED', 'NOT_FOUND', 'INVALID_TRANSITION', 'INVALID_ACTION', 'CONFLICT', 'WAITING_SOURCE', 'FORBIDDEN_ROLE'];

class XecaKhovanProvider extends BaseProvider {
    constructor(opts = {}){
        super(opts);
        this.opts = Object.assign({baseUrl: '', username: '', password: '', webhookToken: '', timeoutMs: 15000}, opts);
        this._http = opts._http || axios; // tiêm cho test
    }

    static get_config(){
        return {
            id: 'xeca-khovan',
            name: 'XECA Kho vận (đẩy yêu cầu vận chuyển, nhận sự kiện)',
            config_template: {baseUrl: '', username: '', password: '', webhookToken: '', timeoutMs: 15000},
        };
    }

    isConfigured(){
        return Boolean(this.opts.baseUrl && this.opts.username && this.opts.password && this.opts.webhookToken);
    }

    /** So token webhook — timing-safe. */
    check_webhook_token(token){
        const want = String(this.opts.webhookToken || '');
        const got = String(token || '');
        if (!want || want.length !== got.length) return false;
        return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
    }

    /**
     * Gọi API v2 của XECA: POST {baseUrl}/api/v2/kv.request/<method>, thân = [args].
     * @throws BusinessError (retryable=false) khi XECA từ chối nghiệp vụ; Error thường (retry) khi lỗi mạng/5xx.
     */
    async _call(method, args, opts = {}){
        if (!this.isConfigured()) throw new BusinessError('PROVIDER_NOT_CONFIGURED', ['Chưa cấu hình provider xeca-khovan']);
        const url = String(this.opts.baseUrl).replace(/\/+$/, '') + `/api/v2/kv.request/${method}`;
        const headers = {'Content-Type': 'application/json'};
        if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
        const res = await this._http.post(url, args === undefined ? [] : [args], {
            timeout: opts.timeoutMs || this.opts.timeoutMs,
            auth: {username: this.opts.username, password: this.opts.password},
            headers,
            validateStatus: () => true,
        });
        if (res.status === 401 || res.status === 403){
            throw new BusinessError('UNAUTHORIZED', [`XECA từ chối xác thực (HTTP ${res.status}) — kiểm tra tài khoản dịch vụ`]);
        }
        if (res.status >= 500 || res.status === 429){
            throw new Error(`XECA HTTP ${res.status}`);
        }
        const body = res.data || {};
        if (body.error){
            const code = body.error.message || body.error.code;
            // Lỗi nghiệp vụ có mã từ XECA: không retry, báo người dùng.
            if (BUSINESS_CODES.includes(code)){
                throw new BusinessError(code, body.error.details || []);
            }
            // Tài khoản dịch vụ trên XECA thiếu quyền: retry không giúp gì -> báo ngay.
            if (/access denied/i.test(String(code))){
                throw new BusinessError('FORBIDDEN', [`XECA từ chối: tài khoản "${this.opts.username}" chưa có quyền "kv_b01_ingest" ` +
                    '(b1 Nhận yêu cầu từ Lilog BTCOM) — gán role "XECA - Lilog BTCOM" trên XECA']);
            }
            throw new Error(`XECA lỗi: ${code}`);
        }
        if (res.status < 200 || res.status >= 300 || !body.data){
            throw new Error(`XECA HTTP ${res.status}`);
        }
        return body.data;
    }

    /**
     * Gửi envelope transport_request.* sang XECA.
     * @returns {{request_id, code, status, duplicate, warnings?}}
     */
    async ingest(envelope){
        return this._call('ingest', envelope, {idempotencyKey: envelope.event_id});
    }

    /**
     * YCBS-03 đợt 3, Gói E phần 2 (mục 9.2.2): vị trí hàng của tối đa 200 vận đơn (XECA Kho vận đợt 3 trở lên). Chỉ đọc, không có số điện thoại.
     * @param {Array<number|string>} sourceIds mã vận đơn Lilog
     * @returns {{items: Array<{source_id, code, step, status, status_text, holder, holder_text, holder_name, last_at, warnings}>, missing}}
     */
    async locations(sourceIds){
        return this._call('locations', {source_system: 'lilog-btcom', source_ids: sourceIds.map(String)}, {timeoutMs: 5000});
    }

    /**
     * L5 — cấp số + tệp PDF 02 liên tờ khai gửi hàng (b7, SPEC-ycbs01 §11.2). Đồng bộ, tối đa 30 giây.
     * @param {{source_id, printed_by, reprint?, reason?}} args
     * @returns {{no, status, issued_at, print_no, file: {name, content_type, sha256, base64}}}
     */
    async tokhai(args){
        return this._call('tokhai', Object.assign({source_system: 'lilog-btcom'}, args), {timeoutMs: 30000});
    }

    /**
     * Nút Test (SPEC-ycbs01 §13): kiểm /health, rồi đăng nhập bằng tài khoản dịch vụ (kv.request.me) và kiểm quyền
     * nhận yêu cầu kv_b01_ingest — trước đây chỉ kiểm /health nên sai mật khẩu / thiếu quyền vẫn báo Ok.
     */
    async test(){
        if (!this.isConfigured()) throw new Error('Chưa cấu hình đủ baseUrl/username/password/webhookToken');
        const res = await this._http.get(String(this.opts.baseUrl).replace(/\/+$/, '') + '/health',
            {timeout: this.opts.timeoutMs, validateStatus: () => true});
        if (res.status !== 200) throw new Error(`XECA /health trả HTTP ${res.status}`);
        let me;
        try {
            me = await this._call('me', undefined);
        } catch (e){
            throw new Error(`Máy chủ XECA chạy nhưng tài khoản dịch vụ lỗi: ${[e.code || e.message].concat(e.details || []).join('; ')}`);
        }
        if (me.can_ingest === false){
            throw new Error(`Tài khoản "${this.opts.username}" đăng nhập được nhưng chưa có quyền "kv_b01_ingest" — gán role "XECA - Lilog BTCOM" trên XECA`);
        }
        return {message: `Ok — đăng nhập XECA bằng ${me.username || this.opts.username}, có quyền nhận yêu cầu`, data: res.data};
    }
}

XecaKhovanProvider.BusinessError = BusinessError;
module.exports = XecaKhovanProvider;
