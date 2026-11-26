# Migration của gói @liberico-ai/integ-xeca

Đặt file migration (node-pg-migrate) cho bảng `xeca_*` ở đây. Script cập nhật của Lilog (`scripts/bump-integ-xeca.sh`) chép file mới sang `migrations/` của Lilog; trùng tên mà khác nội dung thì dừng.

- Tên: `<thời điểm tạo, ms>_<kebab-case>.js` — giống `npm run migrate:create` của Lilog. Không đánh số tay.
- Chỉ DDL, idempotent (`IF NOT EXISTS` / `IF EXISTS`). **Không** dùng migration để sửa / backfill dữ liệu.
- Cần code của gói: `require('@liberico-ai/integ-xeca/lib/…')`, không dùng đường dẫn tương đối.
- Không sửa migration đã phát hành: tên file là khoá trong `pgmigrations`.

Các migration đã có trước khi tách gói (`1793100000001_integ-xeca`, `1793100000002_integ-xeca-hub`, `1793100000003_integ-xeca-ycbs01`) nằm trong Lilog.
