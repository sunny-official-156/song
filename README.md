# Sóng – Web phân tích chứng khoán Việt Nam thời gian thực

## Cách chạy (khoảng 2 phút)

1. Cài **Node.js** bản 18 trở lên tại https://nodejs.org (bấm nút LTS, cài như phần mềm bình thường). Chỉ cần làm một lần.
2. Giải nén thư mục `song-stock`.
3. Khởi động:
   - **Windows:** bấm đúp vào `start-windows.bat`
   - **macOS:** bấm đúp vào `start-mac.command`. Nếu máy hỏi, chuột phải → Open.
   - Hoặc mở Terminal trong thư mục này và gõ: `node server.js`
4. Trình duyệt sẽ tự mở trang **http://localhost:3000**. Nếu không tự mở, chị gõ địa chỉ này vào trình duyệt.

Để cửa sổ đen (Terminal) mở trong lúc dùng web. Đóng cửa sổ đó hoặc nhấn Ctrl+C là web dừng.

## Tính năng

- **Bảng giá:** theo dõi toàn bộ cổ phiếu HOSE, HNX, UPCoM (khoảng 1.600 mã). Trong giờ giao dịch, giá tự cập nhật mỗi 3 giây; ô nào vừa đổi sẽ nhấp nháy xanh hoặc đỏ. Màu theo quy ước sàn: tím là giá trần, xanh lơ là giá sàn, vàng là giá tham chiếu. Bảng có thể sắp xếp theo mọi cột, tìm theo mã hoặc tên (gõ không dấu cũng được), bật thêm dư mua/bán 2 bước giá, và đánh dấu ★ để lập danh mục theo dõi riêng.
- **Thanh chỉ số:** VN-Index, VN30, HNX-Index, UPCoM-Index cùng thanh độ rộng thị trường (số mã trần, tăng, đứng, giảm, sàn).
- **Toàn cảnh thị trường:** độ rộng của từng sàn, bản đồ nhiệt 60 mã giao dịch lớn nhất, các mã tăng/giảm mạnh nhất, mã có khối lượng và giá trị giao dịch lớn nhất, mã khối ngoại mua ròng và bán ròng nhiều nhất.
- **Chi tiết từng mã** (bấm vào bất kỳ mã nào):
  - biểu đồ nến 1 phút, 5 phút, 15 phút, 1 giờ và ngày, kèm MA20, MA50, Bollinger, khối lượng, RSI và MACD
  - sổ lệnh 3 bước giá và giao dịch khối ngoại
  - chỉ số cơ bản: P/E, P/B, EPS, vốn hoá, beta, cổ tức, đỉnh/đáy 52 tuần
  - đánh giá kỹ thuật tự động có giải thích, và liên kết sang VNDirect, FireAnt, Simplize, tin CafeF
- **Bộ lọc kỹ thuật:** quét tới 300 mã thanh khoản cao nhất và lọc theo tín hiệu: vượt đỉnh 20 phiên, MACD cắt lên, MA20 cắt MA50, khối lượng đột biến, RSI quá mua/quá bán, giá nằm trên MA20 và MA50.

Phím tắt: `/` để tìm mã, `Enter` để mở mã, `Esc` để đóng.

## Nguồn dữ liệu

| Dữ liệu | Nguồn chính | Dự phòng |
|---|---|---|
| Danh sách mã, bảng giá, chỉ số | VPS datafeed | SSI iBoard |
| Biểu đồ nến | DNSE Entrade | VNDirect (nến ngày) |
| Chỉ số cơ bản | VNDirect finfo | — |

Tất cả đều là API công khai nhưng **không chính thức**. Các công ty có thể đổi hoặc chặn bất cứ lúc nào. Khi nguồn chính lỗi, máy chủ tự chuyển sang nguồn dự phòng hoặc giữ dữ liệu gần nhất. Mọi lỗi đều in ra cửa sổ Terminal.

SSI có API chính thức tên **FastConnect Data**. Muốn dùng, chị đăng ký tài khoản SSI để lấy ConsumerID/Secret, rồi có thể gắn thêm vào `server.js`.

Nếu thấy khối lượng lệch 10 lần so với bảng giá của công ty chứng khoán, chị chạy lại với `VPS_VOL_UNIT=1 node server.js`.

## Lưu ý

Các tín hiệu và đánh giá được tính tự động bằng công thức kỹ thuật, chỉ để tham khảo, **không phải khuyến nghị đầu tư**.

## Đưa lên mạng để có đường link dùng ở mọi nơi (miễn phí, qua Render)

1. Tạo tài khoản tại https://github.com. Bấm **New repository**, đặt tên `song-stock`, rồi bấm **Create repository**.
2. Trên trang repository vừa tạo, bấm **uploading an existing file**. Kéo **toàn bộ nội dung bên trong** thư mục `song-stock` vào (gồm cả thư mục `public`), rồi bấm **Commit changes**.
3. Tạo tài khoản tại https://render.com bằng nút **Sign in with GitHub**.
4. Bấm **New → Web Service**, chọn repository `song-stock` và điền:
   - Region: **Singapore**
   - Build Command: `npm install`
   - Start Command: `node server.js`
   - Instance Type: **Free**
