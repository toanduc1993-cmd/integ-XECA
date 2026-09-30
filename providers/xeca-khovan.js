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
 *   username     : tài khoản dịch vụ trên XECA (quyền kv_integration)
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
     * Gửi envelope transport_request.* sang XECA.
     * @returns {{request_id, code, status, duplicate}}
     * @throws BusinessError (retryable=false) khi XECA từ chối nghiệp vụ; Error thường (retry) khi lỗi mạng/5xx.
     */
    async ingest(envelope){
        if (!this.isConfigured()) throw new BusinessError('PROVIDER_NOT_CONFIGURED', ['Chưa cấu hình provider xeca-khovan']);
        const url = String(this.opts.baseUrl).replace(/\/+$/, '') + '/api/v2/kv.request/ingest';
        const res = await this._http.post(url, [envelope], {
            timeout: this.opts.timeoutMs,
            auth: {username: this.opts.username, password: this.opts.password},
            headers: {'Idempotency-Key': envelope.event_id, 'Content-Type': 'application/json'},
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
            if (['VALIDATION', 'LOCKED', 'NOT_FOUND', 'INVALID_TRANSITION'].includes(code)){
                throw new BusinessError(code, body.error.details || []);
            }
            // Tài khoản dịch vụ trên XECA thiếu quyền kv_integration: retry không giúp gì -> báo ngay.
            if (/access denied/i.test(String(code))){
                throw new BusinessError('FORBIDDEN', [`XECA từ chối: tài khoản "${this.opts.username}" chưa có quyền "kv_integration" (Tích hợp - nhận yêu cầu từ Lilog BTCOM)`]);
            }
            throw new Error(`XECA lỗi: ${code}`);
        }
        if (res.status < 200 || res.status >= 300 || !body.data){
            throw new Error(`XECA HTTP ${res.status}`);
        }
        return body.data;
    }

    async test(){
        if (!this.isConfigured()) throw new Error('Chưa cấu hình đủ baseUrl/username/password/webhookToken');
        const res = await this._http.get(String(this.opts.baseUrl).replace(/\/+$/, '') + '/health',
            {timeout: this.opts.timeoutMs, validateStatus: () => true});
        return {message: res.status === 200 ? 'Ok' : `HTTP ${res.status}`, data: res.data};
    }
}

XecaKhovanProvider.BusinessError = BusinessError;
module.exports = XecaKhovanProvider;
