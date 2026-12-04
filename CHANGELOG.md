# Changelog — @liberico-ai/integ-xeca

Mỗi tag một mục. Ghi rõ: migration mới, cấu hình mới (setting, provider, `config.modules`), thay đổi cần Lilog sửa ngoài gói.

## v2.2.0 — chưa phát hành (YCBS-03 đợt 3)

Nhánh `dot-3/ycbs03`, gồm toàn bộ `v2.1.1`. **XECA Kho vận đợt 3 lên TRƯỚC** (nhận trường `qty_box_source`). Mọi hành vi mới sau thiết lập,
mặc định tắt; tắt hết thì dữ liệu gửi XECA giống hệt 2.1.1 (tệp mẫu Gói C không đổi). Ghi chú phát hành:
`xecakhovan/docs/xeca/spec/GHI-CHU-PHAT-HANH-ycbs03-dot-3.md`.

- **Vì sao 2.2.0 (minor):** thêm trường không bắt buộc `qty_box_source` trên dòng hàng gửi XECA (việc 12), sự kiện mới `transport_request.receiver_updated` (Gói D), cổng mới `journal` (Gói F); hai migration chỉ DDL.

Phần 2 — việc Lilog chuyển về gói (đặc tả `xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-phan-2-viec-lilog-ve-goi.md`):

- **Việc 10 (C1)** — thiết lập mới `integ.xeca.auto_close_returned` (mặc định `false`): kho trung chuyển nhập kho xong thì gói tự gọi
  `wh.inventory.close_shortage` cho phần đã nhập lại kho tổng còn treo trên phiếu chuyển kho (chỉ khi số còn treo bằng đúng số đã nhập lại),
  lý do "Đã nhập lại kho tổng — phiếu NK… (XECA-NL-…)". **Tài khoản dịch vụ cần quyền `wh_inv_close_shortage`** (quản trị Lilog cấp tay —
  `scripts/setup-xeca.js` đóng băng). Hạn chế: lịch sử phiếu Lilog vẫn ghi "Chốt chênh lệch (hao hụt)".
- **Việc 11 (C2, C3)** — **migration mới** `1796500000000_integ-xeca-dot3-ship-origins.js` (chỉ DDL): `xeca_link.ship_origins JSONB`.
  "Xuất kho XECA" lưu ảnh chụp dòng gốc (luôn lưu). Thiết lập mới `integ.xeca.packs_by_origin` (mặc định `false`): số kiện báo xuất kho
  chia từ số dòng gốc, tổng đúng số Lilog (2,08 thay cho 2,09); gom dòng tách theo danh sách đã lưu.
- **Việc 12 (C4)** — thiết lập mới `integ.xeca.packs_from_packaging` (mặc định `false`; chỉ bật khi XECA đợt 3 đã lên): dòng Lilog trống số
  kiện mà mặt hàng có quy cách -> gói tính, gửi kèm `qty_box_source: "package"`; màn hình hiện "(gói tính)".
- Sửa: chi tiết đơn hàng không mất dòng hàng khi dòng gốc bị huỷ sau "Chốt chênh lệch" (phần đã nhận nằm ở dòng tách).
- Kiểm thử mới: `test_close_returned.js`, `test_packs_origin.js`, `test_packs_packaging.js` (tệp mẫu `test/fixtures/dot3-goi-tinh/` dùng chung với XECA).

Phần 3 — các gói tính năng (đặc tả trong `xecakhovan/docs/xeca/spec/SPEC-ycbs03-dot3-goi-*.md`). Mọi thiết lập mặc định `false`:

- **Gói I (mục 7.1–7.3)** — `integ.xeca.out_detail_table`: tạo yêu cầu chặng 2 từ phiếu xuất kho có sẵn hiện bảng mặt hàng (mã, tên, số
  lượng, đơn vị, quy cách, số kiện Lilog, khối lượng, lô / hạn dùng **dự kiến** FEFO), dòng Tổng, tô đỏ dòng thiếu quy cách / hạn dùng /
  khối lượng. Chỉ đọc. Số kiện là số Lilog (không "2 thùng + 1 chai").
