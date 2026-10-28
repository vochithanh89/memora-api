# Lịch ôn SM-2 (thuật toán hiện tại)

Mô tả thuật toán **SM-2** dùng để hẹn lịch ôn trong Memora (F5). Nhóm đã chốt dùng SM-2 cho mọi người học (HLR — F7, [hlr.md](hlr.md) — không làm), kèm một bổ sung: hệ số dễ ban đầu của mỗi thẻ lấy theo độ khó của từ do AI chấm (F17, mục 4).

- Code: [`src/srs/sm2.ts`](../src/srs/sm2.ts) (hàm thuần), [`src/srs/time.ts`](../src/srs/time.ts) (mốc ngày theo múi giờ), [`src/services/study.ts`](../src/services/study.ts) (`POST /reviews`, hàng đợi học).
- Tài liệu gốc: P. Woźniak, _Optimization of learning_ (1990), thuật toán SuperMemo 2.

---

## 1. Ý tưởng

Mỗi thẻ có một **hệ số dễ** (ease factor) riêng. Mỗi lần nhớ được, khoảng cách tới lần ôn sau được **nhân** với hệ số đó, nên thẻ dễ giãn nhanh, thẻ khó giãn chậm. Quên thì học lại từ đầu.

Khác với HLR, SM-2 là **công thức cố định**, như nhau với mọi người học, không học từ dữ liệu, và không dự đoán xác suất nhớ.

## 2. Trạng thái của một thẻ

Lưu trong `study_progress`, một dòng cho mỗi cặp (người học, thẻ). Chưa có dòng = thẻ chưa học lần nào.

| Cột                | Ký hiệu | Mặc định | Ý nghĩa                                                                      |
| ------------------ | ------- | -------- | ---------------------------------------------------------------------------- |
| `ease_factor`      | `EF`    | 2,5 \*   | Hệ số dễ. Càng lớn thì khoảng ôn giãn càng nhanh. Không nhỏ hơn 1,3.         |
| `interval_days`    | `I`     | 0        | Khoảng cách (ngày) tới lần ôn tiếp theo. 0 = đang học lại trong ngày.        |
| `repetitions`      | `n`     | 0        | Số lần nhớ **liên tiếp** tính theo SM-2 (về 0 khi quên).                     |
| `due_at`           |         |          | Thời điểm đến hạn ôn (mục 5).                                                |
| `review_count`     |         | 0        | Tổng số lượt ôn (không dùng trong công thức SM-2; dùng cho thống kê và HLR). |
| `lapse_count`      |         | 0        | Tổng số lần quên.                                                            |
| `streak`           |         | 0        | Số lần nhớ liên tiếp; quyết định trạng thái hiển thị (mục 7).                |
| `last_reviewed_at` |         |          | Lần ôn gần nhất; dùng để tính `delta_days` cho `review_logs`.                |

## 3. Chấm điểm một lượt ôn

SM-2 gốc để người học tự chấm 0–5. Memora chỉ có hai nút **"Chưa nhớ" / "Đã nhớ"**, nên điểm `q` được suy ra từ kết quả và **thời gian nhớ lại** (`response_ms`: từ lúc thẻ hiện ra tới lúc lật thẻ):

| Kết quả  | Thời gian nhớ lại | Điểm `q` | Ý nghĩa            |
| -------- | ----------------- | -------- | ------------------ |
| Chưa nhớ | bất kỳ            | 1        | Quên               |
| Đã nhớ   | < 3 giây          | 5        | Nhớ ngay, rất chắc |
| Đã nhớ   | 3–8 giây          | 4        | Nhớ, có suy nghĩ   |
| Đã nhớ   | > 8 giây          | 3        | Nhớ nhưng khó khăn |

Hàm `gradeFromReview(recalled, responseMs)`. Lượt ôn trong chế độ trắc nghiệm (F11) dùng chung cách chấm này.

## 4. Công thức cập nhật

Sau mỗi lượt ôn có điểm `q` (hàm `nextSm2(state, q)`):

