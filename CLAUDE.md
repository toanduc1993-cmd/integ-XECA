# CLAUDE.md — integ-xeca (`@liberico-ai/integ-xeca`)

Gói tích hợp XECA Kho vận chạy **bên trong** host Lilog BTCOM. Lilog chép mã nguồn đúng một nhãn vào `packages/integ-xeca/`
(`scripts/bump-integ-xeca.sh <nhãn>` phía Lilog). Đọc `README.md` trước khi sửa.

## Stack
- Node.js 22, chạy trong Lilog: `template-core` (ORM Lilog), `pg`, `ajv`, `axios`… là `peerDependencies` do host cung cấp.
- Test: `node:test` + `node:assert/strict`. Chạy ngoài Lilog: `NODE_PATH=<host>/node_modules node --test test/*.js`
  (host = Lilog hoặc `xeca-khovan`).
- Không thêm dependency khi chưa được duyệt.

## Ranh giới module — BẮT BUỘC
Gói là một module của Lilog, không phải chủ dữ liệu của module khác.

1. **Chỉ ghi SQL thẳng (`INSERT` / `UPDATE` / `DELETE` / DDL) vào bảng của gói: `xeca_*`.**
   - Dữ liệu của module khác hay lõi (`wh_*`, `tp_*`, `product`, `res_*`, `sys_*`, `account`, `role`…) chỉ thay đổi qua model
     hoặc hàm của module đó: `db.getModel('res.setting').write(…)`, `wh.inventory.ship/receive/write`, `tp.order._update_status`…
   - Đọc (`SELECT`) bảng module khác được phép.
2. **Không sửa code của module khác hay core.** Cần đổi hành vi ngoài gói → ghi vào báo cáo phát hành mục "Việc phải lập trình
   trong Lilog (ngoài gói)" để đội Lilog làm. Không gán đè prototype / method của model module khác; chỉ dùng API công khai
   (`core.modules.get(...)`, `nav.register`, `db.on('<model>:<event>')`).
3. **Không `require` ra ngoài gói** (`../transport`, `../../../config`). Module khác lấy qua `core.modules.get(...)` lúc chạy.
4. Kiểm tự động: `test/test_module_boundary.js` quét `index.js`, `worker.js`, `auth.js`, `lib/`, `models/`, `providers/`, `scripts/`, `migrations/`.
   Thêm thư mục mã chạy mới thì thêm vào danh sách quét.

### Ngoại lệ đóng băng: `scripts/setup-xeca.js`
Script chạy tay khi dựng môi trường, ghi thẳng `wh_warehouse`, `wh_location`, `tp_carrier`, `role`, `account`, `account_role`,
`res_party`, `wh_warehouse_user`, `wh_storer_user`, `res_setting`. **Không chuyển sang model được** (quyết định 03/12/2026):
- model `user` (module system) tự mở kết nối + transaction riêng trong `write()`, không nhận `_client` → script mất tính
  "một transaction, lỗi thì rollback hết";
- model `user` bỏ trường `admin` khi cập nhật → không bỏ được quyền admin của tài khoản dịch vụ qua model.

Quy định:
- **Đóng băng: không sửa file này**, kể cả thêm câu ghi mới. `test/test_module_boundary.js` khoá nội dung bằng SHA-256 và danh sách
  bảng được ghi — sửa là test đỏ.
- Cần đổi → Arch Lead duyệt, viết script mới đúng ranh giới (qua model; phần tài khoản cần đội Lilog bổ sung hàm trong module
  system), rồi bỏ script này. Không cập nhật SHA-256 trong test để "cho qua".
- Không thêm ngoại lệ thứ hai.

## Migration
- Đặt trong `migrations/`, tên theo quy tắc Lilog (tiền tố thời điểm ms, kebab-case). Lilog chép sang `migrations/` của Lilog.
- **Chỉ DDL trên bảng `xeca_*`, idempotent (`IF NOT EXISTS` / `IF EXISTS`). Cấm vá dữ liệu** (`INSERT` / `UPDATE` / `DELETE`).
- Cần chép / sửa dữ liệu khi lên bản → viết script trong `scripts/`: mặc định chạy thử, `--apply` mới ghi, một transaction,
  chạy lại không đổi gì thêm; ghi lệnh chạy vào `CHANGELOG.md` và báo cáo phát hành. Ví dụ: `scripts/ycbs03-goi-h-loi-bao-xuat-kho.js`.
- Thêm cột mới → thêm vào `MIGRATION_COLUMNS` trong `lib/install.js` (bước cài đặt kiểm cột).

## Quy ước khác
- Gói không bao giờ làm Lilog ngừng khởi động: bước cài đặt qua `lib/install.js` (tự bắt lỗi, ghi `integ.xeca.install_status`).
- Thiết lập `integ.xeca.*`: tạo qua `res.setting.write(…, {write_only: true})`, mô tả dưới 200 ký tự.
- Không log PII (số điện thoại người nhận).
- Phiên bản: semver (README "Phát hành một phiên bản"); mỗi nhãn một mục trong `CHANGELOG.md`, nêu migration, cấu hình, script chạy tay.

## Git
- Chỉ commit / push khi được yêu cầu. Không thêm `Co-Authored-By`.
- Làm trên nhánh `feature/…` hoặc `fix/…`, không commit thẳng `main`.
- Trước khi gắn nhãn phát hành: `node --test test/*.js` đạt (gồm `test_module_boundary.js`).