- **Gói D (mục 6.4)** — `integ.xeca.receiver_update`; **migration mới** `1796600000000_integ-xeca-dot3-goi-d.js` (chỉ DDL):
  `xeca_link.receiver_override JSONB`. Nút "Đổi người nhận" (vận đơn chặng 2 đã khoá trên Lilog): lưu người nhận mới ở bảng của gói, lịch sử
  vận đơn, gửi sự kiện mới `transport_request.receiver_updated` (**XECA đợt 3 phải lên trước**). Phiếu in / dữ liệu gửi sau đó dùng người nhận mới.
  Không ghi bảng của Lilog, không việc ngoài gói.
- **Gói E phần 1 (mục 9.1)** — `integ.xeca.in_transit_screen` (đổi xong **khởi động lại Lilog** để menu hiện): menu và màn "Hàng đang đi
  đường" theo mặt hàng / theo vận đơn, lọc chặng, kho trung chuyển, mặt hàng, ngày xuất; xuất Excel dạng CSV UTF-8. Không có đơn chờ đối tác
  xác nhận / bị từ chối / đã huỷ. Tắt: không menu, trang và CSV trả 404.
- **Gói E phần 2 (mục 9.2)** — `integ.xeca.in_transit_location` (chỉ bật khi XECA đợt 3 đã lên): cột "Vị trí (XECA)" gọi cổng mới
  `kv.request.locations` theo lô 200 vận đơn; XECA lỗi thì phần 1 vẫn hiện kèm "Chưa lấy được vị trí từ XECA, bấm tải lại".
- **Gói F (mục 10.1)** — cổng mới `GET /integ/xeca/:provider/journal` (cùng mã thông báo của provider, ≤ 31 ngày): nhật ký nhập xuất kho
  trung chuyển cho màn "Tồn kho trung chuyển" của XECA; cổng tra tồn trả thêm `items_per_box`, `held` (lô đang giữ hết vẫn có dòng). Chỉ đọc.
- **Việc nhỏ (mục 19)** — `integ.xeca.links_by_owner`: "Vận đơn gửi XECA" chỉ hiện vận đơn của chủ hàng được gán (`wh.storer.user.mine`),
  có ô chọn chủ hàng khi được gán từ hai chủ hàng (quyết định 8 của Gói H để sau).
- Kiểm thử mới: `test_out_detail.js`, `test_receiver_update.js`, `test_in_transit.js`, `test_hub_journal.js`, `test_links_by_owner.js`
  (tệp mẫu dùng chung với XECA: `test/fixtures/dot3-goi-d/`, `dot3-goi-e/`, `dot3-goi-f/`). Gói 368/368 cả giờ Việt Nam và UTC.

## v2.1.1 — chưa phát hành (sửa lỗi kiểm thử lab 03/12/2026)

Bản vá trên `v2.1.0` (nhánh `sua-loi/2.1.1`, nhãn thử `v2.1.1-rc.1`). Đi cùng XECA Kho vận `ycbs03-rc.3`; hai bản **không phụ thuộc nhau** —
lên chính thức gói trước hoặc cùng lúc. Ghi chú phát hành cho đội kỹ thuật: `xecakhovan/docs/xeca/spec/GHI-CHU-PHAT-HANH-ycbs03-rc.3-integ-xeca-2.1.1.md`.

- **Vì sao 2.1.1 (patch):** chỉ sửa lỗi; dữ liệu gửi / nhận XECA không đổi.
- **Không có migration mới, không có thiết lập mới, không có quyền mới, không có script chạy tay.**
- "Xuất kho XECA" (lỗi 4): ẩn nút và máy chủ từ chối (`PAST_PICKUP`) khi tài xế XECA đã nhận hàng (trạng thái XECA từ `picked_up`) mà
  dòng chưa có báo xuất kho có dòng — trước đây bấm được, xuất thêm làm lệch tồn. `lib/link-status.js` `SHIP_OUT_STATUSES`, `shipOutBlock`.
