# 🐱 CAV Catty — Discord Monthly Interaction Competition Bot

Bot Discord.js quản lý cuộc thi tương tác hàng tháng cho server CAV (sử dụng **PostgreSQL** + render ảnh bảng xếp hạng).

## 📋 Luật tính điểm

- **Phạm vi kênh:** Tính điểm Chat + Voice cho **tất cả các channel** trong server (không giới hạn kênh riêng).
- **Chat:** `1 tin nhắn hợp lệ = 1 điểm Chat`
  - Chống spam: tối đa **4 tin nhắn trong vòng 10 giây** (tin vượt ngưỡng trong 10s không được cộng điểm).
- **Voice:** `1 phút ngồi trong room = 1 điểm Voice`
  - Chỉ tính khi **không tắt mic** (`mute`) và **không tắt loa** (`deaf`), không tính kênh AFK hoặc bot.
  - **Bật camera** trong room (vẫn mở mic & loa): **x2 điểm Voice** (`2 điểm/phút`).
- **Role miễn đua (`No Racing`):**
  - Thành viên có role ID `1578425612467707956` (hoặc cấu hình trong `EXCLUDED_ROLE_IDS`) sẽ tạm đóng băng và **ẩn điểm Chat/Voice về `0`** trên mọi bảng xếp hạng và `/checkuser`; điểm đã tích trước đó được giữ nguyên trong DB và tự hiện lại khi gỡ role.
- **Quyền gọi lệnh check (Anti-spam bot):**
  - Chỉ thành viên có **role cao hơn role cao nhất của bot** trong server (hoặc chủ server) mới gọi được lệnh check `/voiceleaderboard`, `/textleaderboard`, `/checkuser`.
- **Điểm Final (chỉ tổng kết vào cuối tháng):**
  - **Hạng mục Chat:** 🥇 Top 1: `5 điểm` | 🥈 Top 2: `3 điểm` | 🥉 Top 3: `1 điểm`
  - **Hạng mục Voice:** 🥇 Top 1: `5 điểm` | 🥈 Top 2: `3 điểm` | 🥉 Top 3: `1 điểm`
  - **Top Final** xếp theo tổng `điểm final (Chat + Voice)`:
    - 🥇 Top 1 thành viên hoạt động nổi bật nhất tháng (`200.000VNĐ`)
    - 🥈 Top 2 thành viên hoạt động nổi bật nhất tháng (`90.000VNĐ`)
    - 🥉 Top 3 thành viên hoạt động nổi bật nhất tháng (`40.000VNĐ`)
- **Chốt bảng & Reset tự động:**
  - Tự động gửi thông báo tổng kết vào **23:59 ngày cuối cùng của tháng** (28/29, 30 hoặc 31 tùy tháng theo giờ `Asia/Ho_Chi_Minh`) và **reset toàn bộ điểm về 0** cho tháng mới.

## 🚀 Cài đặt & Chạy bot

1. Cài dependencies:
   ```bash
   npm install
   ```
2. Tạo file `.env` từ `.env.example` và điền thông tin:
   - `DISCORD_TOKEN`, `CLIENT_ID`, `GUILD_ID`
   - `DATABASE_URL` (chuỗi kết nối PostgreSQL — nên dùng **Session pooler** nếu dùng Supabase trên mạng IPv4)
   - `ANNOUNCE_CHANNEL_ID` (hoặc dùng `/competition set-channel` trong Discord)
3. Kiểm tra kết nối PostgreSQL:
   ```bash
   npm run test:db
   ```
4. Đăng ký Slash Commands:
   ```bash
   npm run deploy
   ```
5. Chạy test kiểm tra logic:
   ```bash
   npm test
   ```
6. Khởi chạy bot:
   ```bash
   npm start
   ```

## 🛠️ Danh sách Slash Commands

- `/voiceleaderboard [time]` — Ảnh bảng xếp hạng **Voice Active Top 10** *(chỉ role cao hơn role bot)*.
- `/textleaderboard [time]` — Ảnh bảng xếp hạng **Chiến Thần Cày Chat Top 10** *(chỉ role cao hơn role bot)*.
- `/checkuser [user] [time]` — Xem điểm Chat & Voice cá nhân của một thành viên *(chỉ role cao hơn role bot)*.
- `/rules` — Xem tổng hợp thể lệ cuộc thi CAV Catty.
- `/resetall [send_announcement] [roll_next_month] [channel]` *(Admin)* — Chốt tháng (tùy chọn) & reset toàn bộ điểm cuộc thi về `0` thủ công.
- `/competition set-channel <channel>` *(Admin)* — Đặt kênh gửi thông báo cuối tháng.
- `/competition preview` *(Admin)* — Xem trước tin nhắn thông báo cuối tháng (không ping `@everyone`, không reset).
- `/competition finalize` *(Admin)* — Chốt tháng & reset điểm thủ công.
- `/competition status` *(Admin)* — Xem chu kỳ đua và kênh thông báo hiện tại.
- `/competition history` *(Admin)* — Xem lại kết quả các tháng trước.
