# Changelog — @liberico-ai/integ-xeca

Mỗi tag một mục. Ghi rõ: migration mới, cấu hình mới (setting, provider, `config.modules`), thay đổi cần Lilog sửa ngoài gói.

## v1.0.0 — 2026-11-26

Tách module `integ-xeca` khỏi Lilog thành gói (SPEC-integ-xeca-tach-goi). Không đổi nghiệp vụ.

- Gói `@liberico-ai/integ-xeca`; Lilog nạp qua mục `'@liberico-ai/integ-xeca'` trong `config.modules` (thay cho `'integ-xeca'`).
- Không `require` ra ngoài gói:
  - quyền `transport`/`warehouse` và nav của `transport` lấy qua `require('template-core').modules`;
  - menu Vận chuyển → XECA đăng ký trong `init()` thay vì lúc require file.
- `scripts/setup-xeca.js`: config Lilog đọc từ `--config` (mặc định `./config`); nhận `config.modules` ghi `@liberico-ai/integ-xeca` hoặc `integ-xeca`.
- Thêm `migrations/` (trống) cho migration của gói từ nay; 3 migration `1793100000001..3` đã có vẫn nằm trong Lilog.
- **Cấu hình:** đổi `config.modules` trên mọi server **cùng lúc** với lần deploy đưa gói vào.