- Tạo yêu cầu XECA (lỗi 5): mặt hàng thiếu khối lượng (`product.weight` trống / ≤ 0) bị chặn **trước khi** lập phiếu, vận đơn (cả màn tạo
  mới và màn gửi phiếu xuất kho có sẵn). Vận đơn gửi XECA bị lỗi, chưa tới XECA (chưa có `xeca_request_id`, có `last_error`, Nháp / Sẵn sàng)
  có nút **"Huỷ"** (cùng hàm `cancel_rejected`: về Nháp → huỷ → nhả lô → huỷ phiếu do gói tạo), lịch sử "XECA: huỷ vận đơn gửi XECA bị lỗi
  (chưa tới XECA)"; thiếu khối lượng thì nhắc bổ sung rồi "Gửi lại".
- "Chốt chênh lệch" (lỗi 6): chỉ hiện khi chặng 1 đã "Xuất kho XECA", XECA đã nhập kho trung chuyển (`closed` / `completed` / `archived`) và
  phiếu còn dòng đã xuất chưa nhận. Màn hình gọi hàm mới `xeca.link.close_shortage` (quyền `integ_xeca_ship`), hàm kiểm điều kiện rồi gọi
  `wh.inventory.close_shortage` của Lilog như trước (Lilog vẫn kiểm `wh_inv_close_shortage`, lý do bắt buộc). Không ghi bảng của Lilog.
- Tự gửi lại sau lỗi (lỗi 7): lỗi mạng có mã ngắn (ECONNREFUSED, ENOTFOUND…) ghi kèm câu lỗi gốc ở mọi lần thử; "Không đồng ý báo thiếu" gửi
  được thì xoá lỗi cũ. Thêm kiểm thử cả vòng lỗi → tự gửi lại → thành công, hai chiều.
- Hộp thoại (lỗi 8): `views/_dialog.pug` (`xecaDialog`) thay `prompt()` / `confirm()` trên "Vận đơn gửi XECA" và "Đề xuất đổi lô từ đối tác".
  Huỷ ở hộp ghi chú "Duyệt" đề xuất đổi lô nay **không duyệt** (trước đây vẫn duyệt với ghi chú rỗng).
- Kiểm thử mới / sửa: `test_ship_out.js`, `test_link_status.js`, `test_request.js`, `test_cancel_rejected.js`, `test_worker.js`, `test_packs.js`,
  mới `test_dialog.js`.

## v2.1.0 — chưa phát hành (YCBS-03 đợt 2)

Phát hành cùng đợt 1: cài **sau** v2.0.0 (hoặc thẳng v2.1.0 nếu đợt 1 chưa lên), và **sau** XECA Kho vận đợt 2. Mọi hành vi mới bật bằng
thiết lập, mặc định tắt. Các gói đợt 2 bổ sung vào mục này.

Gói C (YC3-04, mục 5) — số kiện **lấy từ Lilog** (quyết định Ban sản phẩm 01/12/2026 lần 2;
`xecakhovan/docs/xeca/spec/SPEC-ycbs03-goi-C-so-kien.md`).

- **Vì sao 2.1.0 (minor):** thêm trường không bắt buộc (`qty_box`, `box_group`, `handover_packs`); XECA đợt 2 hiểu cả kiểu cũ và mới
  (quyết định đánh số các đợt sau: 2.1.0 trở lên).
- **Dữ liệu gửi XECA:** mọi dòng gửi `qty_box` = `wh_inventory_line.qty_box` nguyên giá trị (không tính từ quy cách). Chặng 1 báo xuất kho: theo lô,
  cộng `qty_box` các dòng đã xuất cùng lô (lô đã nhập lại một phần — Gói J — để trống). Chặng 2: mỗi dòng lô đang giữ mang `qty_box` của dòng
  phiếu và `box_group` = mã dòng phiếu (Lilog không có số kiện theo lô giữ).
- **Migration mới** `migrations/1796400000000_integ-xeca-ycbs03-goi-c.js` (chỉ DDL): `xeca_link.handover_packs INTEGER`.
- **Cấu hình mới:** `integ.xeca.handover_packs_input` (mặc định `false`) — ô "Tổng số kiện thực giao" (số nguyên) cạnh nút "Xuất kho XECA", gửi
  kèm mọi lần báo xuất kho (`handover_packs`); `integ.xeca.block_missing_pack` (mặc định `false`) — không tạo yêu cầu XECA khi có mặt hàng thiếu quy cách.