```
(1)  EF' = max( 1,3 ,  EF + 0,1 − (5 − q) · (0,08 + (5 − q) · 0,02) )

     Nếu q < 3 (quên):
(2)    n' = 0
(3)    I' = 0                         → học lại sau 10 phút

     Nếu q ≥ 3 (nhớ):
(4)    n' = n + 1
(5)    I' = 1                  khi n' = 1
            6                  khi n' = 2
            round(I · EF')     khi n' ≥ 3
```

| Ký hiệu       | Ý nghĩa                                                          |
| ------------- | ---------------------------------------------------------------- |
| `q`           | Điểm của lượt ôn vừa xong (mục 3), từ 0 đến 5.                   |
| `EF`, `EF'`   | Hệ số dễ trước và sau lượt ôn.                                   |
| `n`, `n'`     | Số lần nhớ liên tiếp trước và sau lượt ôn.                       |
| `I`, `I'`     | Khoảng cách (ngày) trước và sau lượt ôn.                         |
| `max(1,3, …)` | Chặn dưới: `EF` không nhỏ hơn 1,3, để thẻ khó vẫn được giãn dần. |
| `round`       | Làm tròn tới số ngày nguyên gần nhất.                            |

**Mức thay đổi của `EF`** theo công thức (1):

| `q`        | 5    | 4   | 3     | 1 (quên) |
| ---------- | ---- | --- | ----- | -------- |
| `EF' − EF` | +0,1 | 0   | −0,14 | −0,54    |

Nhớ nhanh làm thẻ "dễ" hơn; nhớ chậm hoặc quên làm thẻ "khó" hơn, các lần sau giãn chậm hơn.

### Hệ số dễ ban đầu theo độ khó của từ (F17)

SM-2 gốc cho mọi thẻ bắt đầu với `EF = 2,5`, nên phải quên vài lần thì thẻ khó mới được ôn dày hơn. Memora lấy `EF` ban đầu (\* ở mục 2) từ độ khó AI chấm cho từ đó (`word_difficulty.score`, 1 = rất dễ, 10 = rất khó):

```
(6)  EF₀ = clamp( 2,5 − 0,1 · (s − 5) ,  2,0 ,  2,9 )      s = độ khó 1–10
     Chưa có độ khó (AI chưa chấm xong hoặc lỗi):  EF₀ = 2,5
```

| Độ khó `s` | 1 – 2     | 3   | 5   | 7   | 9 – 10    |
| ---------- | --------- | --- | --- | --- | --------- |
| `EF₀`      | 2,9 – 2,8 | 2,7 | 2,5 | 2,3 | 2,1 – 2,0 |

- Chỉ áp dụng cho **lần ôn đầu tiên** của thẻ (chưa có dòng `study_progress`): `prev ?? initialState(difficulty)` trong `submitReview()`. Các lần sau `EF` thay đổi theo công thức (1) như bình thường.
- Vì `I` chỉ nhân với `EF` từ lần nhớ thứ 3 (công thức 5), độ khó ảnh hưởng từ khoảng ôn thứ 3 trở đi. Ví dụ nhớ đều đặn với `q = 4`: từ dễ (`s = 2`, EF 2,8) ôn sau 1 → 6 → 17 ngày; từ khó (`s = 9`, EF 2,1) ôn sau 1 → 6 → 13 ngày.
- Khoảng `[2,0; 2,9]` giữ thay đổi ở mức vừa phải: độ khó là ước tính của AI, kết quả ôn thật của người học vẫn là yếu tố quyết định.

## 5. Tính thời điểm đến hạn

Hàm `dueDate(state, reviewedAt, timezone)`:

```
(6)  I' = 0  →  due_at = thời điểm ôn + 10 phút
(7)  I' ≥ 1  →  due_at = 0 giờ sáng (múi giờ người học) của ngày cách hôm nay I' ngày
```

