> ## Bản đang phát hành — Yêu cầu bổ sung số 03 (YCBS-03)
>
> | | |
> |---|---|
> | Nhãn cần lấy | XECA Kho vận: **`ycbs03-rc.1`** (kho `xecakhovan`). Gói integ-XECA (kho `integ-XECA`): **`v2.1.0-rc.1`** cho Lilog thử; **Lilog chính thức chỉ cài `v2.1.0`** — nhãn này sẽ gắn trên cùng commit `66fa993b` sau khi Lilog thử đạt |
> | Thứ tự | **XECA Kho vận trước, gói integ-XECA sau** |
> | Báo cáo phát hành | [BAO-CAO-PHAT-HANH-ycbs03-02-12-2026.md (kho xecakhovan)](https://github.com/toanduc1993-cmd/xecakhovan/blob/phat-hanh/ycbs03-2026-12/docs/xeca/spec/BAO-CAO-PHAT-HANH-ycbs03-02-12-2026.md) |
> | Đầu mối | anh Toàn (phụ trách sản phẩm XECA) |
>
> **Các nhánh khác không dùng để triển khai.** Chỉ dùng hai nhãn trên (hoặc nhánh `phat-hanh/ycbs03-2026-12`).

# integ-xeca — Tích hợp XECA Kho vận

Luồng BTCOM → Kho Sao Nghệ → bưu điện (VNPOST):
- BTCOM chỉ tạo **phiếu kho + vận đơn** trên Lilog, với đơn vị vận chuyển XECA.
- XECA Kho vận thực thi các bước 3–20 và báo trạng thái về.
- Lilog tự `ship` / `receive` phiếu kho theo số thực tế.
- **Lilog là chủ tồn kho, lô, hạn dùng** (ADR XK-0002 bên repo XECA).

Tài liệu gốc (repo `xeca-khovan`):
- `docs/xeca/plans/PLAN-lilog-btcom-tich-hop-xeca.md`
- `docs/xeca/spec/SPEC-lilog-btcom-tich-hop.md`
- ADR XK-0002, XK-0003

## Thành phần

| Thành phần | Vai trò |
|---|---|
| `providers/xeca-khovan.js` | Service Provider: gọi `POST {baseUrl}/api/v2/kv.request/ingest` (HTTP Basic), xác thực webhook |
| `lib/payload.js` | Dựng envelope. Chặng 1: 1 dòng XECA = 1 dòng phiếu, kèm mã nhóm đơn + người nhận tại bến. Chặng 2: tách theo **lô đã giữ**, `source_line_id = "{dòng}:{dòng lô nguồn}"`, kèm giá bán phiếu OUT. Mọi dòng có `unit_weight` |
| `worker.js` + `lib/push.js` | Vận đơn carrier `xeca` chuyển READY → `created` / `updated`; chuyển CANCELLED → `cancelled`. Queue `xeca-push`, gửi lại ≈ 24 giờ rồi thông báo |
| `index.js` | `POST /integ/xeca/:provider/events`: nhận sự kiện, xác thực `Bearer <webhookToken>` |
| `lib/handlers.js` | Xử lý sự kiện dưới tài khoản dịch vụ; chỉ gọi method có sẵn (`ship`, `receive`, `write`, `tp.order._update_status`) |
| `models/xeca.link` / `xeca.event.inbox` / `xeca.lot.proposal` | Liên kết vận đơn ↔ XECA; nhật ký sự kiện (idempotent theo `event_id`, thứ tự theo `seq`); đề xuất đổi lô |
| `views/request-new.pug` + `lib/request.js`, `lib/create-request.js` | **Tạo yêu cầu XECA** — bước 1 (chặng 1) và bước 14 (chặng 2) trên một màn: tạo phiếu kho + vận đơn (1 transaction, chủ hàng chung), giữ lô chặng 2 (FEFO gợi ý, sửa được), chuyển Sẵn sàng. Quyền `integ_xeca_create`. SPEC-lilog-btcom-tich-hop §7 |
| `views/links.pug`, `views/lot-proposals.pug` | Menu Vận chuyển → XECA: vận đơn gửi XECA (gửi lại, **thử lại** vận đơn còn nháp, chốt chênh lệch); duyệt đổi lô |
| `lib/ship-out.js` (YCBS-01, SPEC-ycbs01 T8) | Chặng 1, b7 — thủ kho kho tổng trên màn *Vận đơn gửi XECA*, quyền `integ_xeca_ship`: **Xuất kho XECA** (FEFO trên cả kho, tách theo vị trí — `pick-plan.js`; báo XECA `stock_shipped`), **In tờ khai** (XECA cấp số, trả PDF 02 liên — `provider.tokhai`), **Nhập lại phần chênh** (phiếu nhập trả về kho tổng, giữ lô/HSD, nhập ngay; báo lần n+1), **Gửi lại lô / HSD** (`lot_updated`). Sự kiện `picked_up` chỉ còn đưa vận đơn tới PICKED; `stocked_in` nhập theo lô gốc |
| b14 từ phiếu OUT có sẵn (`create_from_out`) | Chặng 2: chọn một phiếu xuất kho tại kho trung chuyển (người mua là khách hàng bất kỳ đang hoạt động, không yêu cầu loại điểm VNPOST), chỉ nhập ngày giao + ghi chú. Giữ lô FEFO, bỏ lô thiếu HSD, một vị trí; thiếu tồn thì chặn. Một lệnh giao mở cho mỗi phiếu. Payload thêm `v4_order_code`, `unit_price`, `pack_size` (`items_per_box`), `unit_weight` |
| `GET /integ/xeca/:provider/stock?warehouse=<mã kho>` | XECA tra tồn kho trung chuyển theo lô (Bearer = `webhookToken`, chỉ kho đang là hub) — `lib/hub-stock.js` |
| `wh.inventory.close_shortage()` (module warehouse, **nằm trong Lilog, ngoài gói**) | Chốt phần đã xuất mà kho đích không nhận là hao hụt (quyền `wh_inv_close_shortage`) |

## Gói `@liberico-ai/integ-xeca`

Module là một gói npm riêng (SPEC-integ-xeca-tach-goi trong repo `xeca-khovan`). Team XECA phát triển trên repo của gói; Lilog chép mã nguồn đúng một tag vào `packages/integ-xeca/` (file `SOURCE` ghi tag + commit) và nạp qua mục `'@liberico-ai/integ-xeca'` trong `config.modules`.

**Gói chỉ chạy bên trong một host Lilog** (Lilog thật, hoặc `xeca-khovan` chạy chế độ giả lập Lilog):
- `template-core` và các thư viện (`ajv`, `argon2`, `axios`, `express-rate-limit`, `moment`, `pg`, `yargs`) là **`peerDependencies`**: host cung cấp, gói không cài bản riêng. Hai bản `template-core` thì model, quyền, provider đăng ký nhầm chỗ.
- **Không `require` ra ngoài gói** (`../transport`, `../../warehouse/auth`, `../../../config`). Module khác lấy qua registry của lõi, **lúc chạy** (không lúc require file — script CLI require gói mà không nạp registry):
  ```js
  const core = require('template-core');
  core.modules.get('transport').permissions.CREATE_ORDER
  ```
- Tên gói `@liberico-ai/<id>` phải khớp `id: 'integ-xeca'` trong `index.js` (lõi kiểm lúc boot): tên view `integ-xeca:…`, quyền `integ_xeca_*` theo id.
- **Ranh giới module:** gói chỉ ghi SQL thẳng vào bảng của chính nó (`xeca_*`). Dữ liệu của module khác hay lõi (`wh_*`, `tp_*`, `res_*`, `account`, `role`…) chỉ thay đổi qua model / hàm của module đó (`res.setting.write`, `wh.inventory.ship`…). Không sửa code của module khác hay core. `test/test_module_boundary.js` kiểm tự động. Ngoại lệ duy nhất (đóng băng): `scripts/setup-xeca.js` — xem `CLAUDE.md`.
- **Bảng mới / đổi bảng:** migration đặt trong `migrations/` của gói, tên theo quy tắc Lilog (tiền tố thời điểm tạo ms, kebab-case), chỉ DDL trên `xeca_*`, idempotent (`IF NOT EXISTS`), **không vá dữ liệu**. Cần chép / sửa dữ liệu khi lên bản thì viết script trong `scripts/` (mặc định chạy thử, `--apply` mới ghi). Script cập nhật của Lilog chép migration sang `migrations/` của Lilog. Cần code của gói thì `require('@liberico-ai/integ-xeca/lib/…')`.
- **Ngoài gói (thuộc Lilog):** `wh.inventory.close_shortage` + quyền `wh_inv_close_shortage`, sửa `o_cancel` (warehouse); `transport/providers/xeca.js`, `tp.order.wh.permissions()`, phần XECA trong `tp.dispatch`/`tp.order`. Cần đổi ở đó → gửi yêu cầu đội Lilog.

**Phát hành một phiên bản:**
1. Tăng `version` trong `package.json` (semver; **major** khi đổi payload, sự kiện, cấu hình provider, hoặc cần Lilog sửa ngoài gói). Ghi `CHANGELOG.md` (nêu rõ migration mới, cấu hình mới).
2. Sửa code đổi hành vi người dùng → cập nhật `HDSD_Lilog_BTCOM_Module_XECA` cùng phiên bản.
3. Tag `vX.Y.Z-rc.N` → báo Maintainer Lilog → lên LAB (`btnet-core.lab.liberico.com.vn`), kiểm `GET /version` → `modules["integ-xeca"]`.
4. Đạt trên LAB → tag `vX.Y.Z` cùng commit → Maintainer Lilog đưa lên prod.

## Chạy thử ở máy (không cần mã nguồn Lilog)

Dùng mã nguồn `xeca-khovan` chạy thêm một tiến trình **giả lập Lilog BTCOM** nạp gói này, nối HTTP hai chiều với XECA chạy ở máy. Hướng dẫn từng bước: `xeca-khovan/docs/xeca/HUONG_DAN_TEST_INTEG_XECA.md`.

```bash
# trong xeca-khovan, gói clone vào packages/integ-xeca
scripts/lilog-sim.sh link && scripts/lilog-sim.sh check
scripts/lilog-sim.sh init-db && scripts/lilog-sim.sh seed
scripts/lilog-sim.sh setup-xeca --hn HN --sn-code SN --sn-location SN-01 --partner 'Sao Nghệ' --apply
scripts/lilog-sim.sh connect demo.lilog '<mật khẩu>'
scripts/lilog-sim.sh start          # + SA_CONFIG=xeca-test node app.js ở terminal khác
scripts/lilog-sim.sh smoke
```

Test đạt ở máy **chưa phải nghiệm thu**: bản `-rc` phải đạt trên LAB (Lilog thật).

## Cài đặt

### Cách nhanh — script

Sau bước 1–2 bên dưới (bật module, chạy migration), script `scripts/setup-xeca.js` làm luôn các bước 3–5 và phần setting:
- tạo kho trung chuyển, vị trí nhận và hub XECA (`xeca_hub`, đối tác `--partner`);
- tạo đơn vị vận chuyển XECA;
- tạo `svc-xeca` (không admin), role, gán chủ hàng; gán role tại **mọi kho nguồn `--hn`, kho trung chuyển và mọi kho đã có trong `xeca_hub`** (ship/receive kiểm quyền theo từng kho);
- thêm quyền XECA cho role vận hành;
- ghi các setting `integ.xeca.*`.

Thêm hub mới trên màn *Kho trung chuyển* (hoặc thêm kho nguồn) thì **chạy lại script** để gán `svc-xeca` vào kho đó.

> **Ngoại lệ ranh giới module — đóng băng:** script này ghi SQL thẳng vào bảng của module khác (kho, vận chuyển, tài khoản, vai trò, thiết lập). Không chuyển sang model được (model tài khoản của Lilog tự mở transaction riêng, không cho bỏ quyền admin khi cập nhật), nên giữ làm ngoại lệ duy nhất và **không sửa** (test khoá nội dung). Lý do và quy định: `CLAUDE.md`. Chỉ chạy khi dựng môi trường, có người kiểm kết quả chạy thử.

Chạy từ **thư mục gốc Lilog** (config đọc từ `./config`, đổi bằng `--config`). Script mặc định **chạy thử**; phải có `--apply` mới ghi. Toàn bộ nằm trong 1 transaction. Chạy lại nhiều lần không sinh dữ liệu trùng.

```bash
node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn <mã kho tổng HN> --ops-role "<role vận hành BTCOM>"          # xem trước
node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn <mã kho tổng HN> --ops-role "<role vận hành BTCOM>" --apply
# thêm hub của đối tác khác; --hn lặp lại được cho nhiều kho nguồn
node node_modules/@liberico-ai/integ-xeca/scripts/setup-xeca.js --hn HN --hn HCM --sn-code XECA_VM --sn-location XECA_VM-01 --partner "Văn Minh" --apply
```

- **Tham số khác:** `--sn-code` (mặc định `XECA_SN`), `--sn-name` (mặc định `Xeca - Kho trung chuyển`), `--sn-location` (mặc định `XECA_SN-01`; mã vị trí là duy nhất toàn hệ thống), `--partner` (mặc định `Sao Nghệ`; chỉ dùng khi tạo hub mới — hub đã có mà khác đối tác thì script cảnh báo, không sửa), `--storer` (mặc định `BTCOM`), `--svc-user`, `--svc-role`, `--provider-id` (bỏ trống thì giữ provider đang ghi trong setting nếu có thật, không thì `xeca-khovan`), `--reset-password`.
- **Không ghi đè cấu hình đang chạy:** hub đã có thì script không đổi đối tác và vị trí nhận b12, chỉ cảnh báo — sửa trên màn *Kho trung chuyển*.
- **Mật khẩu:** tài khoản dịch vụ không dùng để đăng nhập (handler nạp theo username). Script sinh mật khẩu ngẫu nhiên 32 byte, chỉ lưu bản băm, không in ra. Muốn xoay mật khẩu thì chạy với `--reset-password`.
- **Không tạo Service Provider** vì cần thông tin bí mật và phải được mã hoá. Script chỉ kiểm tra và nhắc làm bước 6 trên UI.

### Từng bước (làm tay)

1. Thêm `'@liberico-ai/integ-xeca'` vào `config.modules`, sau `transport`, trước `nofrontend`. Gói phải đã cài (`npm install`; Lilog khai `file:packages/integ-xeca`).
2. Tạo bảng: chạy `npm run migrate` (migration `1793100000001_integ-xeca`, `1793100000002_integ-xeca-hub`, `1793100000003_integ-xeca-ycbs01`), **hoặc** `node scripts/setup.js db --sync --module integ-xeca`. Cách thứ hai dùng khi DB chưa theo kịp các migration upstream; model tự tạo đủ index trong `sync()`/`init()`, nên chạy migration sau đó cũng không tạo trùng.
3. **Kho trung chuyển** (ADR XK-0006, mỗi đối tác một hoặc nhiều kho — vd Sao Nghệ, Văn Minh): tạo kho có địa chỉ + toạ độ và **1 vị trí nhận** (ví dụ `SN-01`), rồi thêm dòng ở *Vận chuyển → XECA → Kho trung chuyển* (kho, vị trí nhận, tên đối tác). Không còn setting `sn_warehouse` / `sn_location`; chưa có hub thì không tạo được yêu cầu XECA.
4. **Đơn vị vận chuyển:** tạo `tp.carrier` với provider **XECA Kho vận** (`xeca`).
5. **Tài khoản dịch vụ** `svc-xeca` (setting `integ.xeca.service_user`), **không phải admin**:
   - Role gồm `wh_inv_ship`, `wh_inv_receive`, `wh_inv_create`, `wh_view`, `tp_view`.
   - `wh.warehouse.user`: gán vào **mọi** kho nguồn và **mọi** kho trung chuyển (hub) với role trên. Thiếu kho nào thì sự kiện xuất/nhập ở kho đó bị từ chối.
   - `wh.storer.user`: gán chủ hàng BTCOM.
6. **Service Provider** id `xeca-khovan` (setting `integ.xeca.provider`), class `xeca-khovan`:
   - `baseUrl`, `username` / `password` (tài khoản `svc-lilog-btcom` trên XECA, chỉ gán role **XECA - Lilog BTCOM** = `kv_view` + `kv_b01_ingest`, ADR XK-0009), `webhookToken`, `timeoutMs`.
   - Bấm **Test** để kiểm tra kết nối.
7. **Phía XECA:** Service Provider `xeca-lilog-btcom`, `mode = http`, `url = {Lilog}/integ/xeca/xeca-khovan/events`, `token` = `webhookToken` ở bước 6.

Chưa có carrier `xeca` hoặc provider thì không có luồng nào chạy. Lilog vẫn chạy như cũ.

## Script chạy một lần khi lên bản

| Script | Khi nào | Việc làm |
|---|---|---|
| `scripts/ycbs03-goi-h-loi-bao-xuat-kho.js` | Lên v2.0.0 / v2.1.0, sau migration `1796113476493_integ-xeca-ycbs03-goi-h` | Đơn chặng 1 đã xuất kho mà XECA từ chối báo xuất kho: chép `last_error` sang `xeca_link.ship_report_error` để màn "Vận đơn gửi XECA" hiện cảnh báo lệch kho. Chỉ ghi `xeca_link` |

```bash
# từ thư mục gốc Lilog, config chọn như app ($SA_CONFIG hoặc --config)
node node_modules/@liberico-ai/integ-xeca/scripts/ycbs03-goi-h-loi-bao-xuat-kho.js           # chạy thử: liệt kê đơn sẽ chép
node node_modules/@liberico-ai/integ-xeca/scripts/ycbs03-goi-h-loi-bao-xuat-kho.js --apply   # ghi thật
```

Chạy lại không đổi gì thêm. DB đã chạy migration Gói H bản cũ (có sẵn câu chép trong migration) chạy script cũng không sao.

## Xuất hai bản kê dữ liệu (chỉ đọc) — trước khi bật chặn điểm giao sai

Đội quản trị Lilog chạy trên môi trường chính thức, gửi hai tệp cho BTCOM sửa dữ liệu (YCBS-03 Gói G việc 5). Sửa xong mới đặt
`integ.xeca.block_invalid_drop = true`.

```bash
# từ thư mục gốc Lilog, config chọn như app ($SA_CONFIG hoặc --config)
node node_modules/@liberico-ai/integ-xeca/scripts/xuat-ban-ke.js --out /tmp/ban-ke
node node_modules/@liberico-ai/integ-xeca/scripts/xuat-ban-ke.js --from 2026-09-01 --to 2026-12-31 --all --out /tmp/ban-ke
```

- **Bản kê 1** `ban-ke-diem-giao-sai-<ngày>.csv`: phiếu xuất từ kho trung chuyển (đang hoạt động) có điểm giao thiếu hoặc sai một trong
  bốn ô bắt buộc (tên bưu điện, địa chỉ, họ tên, số điện thoại) — kiểm bằng đúng hàm của màn "Tạo yêu cầu XECA" (`lib/drop-check.js`),
  theo danh sách giá trị giữ chỗ `integ.xeca.invalid_values`. Mặc định chỉ phiếu chưa xuất xong; `--all` lấy cả phiếu đã xuất.
- **Bản kê 2** `ban-ke-thieu-quy-cach-<ngày>.csv`: mặt hàng thiếu quy cách đóng gói trên phiếu gắn vận đơn XECA chưa huỷ hoặc phiếu
  xuất từ kho trung chuyển.
- Khoảng ngày theo ngày dự kiến của phiếu, mặc định 90 ngày trước tới 30 ngày sau.
- **Chỉ đọc:** chỉ có câu `SELECT`, chạy trong giao dịch `BEGIN READ ONLY`, không có tham số ghi (tham số lạ bị từ chối).
- **Tệp CSV** mã hoá UTF-8 có BOM, phân cách dấu phẩy, mở thẳng bằng Excel. Dòng 1 tên bản kê, dòng 2 điều kiện lọc, dòng 4 tiêu đề cột.
  Số điện thoại, mã toàn chữ số có số 0 đầu được ghi dạng `="0912345678"` để Excel không bỏ số 0; ô bắt đầu bằng `=`, `+`, `-`, `@`
  cũng ghi như vậy để dữ liệu không thành công thức.
- Nếu Excel dồn mọi cột vào một cột (máy đặt dấu phân cách danh sách là `;`): mở Excel → Dữ liệu → Từ văn bản/CSV, chọn mã hoá UTF-8 và
  dấu phẩy.
- Chỉ dùng thư viện chuẩn của Node và `pg` của Lilog: chạy được trên máy chủ Linux và máy Mac, không cần thư viện mới.

## Quy ước và quyết định

- **Thời điểm đẩy:** tự động khi vận đơn chuyển READY. Có nút "Gửi lại" khi lỗi.
- **Đơn vị:** số lượng theo **đơn vị của dòng phiếu**.
- **Chặng 1, bước 7 (tài xế XECA nhận hàng):**
  - Xuất theo **số thực nhận**, FEFO trên cả kho nguồn, tách dòng theo vị trí (SPEC-lilog-btcom-tich-hop §4.1). Không đủ tồn thì từ chối cả phiếu (`STOCK_SHORT`); chưa xuất xong thì chặn các sự kiện sau (`NOT_SHIPPED`).
  - Bước 12 nhập vào vị trí Kho SN, **giữ `batch_id` gốc**. Phần thiếu dùng "Chốt chênh lệch".
- **Chặng 2:**
  - Dòng phải **đang giữ lô** (`hold`) trước khi chuyển READY.
  - **Thứ tự trên giao diện:** tạo phiếu xuất → tạo vận đơn, "Thêm từ phiếu xuất/nhập" → quay lại phiếu, chọn lô và **Tạm giữ đủ số lượng** → vận đơn bấm "Chuẩn bị xong".
    - Hộp thoại "Thêm từ phiếu" chỉ liệt kê dòng ở trạng thái Mới, nên phải thêm vào vận đơn **trước** khi giữ lô.
    - Lỡ bấm "Chuẩn bị xong" trước khi giữ lô: việc gửi sang XECA báo lỗi "phải giữ lô". Giữ lô rồi bấm "Gửi lại" ở màn Vận đơn gửi XECA.
  - XECA chỉ cho xuất **đúng số lệnh**. Lệch thì Sao Nghệ gửi đề xuất đổi lô, BTCOM duyệt → nhả lô → giữ lại → Mới → Sẵn sàng (gửi `updated`).
  - Bưu điện nhận thiếu hoặc từ chối → tạo **phiếu nhập trả nháp** (type 12) vào Kho SN, reference `XECA-TRA-{vận đơn}`. BTCOM xác nhận khi hàng về.
- **Lô XECA ghi ở b12** chỉ dùng để đối chiếu: `batch_id` của Lilog là **id dòng nhập gốc**, không phải chữ. Lệch thì ghi lịch sử và thông báo.
- **Mã phản hồi của webhook:**

  | Mã | Ý nghĩa |
  |---|---|
  | 200 | Xử lý xong hoặc trùng |
  | 400 / 404 / 422 | Dữ liệu sai, XECA không retry |
  | 409 | Chờ sự kiện `seq` trước |
  | 5xx | Lỗi tạm thời, XECA retry |

- **BTCOM v3:** worker `btcom_v3` hiện có **vẫn đẩy** phiếu chuyển kho HN → SN và phiếu xuất từ SN sang BTCOM v3 (đã xác nhận khi test). BTCOM v3 cần có ánh xạ Kho Sao Nghệ.

## Kiểm thử

- **Unit:** trong host Lilog: `node --test packages/integ-xeca/test/*.js` (Node 22 không nhận dạng thư mục). Gồm payload, provider, chọn sự kiện, handler (trùng, thứ tự, tách lô, xuất lệch). Test không boot app: quyền của `transport`/`warehouse` đăng ký giả vào `core.modules` (xem `test/test_request.js`).
- **Đầu cuối (28/09/2026):** Lilog nhánh này ↔ XECA Kho vận chạy cục bộ, qua API thật của hai hệ.
  - **Chặng 1 — 18/18:**
    - xuất 70/80 tách 2 lô;
    - tồn HN 100 → 30;
    - nhập SN 69, giữ đúng lô;
    - chốt hao hụt 1;
    - gửi lại sự kiện không xuất thêm;
    - sai token trả 401.
  - **Chặng 2 — 12/12:**
    - giữ lô;
    - gửi theo lô;
    - đề xuất đổi lô;
    - chặn xuất lệch;
    - xuất đúng lô;
    - giao thiếu 2 → phiếu nhập trả nháp;
    - vận đơn hoàn tất.
- **Lỗi upstream gặp khi dựng DB trống** (không sửa trong nhánh này):
  - `pu.order.plan.compare()` trùng tên hàm sắp xếp của ORM, làm `db --sync` gãy;
  - module ghi `res_enum` / `sys_log` trước khi bảng tồn tại.