- Chi tiết đơn hàng trên "Vận đơn gửi XECA": số kiện từng dòng = `qty_box` (dòng gốc cộng dòng tách), tổng, "Thực giao", đánh dấu "chưa có số kiện". **Chỉ khi bật** `integ.xeca.handover_packs_input`
  (sửa khi chốt bản 02/12/2026: trước đó hiện cả khi tắt); tắt thì hàm `order_detail` không trả số kiện, màn hình như khi chưa có Gói C.
- Kiểm thử `test/test_packs.js` (sinh ba tệp mẫu `test/fixtures/goi-c/` dùng chung với XECA); sửa `test_order_detail.js`.

Ranh giới module (sửa sau `v2.1.0-rc.1`, đi vào `v2.1.0-rc.2`):

- `lib/install.js` `saveStatus`: ghi `integ.xeca.install_status` qua model `res.setting` (trước đó `UPDATE res_setting` thẳng — bảng của lõi).
  Hành vi không đổi.
- **Migration `1796113476493_integ-xeca-ycbs03-goi-h` bỏ câu vá dữ liệu** (`UPDATE xeca_link SET ship_report_error = last_error …`), chỉ còn DDL.
  Phần chép dữ liệu chuyển sang **script chạy tay** `scripts/ycbs03-goi-h-loi-bao-xuat-kho.js` (mặc định chạy thử, `--apply` mới ghi, chỉ ghi
  `xeca_link`). **Đội Lilog: chạy script sau `npm run migrate`** (README "Script chạy một lần khi lên bản"). DB đã chạy migration bản cũ
  (LAB, rc.1) không cần chạy lại migration; chạy script cũng không đổi gì thêm.
- Kiểm thử mới `test/test_module_boundary.js` (mã chạy chỉ ghi SQL thẳng vào `xeca_*`; migration chỉ DDL), `test/test_goi_h_script.js`;
  `test/test_install.js` giả lập model `res.setting` như lõi và kiểm không có câu ghi thẳng `res_setting`.
- `CLAUDE.md` mới: quy tắc ranh giới module, migration.
- `scripts/setup-xeca.js` giữ làm **ngoại lệ đóng băng** (không chuyển sang model được: model tài khoản của Lilog tự mở transaction riêng,
  không cho bỏ quyền admin khi cập nhật). Hành vi không đổi; thêm khối chú thích đầu file. `test_module_boundary.js` quét cả `scripts/`,
  khoá nội dung file bằng SHA-256 và danh sách bảng được ghi.

Bảo vệ bước cài đặt (ghi chú phát hành đợt 2 mục K) — đi cùng đợt phát hành:

- **Cài đặt theo bước có tên, không bao giờ làm Lilog ngừng khởi động** (`lib/install.js`): menu Vận chuyển → XECA, hàng đợi, mỗi thiết lập một
  bước, bước mới **kiểm tra cột do migration của gói thêm** (chỉ đọc). Bước lỗi: ghi nhật ký `integ-xeca install failed ở bước "…"`, làm tiếp.
  Trước đây: một thiết lập lỗi bỏ qua mọi thiết lập sau, chỉ một dòng nhật ký; thiếu module `transport` làm Lilog không khởi động được.
- **Cấu hình mới** `integ.xeca.install_status` (gói tự ghi, không sửa tay): phiên bản, thời điểm, bước lỗi, lỗi gốc; `{"ok":true}` khi cài đặt xong.
- **Khung đỏ** "Gói tích hợp XECA cài đặt chưa hoàn tất: bước … lỗi. Báo quản trị Lilog." trên cả bốn màn Vận chuyển → XECA (`views/_install-banner.pug`),
  chi tiết lỗi gốc cho người có quyền `integ_xeca_manage`; tự mất khi khởi động lại và cài đặt thành công.
- **Chuông** cho người có quyền `integ_xeca_manage` và tài khoản quản trị, một lần cho mỗi lỗi mới.
- Mô tả thiết lập rút dưới 200 ký tự: `integ.xeca.pickup_shortage_mode` (234 → 170), `integ.xeca.block_missing_pack` (202 → 174); giải thích dài ở
  hướng dẫn sử dụng Lilog (mục 5a, mục "Số kiện").