5. Bấm **Deploy**. Khoảng 2–3 phút sau, chị sẽ có link dạng `https://song-stock.onrender.com`, mở được trên cả máy tính lẫn điện thoại.

Lưu ý về gói miễn phí: web tự "ngủ" sau 15 phút không có ai mở, lần mở tiếp theo phải chờ khoảng 30–60 giây. Ngoài ra, ai có link đều xem được trang.

## Đăng nhập & đồng bộ giữa máy tính và điện thoại

Bấm nút hình người ở góc trên → **Tạo tài khoản** → đăng nhập cùng tài khoản trên máy kia. Danh mục, sổ giao dịch, cảnh báo và danh sách theo dõi sẽ tự đồng bộ.

Để dữ liệu tài khoản **không bị mất** khi Render khởi động lại, cần cho web một nơi lưu bền vững (miễn phí, dùng GitHub Gist bí mật):
1. Vào https://github.com/settings/tokens → **Generate new token (classic)** → đặt tên `song` → tích ô **gist** → Expiration chọn **No expiration** → **Generate token** → sao chép mã (bắt đầu bằng `ghp_`).
2. Vào Render → web của chị → **Environment** → **Add Environment Variable**: KEY `GITHUB_TOKEN`, VALUE là mã vừa sao chép → **Save**.
Web sẽ tự tạo một gist bí mật tên "song-data" để lưu dữ liệu. Đừng xoá gist này.

Muốn chặn người lạ tạo tài khoản: thêm biến `ALLOW_SIGNUP` = `off` (sau khi chị đã tạo tài khoản của mình).

## Cài lên điện thoại như ứng dụng
- Android (Chrome): mở web → menu ⋮ → **Cài đặt ứng dụng** / **Thêm vào màn hình chính** (hoặc nút "Cài Sóng lên màn hình chính" trong mục Thêm).
- iPhone (Safari): nút Chia sẻ → **Thêm vào MH chính**.

## Cảnh báo tự động & thông báo về điện thoại
- **Cảnh báo bán** (tab Danh mục): thủng điểm cắt lỗ, sắp chạm điểm dừng, chạm mục tiêu chốt lời, hồi lên mức bán bớt, rơi/tăng ±3% trong 15 phút, sàn/trần.
- **Báo mua** (khung ⚡ Radar ở tab Gợi ý): mã đã lọc vượt đỉnh kèm khối lượng, về vùng mua, hoặc tăng nhanh kèm khối lượng lớn. Radar chạy 9:15–14:45.
- **Thông báo về điện thoại khi đã đóng web**: bấm "Bật thông báo về điện thoại" trong tab Danh mục. iPhone cần "Thêm vào MH chính" và mở từ biểu tượng trước.
- Khoá thông báo (VAPID) tự tạo và lưu cùng dữ liệu tài khoản. **Nên đặt GITHUB_TOKEN** để khoá và danh sách thiết bị không mất khi Render khởi động lại (nếu mất, web tự đăng ký lại khi mở).

## Phương pháp phân tích (tổng hợp)
- **Minervini**: mẫu xu hướng 8 tiêu chí (MA50/150/200, đỉnh/đáy 52 tuần, sức mạnh tương đối), nền VCP co hẹp dần.
- **O'Neil (CANSLIM)**: không mua quá 5% trên điểm bứt phá; đếm phiên phân phối của VN-Index (≥ 5 phiên/5 tuần = thị trường chịu áp lực); cắt lỗ 7–8%.
- **Wyckoff / VSA**: râu trên dài kèm khối lượng lớn ở vùng đỉnh, khối lượng đột biến mà giá không đi, bứt phá thất bại → dấu hiệu xả hàng.
- **Chống lùa gà**: mã nhỏ, thanh khoản thấp, tăng trần liên tiếp chỉ được "theo dõi"; phiên tăng nóng → kế hoạch mua chia 3 phần.
- **Thói quen giá từng mã**: thống kê các lần bứt phá trước (tăng liền mấy phiên, % có nhịp lùi, lãi sau 3/10 phiên).
- **Nghiên cứu toàn thị trường**: `/api/research/chase?top=150` so sánh mua đuổi và chờ xác nhận theo nhóm thanh khoản.
- **Quản lý vốn**: gợi ý khối lượng mua theo rủi ro (mặc định 1% tài sản/lệnh, tối đa 25% tài sản/mã, 10% khi thị trường yếu).
- **Bảo vệ lợi nhuận**: lãi ≥ 7% dời điểm dừng về hoà vốn; lãi ≥ 15% khoá tối thiểu một nửa khoản lãi; lãi ≥ 20% gợi ý chốt một phần (O'Neil).
- **T+2 chính xác**: đếm phiên theo dữ liệu giao dịch thật nên tự trừ ngày lễ, Tết.