- **(6) Học lại trong ngày:** thẻ vừa quên quay lại sau 10 phút (`RELEARN_DELAY_MINUTES`), để ôn lại ngay trong buổi học.
- **(7) Ôn theo ngày:** không tính theo đúng giờ phút đã học. Học lúc 20:00 với `I' = 1` thì từ 0:00 hôm sau thẻ đã hiện trong "Ôn tập hôm nay", không phải đợi tới 20:00. Múi giờ lấy từ `users.timezone`; hàm `startOfLocalDay()` xử lý cả múi giờ có đổi giờ mùa hè.
- Thẻ **đến hạn** khi `due_at <= now()`. Mọi truy vấn (danh sách ôn, badge số thẻ, dashboard, tiến độ bộ từ) dùng đúng điều kiện này.

## 6. Ví dụ

Một thẻ mới, người học trả lời lần lượt như sau (bắt đầu `EF = 2,5`, `n = 0`, `I = 0`):

| Lượt | Kết quả      | `q` | `EF'` | `n'` | `I'` (ngày)           | Ôn lại         |
| ---- | ------------ | --- | ----- | ---- | --------------------- | -------------- |
| 1    | Nhớ, 2 giây  | 5   | 2,60  | 1    | 1                     | 0 giờ sáng mai |
| 2    | Nhớ, 5 giây  | 4   | 2,60  | 2    | 6                     | sau 6 ngày     |
| 3    | Nhớ, 10 giây | 3   | 2,46  | 3    | round(6 × 2,46) = 15  | sau 15 ngày    |
| 4    | Chưa nhớ     | 1   | 1,92  | 0    | 0                     | sau 10 phút    |
| 5    | Nhớ, 4 giây  | 4   | 1,92  | 1    | 1                     | 0 giờ sáng mai |
| 6    | Nhớ, 6 giây  | 4   | 1,92  | 2    | 6                     | sau 6 ngày     |
| 7    | Nhớ, 5 giây  | 4   | 1,92  | 3    | round(6 × 1,92) = 12  | sau 12 ngày    |
| 8    | Nhớ, 2 giây  | 5   | 2,02  | 4    | round(12 × 2,02) = 24 | sau 24 ngày    |

Sau lần quên ở lượt 4, `EF` giảm từ 2,46 xuống 1,92 nên các khoảng sau (12, 24 ngày) ngắn hơn lúc đầu (15 ngày ở lượt 3).

## 7. Trạng thái hiển thị

Frontend hiển thị ba trạng thái (`cardStatus()` trong `src/services/cards.ts`), không phụ thuộc SM-2 mà dựa trên `streak`:

| Trạng thái | Điều kiện                         |
| ---------- | --------------------------------- |
| Chưa học   | Chưa có dòng `study_progress`     |
| Chưa nhớ   | `streak = 0` (lượt gần nhất quên) |
| Đã nhớ     | `streak ≥ 1` (lượt gần nhất nhớ)  |

## 8. Hàng đợi học

- **Học theo bộ từ** (`GET /decks/:id/study?mode=due`): thẻ đến hạn trước (sắp theo `due_at`), sau đó thẻ mới theo thứ tự đã thêm.
- **Giới hạn thẻ mới mỗi ngày** (`users.daily_new_limit`, mặc định 20, đặt qua khảo sát ban đầu hoặc Hồ sơ): đếm số thẻ có lượt ôn **đầu tiên** (`delta_days = null`) trong hôm nay theo múi giờ người học, **trên mọi bộ từ**.
- **Ôn tập hôm nay** (`GET /reviews/due`): thẻ đến hạn của mọi bộ từ, không gồm thẻ mới.
- **Học tự do** (`mode=all`): toàn bộ thẻ của bộ từ, bỏ qua lịch và giới hạn thẻ mới. Kết quả **vẫn được ghi** và vẫn cập nhật lịch SM-2 như lượt ôn thường.

## 9. Khác biệt so với SM-2 gốc