- Kiểm thử `test/test_install.js` (bước tự bắt lỗi, trạng thái, khung đỏ, chuông, độ dài tên và mô tả mọi thiết lập, danh sách cột khớp migration).
- Không có migration mới.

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
- **Bổ sung sau bấm thử lần 2 (01/12/2026):** khi người nhận thiếu / sai, khối "Người nhận tại bưu điện" viền đỏ (chặn) hoặc vàng (cảnh
  báo), hai ô nhập đè luôn hiện dưới nhãn "Nhập đè cho lệnh này (không sửa danh mục khách hàng)", màn hình tự cuộn tới khối, con trỏ vào ô
  sai đầu tiên. Câu lỗi chỉ tới chỗ sửa: họ tên / số điện thoại → khối nhập đè hoặc danh mục khách hàng; tên / địa chỉ bưu điện → phiếu
  hoặc danh mục (không nhập đè được). `preview_out` trả thêm `fields`, `messages`; hàm mới `drop-check.problemList`, `outMessage`.
  Đường tạo lệnh qua API (`create_request`) giữ câu cũ.

Gói H (YC3-01, mục 4) — vận đơn chờ đối tác xác nhận. Làm trọn trong gói dựa trên `xeca_link`, không thêm trạng thái vào mô-đun Vận chuyển.

- **Migration mới** `migrations/1796113476493_integ-xeca-ycbs03-goi-h.js` (chạy lại không lỗi): `xeca_link.accepted_at`,
  `rejected_at`, `reject_reason`, `driver_accepted_at`, `ship_report_error`; index `xeca_link_xeca_status_index`. Vá dữ liệu cũ một câu:
  đơn chặng 1 đã xuất kho mà lỗi gần nhất là "BÁO XUẤT KHO: …" thì chép sang `ship_report_error` (hiện cảnh báo lệch kho).
- **Màn "Vận đơn gửi XECA":** bốn thẻ có số đếm — Chờ đối tác xác nhận / Đối tác từ chối / Đã xác nhận (mặc định) / Chưa gửi / đã huỷ;
  tên trạng thái tiếng Việt như XECA (`lib/link-status.js`); lý do và thời điểm từ chối; lý do từ chối lần trước khi đã gửi lại. Vận đơn
  Lilog đã huỷ luôn ở thẻ cuối, kể cả khi XECA chưa nhận sự kiện huỷ.
- **Chặn "Xuất kho XECA", "In tờ khai"** (cả nhập lại phần chênh, gửi lại lô) khi đối tác chưa xác nhận — trước mọi tác động lên phiếu kho.
  Lỗi của các thao tác này hiện câu chữ thay cho mã (trước đây hiện "STOCK_SHORT", "LEG"…).
- **Đơn bị từ chối** (`lib/cancel-rejected.js`, quyền `integ_xeca_create` + kiểm chủ hàng): "Huỷ" (về Nháp → huỷ vận đơn → nhả lô đang giữ →
  phiếu do gói tạo thì huỷ cả phiếu; bấm lại làm tiếp bước còn thiếu), "Sửa và gửi lại" (về Nháp, giữ lô, sửa rồi "Thử lại"), "Gửi lại không
  sửa" (bắt buộc lý do, gửi kèm `reason` trong `transport_request.updated`). Nút "Gửi lại" chung không dùng cho đơn bị từ chối.
