# Changelog — @liberico-ai/integ-xeca

Mỗi tag một mục. Ghi rõ: migration mới, cấu hình mới (setting, provider, `config.modules`), thay đổi cần Lilog sửa ngoài gói.

## v2.0.0 — chưa phát hành (YCBS-03 đợt 1)

Gói A (YC3-07, mục 2.5 của XECA-KV-YCBS-03-XK01 v1.2) — người nhận tại bưu điện khi tạo lệnh giao chặng 2. Gói H, J của đợt 1 bổ sung
vào mục này.

- **Vì sao 2.0.0 (major):** đổi dữ liệu gửi XECA (thêm trường trong điểm giao) — theo quy tắc phiên bản trong README.
- **Thứ tự phát hành — XECA Kho vận lên TRƯỚC:** cài bản XECA Kho vận đợt 1 xong (nhận được cả kiểu dữ liệu cũ và mới) rồi mới cài gói
  2.0.0. XECA cũ từ chối trường lạ trong điểm giao, nên sẽ từ chối cả yêu cầu có `contact_name` / `contact_phone`.
- **Các đợt sau:** đợt 2 → 2.1.0, đợt 3 → 2.2.0 (cùng thứ tự: XECA Kho vận trước, gói sau), trừ khi đợt đó lại đổi dữ liệu trao đổi
  theo cách XECA cũ không nhận được.
- **Dữ liệu gửi XECA:** điểm giao chặng 2 có thêm `drop_point.contact_name`, `drop_point.contact_phone`; vẫn gửi `drop_point.contact`
  (chuỗi "họ tên · số điện thoại") trong phiên bản này.
- **Kiểm người nhận** ở cả hai đường tạo lệnh chặng 2 (`create_request` khi `leg = 2`, `create_from_out`): bốn ô bắt buộc (tên bưu điện,
  địa chỉ, họ tên, số điện thoại), giá trị giữ chỗ, số điện thoại 9–11 chữ số sau khi chuẩn hoá, không lặp một chữ số — cùng quy tắc
  với XECA (`lib/drop-check.js`). Thông báo nêu ô sai và giá trị đang có.
- **Cấu hình mới** (`install()` tự tạo):
  - `integ.xeca.invalid_values` — mặc định `Không có|Không|0|N/A|-|.`, giống `xeca-khovan.print.invalid_values` của XECA;
  - `integ.xeca.block_invalid_drop` — mặc định `false` (chỉ cảnh báo). Bật `true` sau khi BTCOM sửa xong danh mục khách hàng.
- **Màn hình Tạo yêu cầu XECA, chặng 2:** chọn phiếu xuất kho thì hiện người nhận sẽ gửi XECA và lỗi / cảnh báo; Vận hành BTCOM **nhập đè**
  họ tên, số điện thoại ngay trên màn hình. Nhập đè chỉ ghi vào vận đơn (`tp_order.receiver_*`), không sửa danh mục khách hàng; ghi lịch
  sử vận đơn "XECA: nhập đè người nhận khi tạo lệnh giao" (người nhập, giá trị trước và sau). Hàm mới `xeca.link.preview_out`.
- Không có migration. Không cần sửa ngoài gói.
- Kiểm thử: `test/test_drop_check.js`; `test/test_payload.js` không còn phụ thuộc múi giờ của tiến trình (commit riêng).

Gói G việc 5 — lệnh **chỉ đọc** `scripts/xuat-ban-ke.js` xuất hai bản kê CSV (điểm giao sai bốn ô bắt buộc; mặt hàng thiếu quy cách
đóng gói) để BTCOM sửa trước khi bật `integ.xeca.block_invalid_drop`. Dùng chung hàm kiểm của `lib/drop-check.js`; giao dịch
`BEGIN READ ONLY`. Tệp CSV UTF-8 có BOM, mở bằng Excel; chỉ dùng thư viện chuẩn của Node và `pg` của Lilog — chạy trên Linux và Mac,
không khai thêm thư viện. Hướng dẫn chạy: README. Kiểm thử `test/test_ban_ke.js`.

## v1.0.0 — 2026-11-26

Tách module `integ-xeca` khỏi Lilog thành gói (SPEC-integ-xeca-tach-goi). Không đổi nghiệp vụ.

- Gói `@liberico-ai/integ-xeca`; Lilog nạp qua mục `'@liberico-ai/integ-xeca'` trong `config.modules` (thay cho `'integ-xeca'`).
- Không `require` ra ngoài gói:
  - quyền `transport`/`warehouse` và nav của `transport` lấy qua `require('template-core').modules`;
  - menu Vận chuyển → XECA đăng ký trong `init()` thay vì lúc require file.
- `scripts/setup-xeca.js`: config Lilog đọc từ `--config` (mặc định `./config`); nhận `config.modules` ghi `@liberico-ai/integ-xeca` hoặc `integ-xeca`.
- Thêm `migrations/` (trống) cho migration của gói từ nay; 3 migration `1793100000001..3` đã có vẫn nằm trong Lilog.
- **Cấu hình:** đổi `config.modules` trên mọi server **cùng lúc** với lần deploy đưa gói vào.