| Điểm                 | SM-2 gốc (Woźniak 1990)                       | Memora                                                          |
| -------------------- | --------------------------------------------- | --------------------------------------------------------------- |
| Chấm điểm            | Người học tự chấm 0–5                         | Hai nút nhớ / chưa nhớ + thời gian nhớ lại → 1, 3, 4, 5 (mục 3) |
| `EF` khi quên        | Giữ nguyên `EF`, chỉ học lại từ đầu           | **Vẫn giảm `EF`** theo công thức (1) (−0,54 với `q = 1`)        |
| Học lại sau khi quên | Ôn lại trong buổi học cho tới khi đạt `q ≥ 4` | Hẹn lại sau 10 phút; nhớ được thì bắt đầu lại từ `I = 1` ngày   |
| Mốc đến hạn          | Theo số ngày                                  | 0 giờ sáng theo múi giờ người học (mục 5)                       |
| Giới hạn thẻ mới     | Không có                                      | `daily_new_limit` mỗi ngày                                      |
| `EF` ban đầu         | 2,5 cho mọi thẻ                               | 2,0 – 2,9 theo độ khó AI chấm (mục 4, F17)                      |

Việc giảm `EF` khi quên giống cách làm của nhiều ứng dụng hiện đại (vd Anki giảm hệ số dễ khi trả lời "Again"): thẻ hay quên sẽ được ôn dày hơn về sau. Nhưng thẻ quên nhiều lần sẽ nhanh chạm `EF = 1,3` và giãn rất chậm (vòng lặp "ease hell"); đây là một hạn chế cần ghi nhận khi so sánh với HLR.

## 10. Hạn chế

- **Công thức cố định:** các hằng số (1, 6 ngày, 2,5, 0,1, 0,08, 0,02) do tác giả chọn năm 1990, không điều chỉnh theo dữ liệu hay theo từng người học.
- **Không dự đoán xác suất nhớ:** không biết người học còn nhớ bao nhiêu phần trăm ở thời điểm bất kỳ, nên không hiển thị được "khả năng nhớ", và muốn so sánh với HLR phải quy đổi (`p̂ = 0,9^(Δ/I)`, xem [hlr.md](hlr.md) mục 7).
- **Chỉ dùng điểm của lượt ôn gần nhất** để cập nhật: không tận dụng toàn bộ lịch sử (tổng số lần nhớ / quên, độ khó của từ).
- **Ôn muộn không được tính:** người học ôn trễ hạn 10 ngày mà vẫn nhớ thì SM-2 vẫn nhân từ `I` cũ, không ghi nhận trí nhớ bền hơn dự kiến.

Độ khó do AI chấm (F17) bù một phần cho điểm thứ ba: thẻ khó được ôn dày hơn ngay từ đầu. HLR ([hlr.md](hlr.md)) khắc phục được cả bốn điểm bằng cách học trọng số từ `review_logs` và dự đoán trực tiếp xác suất nhớ, nhưng không làm trong đồ án này; đó là hướng phát triển sau.

## 11. Dữ liệu ghi lại cho HLR

Mỗi lượt ôn dùng SM-2 vẫn ghi đầy đủ vào `review_logs` (`recalled`, `response_ms`, `delta_days`, `source`, `algorithm = 'sm2'`). Đây chính là dữ liệu huấn luyện HLR, nên **không được bỏ bớt cột** khi sửa `POST /reviews`.

## 12. Test

Unit test trong `test/units.test.ts`:

- Quy đổi điểm theo thời gian nhớ lại (`gradeFromReview`).
- Chuỗi khoảng cách 1 → 6 → `round(I·EF)`; `EF` không nhỏ hơn 1,3.
- Quên thì `n` và `I` về 0, hẹn lại sau 10 phút.
- Đến hạn là 0 giờ sáng theo múi giờ (Việt Nam, học lúc 0:30, New York có đổi giờ mùa hè, Tokyo).
- `EF` ban đầu theo độ khó (`initialState`).

Test API `test/difficulty.test.ts` kiểm tra từ khó bắt đầu với `EF` thấp hơn.

Test API trong `test/study.test.ts` kiểm tra `POST /reviews` ghi đúng trạng thái, `due_at` và chống ghi trùng.