- **Chỉ xuất kho chặng 1 khi tài xế XECA đã nhận việc** (bước 4.3, phương án A — quyết định 01/12/2026 lần 2):
  - nhận hai sự kiện mới của XECA: `transport_request.driver_accepted` (b6: ghi `driver_accepted_at`, lịch sử; Lilog đã xuất kho trước
    đó thì tự gửi lại báo xuất kho) và `transport_request.driver_released` (xoá thời điểm, lịch sử, thông báo). Gửi sửa / huỷ thành công
    cũng xoá thời điểm;
  - **cấu hình mới** `integ.xeca.require_driver_accepted`, mặc định `false`. Bật: chưa có tài xế XECA nhận việc thì không có nút
    "Xuất kho XECA", hiện "Chờ tài xế XECA nhận việc"; máy chủ từ chối (`DRIVER_NOT_ACCEPTED`) trước mọi tác động lên tồn kho. Tắt: như
    cũ, giữ dòng nhắc;
  - **lệch kho** (Lilog đã xuất, XECA chưa nhận báo xuất kho): dòng vận đơn hiện cảnh báo "Đã xuất kho trên Lilog, XECA chưa nhận báo
    xuất kho", lý do (`ship_report_error`), nút "Gửi lại báo xuất kho" (quyền xuất kho; hàm mới `xeca.link.resend_ship_report`);
  - **làm thêm, đã duyệt 01/12/2026:**
    - migration chép lỗi "BÁO XUẤT KHO: …" của đơn chặng 1 đã xuất kho sang `ship_report_error` — đơn lệch kho từ trước khi phát hành
      hiện cảnh báo ngay;
    - nhận `driver_accepted` cho đơn chặng 1 Lilog đã xuất kho thì tự xếp gửi lại báo xuất kho mới nhất (không xuất thêm; gửi trùng
      không hại; xếp gửi lỗi thì sự kiện vẫn xong, thủ kho bấm "Gửi lại báo xuất kho").
  - **Thứ tự bật:** phát hành XECA Kho vận → phát hành gói → bật `xeca-khovan.lilog.driver_events` trên XECA (và chạy lệnh gửi bù) →
    kiểm Lilog nhận được → bật `integ.xeca.require_driver_accepted`. Gói cũ (1.x) trả 400 cho hai sự kiện mới: không bật phía XECA
    trước khi cài gói này.
- **Sửa lỗi có sẵn:**
  - cổng nhận sự kiện: mã vận đơn không phải số nguyên dương (vd `VD-2001`) trả `404 UNKNOWN_ORDER` "Không có vận đơn …" thay cho 500
    (XECA dừng gửi lại);
  - nút "Gửi lại": chỉ hiện và chỉ chạy khi lần gửi gần nhất bị lỗi; đơn đối tác đã xác nhận mà vận đơn còn Sẵn sàng thì máy chủ từ chối
    (gửi lại sẽ đưa đơn XECA về "Chờ đối tác xác nhận" và gỡ tài xế). Chặng 1 đã xuất kho: vẫn chỉ gửi lại báo xuất kho. Vận đơn đã huỷ
    mà lệnh huỷ chưa tới XECA: gửi lại được.
- Hàm mới của `xeca.link`: `list_tab`, `tab_counts`, `cancel_rejected`, `reopen_rejected`, `resend_rejected`, `resend_ship_report`.
- Không cần sửa ngoài gói: chỉ dùng hàm có sẵn của Lilog (`tp.order.reset_status` / `cancel`, `wh.inventory.release` / `cancel`).
- Kiểm thử: `test/test_link_status.js`, `test/test_cancel_rejected.js`; bổ sung `test_handlers.js`, `test_ship_out.js`, `test_worker.js`,
  `test_provider.js`.

Gói I mục 4 (YC3-05) — kéo lên đợt 1 theo yêu cầu 01/12/2026: **chi tiết đơn hàng** trên màn "Vận đơn gửi XECA". Bấm vào dòng vận đơn
(bốn thẻ, cả hai chặng) mở phần chi tiết chỉ đọc: mã hàng, tên hàng, đơn vị tính, số lượng, khối lượng, dòng tổng; chặng 2 thêm lô, hạn
dùng đang giữ; chặng 1 đã xuất kho thêm lô, hạn dùng, số đã xuất; điểm đến (kho trung chuyển và người nhận tại bến, hoặc bưu điện, người
nhận, số điện thoại). Quyền xem `integ_xeca_view`. Hàm mới `xeca.link.order_detail` (`lib/order-detail.js`). Số kiện chưa làm (Gói C,
phần còn lại của Gói I). Kiểm thử `test/test_order_detail.js`.

Gói G việc 5 — lệnh **chỉ đọc** `scripts/xuat-ban-ke.js` xuất hai bản kê CSV (điểm giao sai bốn ô bắt buộc; mặt hàng thiếu quy cách
đóng gói) để BTCOM sửa trước khi bật `integ.xeca.block_invalid_drop`. Dùng chung hàm kiểm của `lib/drop-check.js`; giao dịch
`BEGIN READ ONLY`. Tệp CSV UTF-8 có BOM, mở bằng Excel; chỉ dùng thư viện chuẩn của Node và `pg` của Lilog — chạy trên Linux và Mac,
không khai thêm thư viện. Hướng dẫn chạy: README. Kiểm thử `test/test_ban_ke.js`.

