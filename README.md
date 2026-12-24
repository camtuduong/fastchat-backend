# FastChat Backend

## Kiểm thử tích hợp

Cần Node.js 24 và Docker Compose. Chạy từ thư mục gốc của repo.

```sh
npm ci
docker compose -f compose.test.yml up -d --wait --wait-timeout 90
MONGODB_URI_TEST=mongodb://127.0.0.1:27018/fastchat_test npm run test:integration
docker compose -f compose.test.yml down --volumes
```

Chạy lệnh `down` kể cả khi test thất bại. Dùng database riêng có tên kết thúc
bằng `_test`. Bộ test xóa toàn bộ database đó khi kết thúc. MongoDB trong
Compose dùng bộ nhớ tạm và chỉ mở cổng trên loopback.

Bộ test khởi động backend riêng với cấu hình giả và gọi API qua HTTP.