Gói J (YC3-10, mục 8) — tài xế XECA báo thiếu ở bước 7 thì Lilog cập nhật (đặc tả `SPEC-ycbs03-goi-J-bao-thieu-buoc-7.md`).

- **Migration mới** `migrations/1796300000000_integ-xeca-ycbs03-goi-j.js` (chỉ DDL): `xeca_link.shortage` (JSONB).
- **Sự kiện mới nhận:** `transport_request.pickup_shortage` (lần báo xuất kho đang đối chiếu, dòng thiếu có số đã xuất / thực nhận,
  ảnh, mọi dòng bằng 0).
- **Cấu hình mới** `integ.xeca.pickup_shortage_mode` = `off` (mặc định: ghi lịch sử, báo thủ kho, nhập lại tay) / `approve` (thủ kho "Duyệt nhập lại"
  hoặc "Không đồng ý") / `auto` (tự nhập lại dưới tài khoản dịch vụ). Đặt giống `xeca-khovan.lilog.pickup_shortage_events` của XECA.
- Nhập lại luôn qua `returnDiff` có sẵn; **chống nhập trùng ba lớp**: theo lần báo xuất kho, theo số đã nhập lại tích luỹ, theo phiếu nhập trả
  `XECA-NL-<vận đơn>-<n+1>` (làm nốt khi lần trước dừng giữa chừng). `lib/shortage.js`.
- Màn "Vận đơn gửi XECA": số "N chờ duyệt nhập lại" trên thẻ Đã xác nhận; khung so sánh đã xuất / tài xế báo / sẽ nhập lại theo mặt hàng và lô, ảnh,
  nút "Duyệt nhập lại", "Không đồng ý" (quyền `integ_xeca_ship`, được gán chủ hàng và kho tổng); nhãn tới khi in tờ khai mới. Hàm mới
  `xeca.link.approve_shortage`, `decline_shortage`. Thủ kho nhận chuông.
- **Gửi sang XECA mới:** `transport_request.shortage_declined` (thủ kho không đồng ý, lý do bắt buộc) qua cổng nhận yêu cầu của XECA.
- **Sửa lỗi có sẵn:** "Gửi lại" của đơn chặng 1 đã xuất kho mà vận đơn đã huỷ nay gửi lại lệnh huỷ (trước đây gửi lại báo xuất kho).
- **Thứ tự phát hành:** XECA Kho vận (nhận `shortage_declined`) trước gói. Thứ tự bật thiết lập: ghi chú phát hành J.3.
- Kiểm thử `test/test_shortage.js` (ba lớp chống trùng, gửi ba lần, chế độ, quyền) và `test/test_shortage_path.js` (đi đường thật qua cổng nhận sự kiện,
  6 tệp mẫu `test/fixtures/goi-j/` dùng chung với XECA); bổ sung `test_worker.js`, `test_link_status.js`.

## v1.0.0 — 2026-11-26

Tách module `integ-xeca` khỏi Lilog thành gói (SPEC-integ-xeca-tach-goi). Không đổi nghiệp vụ.

- Gói `@liberico-ai/integ-xeca`; Lilog nạp qua mục `'@liberico-ai/integ-xeca'` trong `config.modules` (thay cho `'integ-xeca'`).
- Không `require` ra ngoài gói:
  - quyền `transport`/`warehouse` và nav của `transport` lấy qua `require('template-core').modules`;
  - menu Vận chuyển → XECA đăng ký trong `init()` thay vì lúc require file.
- `scripts/setup-xeca.js`: config Lilog đọc từ `--config` (mặc định `./config`); nhận `config.modules` ghi `@liberico-ai/integ-xeca` hoặc `integ-xeca`.
- Thêm `migrations/` (trống) cho migration của gói từ nay; 3 migration `1793100000001..3` đã có vẫn nằm trong Lilog.
- **Cấu hình:** đổi `config.modules` trên mọi server **cùng lúc** với lần deploy đưa gói vào.
