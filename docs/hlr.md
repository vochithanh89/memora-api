# Lịch ôn thích ứng bằng Half-Life Regression (F7) và đánh giá A/B (F8)

Tài liệu thiết kế cho phần nghiên cứu của đồ án: thay SM-2 bằng mô hình **Half-Life Regression (HLR)** học từ dữ liệu ôn tập thật của người dùng, rồi đo xem HLR có tốt hơn SM-2 không.

- Việc cần làm và tiêu chí hoàn thành: mục F7, F8 trong [features.md](features.md).
- Schema và endpoint: [architecture.md](architecture.md).
- Tài liệu gốc: B. Settles & B. Meeder, _A Trainable Spaced Repetition Model for Language Learning_, ACL 2016 (Duolingo).

**Trạng thái: không làm (28/10, chốt dùng SM-2).** Mọi lượt ôn dùng SM-2 (`src/srs/sm2.ts`, mô tả ở [sm2.md](sm2.md)); độ khó của từ do AI chấm (F17) được đưa vào hệ số dễ ban đầu của SM-2. Tài liệu này giữ lại làm thiết kế cho hướng phát triển sau: `review_logs` vẫn ghi đủ dữ liệu cần cho HLR (mục 3).

---

## 1. Ý tưởng

Mỗi thẻ của mỗi người học có một **half-life** `h` (đơn vị: ngày): sau `h` ngày không ôn, xác suất còn nhớ giảm còn 50%. HLR gồm hai công thức:

```
(1)  p = 2^(−Δ / h)        xác suất còn nhớ sau Δ ngày
(2)  h = 2^(θ · x)         half-life, tính từ feature x và trọng số θ
```

| Ký hiệu | Tên                               | Đơn vị / miền giá trị               | Ý nghĩa và lấy từ đâu                                                                              |
| ------- | --------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| `p`     | xác suất nhớ (recall probability) | 0 → 1                               | Xác suất người học còn nhớ nghĩa của từ ở thời điểm đang xét. Model **dự đoán** giá trị này.       |
| `Δ`     | khoảng cách (lag)                 | ngày, số thực ≥ 0                   | Thời gian từ lần ôn trước tới bây giờ. Vd 36 giờ = 1,5. Trong DB là `review_logs.delta_days`.      |
| `h`     | half-life                         | ngày, > 0                           | "Độ bền" của trí nhớ với từ này: sau `h` ngày thì `p` còn 0,5. Lưu ở `study_progress.half_life`.   |
| `x`     | vector feature                    | vector số thực                      | Mô tả lịch sử học của (người học, thẻ) ngay trước lượt ôn: số lần nhớ, số lần quên… (mục 4).       |
| `θ`     | trọng số (theta)                  | vector số thực, cùng độ dài với `x` | Mức ảnh hưởng của từng feature lên `h`. **Học từ dữ liệu** (mục 5), lưu ở `model_weights.weights`. |
| `θ · x` | tích vô hướng                     | số thực                             | `θ₁·x₁ + θ₂·x₂ + … + θₙ·xₙ`: cộng dồn ảnh hưởng của các feature.                                   |

**Đọc công thức:**

- **(1)** Cứ mỗi `h` ngày không ôn thì xác suất nhớ giảm một nửa: Δ = 0 → `p = 1`; Δ = h → `p = 0,5`; Δ = 2h → `p = 0,25`. Đây là đường cong quên (forgetting curve) của Ebbinghaus dạng hàm mũ cơ số 2.
- **(2)** Dùng `2^(…)` để `h` luôn dương. Mỗi feature đóng góp `θᵢ·xᵢ` vào số mũ: trọng số dương (vd số lần nhớ) làm `h` dài ra, trọng số âm (vd số lần quên) làm `h` ngắn lại. Tăng số mũ thêm 1 thì `h` gấp đôi.

**Ví dụ tính** (trọng số minh họa, không phải trọng số đã huấn luyện). Một thẻ đã nhớ 3 lần, quên 1 lần, đang nhớ liên tiếp 2 lần, lần trước nhớ lại mất 2,5 giây:

| Feature (mục 4)  | Giá trị `xᵢ`      | Trọng số `θᵢ` | `θᵢ · xᵢ` |
| ---------------- | ----------------- | ------------- | --------- |
| `bias`           | 1                 | 1,5           | 1,500     |
| `right`          | √(1+3) = 2        | 1,5           | 3,000     |
| `wrong`          | √(1+1) ≈ 1,414    | −1,0          | −1,414    |
| `streak`         | 2 / 10 = 0,2      | 0,5           | 0,100     |
| `last_response`  | ln(1+2,5) ≈ 1,253 | −0,3          | −0,376    |
| **Tổng `θ · x`** |                   |               | **2,810** |

→ `h = 2^2,810 ≈ 7,01 ngày`. Xác suất còn nhớ theo thời gian:

| Δ (ngày) | 1    | 3    | 7,01 | 14   |
| -------- | ---- | ---- | ---- | ---- |
| `p`      | 0,91 | 0,74 | 0,50 | 0,25 |

Sau lượt ôn tiếp theo:

- **Nhớ:** `right` thành √5 ≈ 2,236, `streak` thành 0,3 → `θ · x` ≈ 3,214 → `h ≈ 9,28 ngày` (dài ra).
- **Quên:** `wrong` thành √3 ≈ 1,732, `streak` về 0 → `θ · x` ≈ 2,392 → `h ≈ 5,25 ngày` (ngắn lại).

- Nhớ đúng nhiều → `θ·x` lớn → `h` dài → lần ôn sau cách xa hơn.
- Khác SM-2 (công thức cố định, như nhau với mọi người), HLR **học** được ảnh hưởng của từng yếu tố (số lần đúng / sai, chuỗi nhớ liên tiếp, thời gian nhớ lại) từ dữ liệu.
- Mô hình cho ra **xác suất nhớ** `p`, nên đánh giá được bằng số liệu (AUC, MAE) và hiển thị được "khả năng nhớ" cho người học (F9).

## 2. Kiến trúc tổng thể

```
 Người học ôn thẻ                         GitHub Actions (hằng tuần + chạy tay)
        │                                              │
        ▼                                              ▼
 POST /reviews (Worker)                  scripts/train-hlr.ts  ──►  scripts/evaluate.ts
   ├─ tính feature từ study_progress        đọc review_logs              so với model đang chạy
   ├─ model active? nhóm adaptive?          (DATABASE_URL)               và với SM-2
   │    có → HLR: h, p, due_at                   │                             │
   │    không → SM-2                             ▼                             ▼
   └─ ghi review_logs + study_progress    model_weights (is_active = false) ─► kích hoạt nếu tốt hơn
        (predicted_p, model_version)             ▲
                                                 │ Worker đọc model active (cache 5 phút)
```

- **Huấn luyện không chạy trong Worker** (giới hạn CPU, và không được làm việc nặng trong Worker). GitHub Actions chạy script Node, dùng lại chính code trong `src/srs/`.
- **Worker chỉ dự đoán**: một phép nhân vector cho mỗi lượt ôn.

## 3. Dữ liệu

### 3.1. Đã có (ghi từ F5)

| Bảng             | Cột dùng cho HLR                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review_logs`    | `user_id`, `card_id`, `reviewed_at`, `recalled`, `response_ms`, `delta_days` (null = lần đầu), `source`, `algorithm`, `predicted_p`, `model_version` |
| `study_progress` | `review_count`, `lapse_count`, `streak`, `last_reviewed_at`, `half_life` (chưa dùng)                                                                 |
| `users`          | `ab_group` (`sm2` / `adaptive`, gán lúc đăng ký theo `hash(user.id) % 2`, không đổi)                                                                 |
| `model_weights`  | `version`, `weights` jsonb, `metrics` jsonb, `trained_at`, `is_active` (tối đa một dòng active)                                                      |

### 3.2. Cần thêm

- **`study_progress.last_response_ms`**: thời gian nhớ lại của lượt ôn **trước**. Là feature lúc dự đoán (mục 4); hiện chỉ có trong `review_logs`, phải truy vấn lại mỗi lượt ôn nếu không lưu.
- **`model_weights.features`** (jsonb): danh sách tên feature và phiên bản cách tính, để model cũ vẫn dùng đúng khi code feature thay đổi.

### 3.3. Lọc dữ liệu khi huấn luyện

| Loại lượt ôn                                           | Dùng làm mẫu huấn luyện?    | Lý do                                                               |
| ------------------------------------------------------ | --------------------------- | ------------------------------------------------------------------- |
| Lần ôn đầu của thẻ (`delta_days = null`)               | Không                       | Chưa có Δ, người học mới thấy từ lần đầu                            |
| `source = 'quiz'`                                      | Không                       | Trắc nghiệm 4 đáp án có 25% đoán trúng, nhãn "nhớ" không đáng tin   |
| Học lại trong ngày (Δ < 1 giờ, sau khi bấm "Chưa nhớ") | Có, nhưng tách khi đánh giá | Gần như luôn nhớ, dễ làm AUC đẹp giả; báo cáo riêng nhóm Δ ≥ 1 ngày |
| User có < 20 lượt ôn                                   | Không                       | Nhiều nhiễu (bấm thử)                                               |

Mọi lượt ôn (kể cả quiz, lần đầu) vẫn được **đếm vào lịch sử** khi tính feature cho các lượt sau.

## 4. Feature

Tính cho cặp (người học, thẻ) **tại thời điểm ngay trước lượt ôn**. Chỉ dùng thông tin đã có trước lượt đó, không dùng kết quả hay thời gian phản hồi của chính lượt đang dự đoán (nếu dùng sẽ lộ đáp án: nhớ lại nhanh gần như chắc chắn là nhớ).

| Tên             | Công thức                                           | Nguồn khi dự đoán (Worker)   |
| --------------- | --------------------------------------------------- | ---------------------------- |
| `bias`          | 1                                                   |                              |
| `right`         | √(1 + số lần nhớ trước đó)                          | `review_count − lapse_count` |
| `wrong`         | √(1 + số lần chưa nhớ trước đó)                     | `lapse_count`                |
| `streak`        | min(streak, 10) / 10                                | `streak`                     |
| `last_response` | ln(1 + thời gian nhớ lại lần trước, tính bằng giây) | `last_response_ms` (mục 3.2) |

**Vì sao biến đổi như vậy:**

- **√(1 + số lần)** cho `right` / `wrong`: lần nhớ thứ 1–2 làm trí nhớ bền lên nhiều, lần thứ 20 thì gần như không thêm gì. Căn bậc hai làm ảnh hưởng tăng chậm dần; cộng 1 để thẻ chưa có lần nào vẫn cho giá trị 1 (không phải 0). Theo đúng Settles & Meeder.
- **min(streak, 10) / 10**: đưa về khoảng 0–1 và chặn trên, để một thẻ nhớ liên tiếp 50 lần không làm `h` tăng vô hạn.
- **ln(1 + giây)**: chênh lệch 1 giây và 3 giây có ý nghĩa, còn 30 giây và 32 giây thì gần như như nhau. Log nén phần giá trị lớn; cộng 1 để không bị `ln(0)`.

Các feature ở cùng khoảng giá trị nhỏ (khoảng 0–5) giúp gradient descent hội tụ ổn định.

**Không dùng độ khó do AI chấm.** Kế hoạch ban đầu có feature "độ khó của từ" do AI chấm 1–10 (F6), nhưng đã bỏ: HLR không bắt buộc cần nó, mỗi từ mới lại tốn một lần gọi LLM, và điểm do AI đoán không phản ánh việc người học Việt Nam thấy từ đó khó hay dễ. Nếu cần thông tin theo từ, có thể thêm sau feature học từ chính dữ liệu Memora, vd tỉ lệ quên trung bình của từ đó trên mọi người học (script tính khi huấn luyện, không cần AI).

- Code tính feature nằm ở **`src/srs/features.ts`**, dùng chung cho Worker và script, nên lúc huấn luyện và lúc dùng thật tính giống hệt nhau.
- Script dựng lại lịch sử bằng cách duyệt `review_logs` theo `reviewed_at` cho từng (user, card), cộng dồn giống cách `POST /reviews` cập nhật `study_progress`.
- Thêm / bớt feature thì tăng phiên bản trong `model_weights.features`; trọng số lưu theo tên (`{ "right": 0.42, … }`), feature thiếu thì coi trọng số bằng 0.

## 5. Huấn luyện (`scripts/train-hlr.ts`)

### 5.1. Hàm mất mát (theo Settles & Meeder)

Huấn luyện là tìm `θ` sao cho dự đoán khớp với kết quả thật trong `review_logs`. Mỗi **mẫu** là một lượt ôn đã xảy ra, gồm `(x, Δ, y)`.

```
(3)  ĥ     = 2^(θ · x)                         half-life dự đoán, kẹp trong [15 phút, 274 ngày]
(4)  p̂     = 2^(−Δ / ĥ)                        xác suất nhớ dự đoán
(5)  h_obs = −Δ / log2( clip(y, 0,01, 0,99) )  half-life "quan sát" được từ kết quả thật

(6)  loss  = (p̂ − y)²  +  α · (ĥ − h_obs)²  +  λ · ‖θ‖²
             └ sai p ┘     └── sai h ──┘       └ phạt θ lớn ┘
```

| Ký hiệu               | Ý nghĩa                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `x`, `Δ`              | Feature và khoảng cách của lượt ôn, tính như mục 1 và mục 4.                                                                 |
| `y`                   | **Nhãn** (kết quả thật): 1 nếu người học bấm "Đã nhớ", 0 nếu "Chưa nhớ" (`review_logs.recalled`).                            |
| `ĥ`, `p̂`              | Half-life và xác suất nhớ **do model dự đoán** với `θ` hiện tại. Dấu mũ `^` nghĩa là "giá trị dự đoán".                      |
| `h_obs`               | Half-life "quan sát": giải ngược công thức (1) từ kết quả thật. Nhớ sau 3 ngày → `h_obs` lớn; quên sau 3 ngày → `h_obs` nhỏ. |
| `clip(y, 0,01, 0,99)` | Kẹp `y` vào [0,01; 0,99]. Cần vì `log2(1) = 0` (chia cho 0) và `log2(0) = −∞`.                                               |
| `α` (alpha)           | Trọng số của phần sai số half-life. Nhỏ (0,01) vì `h` tính bằng ngày nên sai số lớn hơn nhiều so với sai số của `p`.         |
| `λ` (lambda)          | Hệ số **điều chuẩn L2**: phạt trọng số quá lớn để model không học thuộc lòng dữ liệu huấn luyện (overfitting).               |
| `‖θ‖²`                | Tổng bình phương các trọng số: `θ₁² + θ₂² + … + θₙ²`.                                                                        |
| `loss`                | Mức sai của model trên một mẫu. Huấn luyện = chỉnh `θ` để **tổng loss trên mọi mẫu** nhỏ nhất.                               |

**Ví dụ `h_obs`** với Δ = 3 ngày:

- Nhớ (`y = 1` → kẹp thành 0,99): `h_obs = −3 / log2(0,99) = −3 / (−0,0145) ≈ 207 ngày`. Ba ngày sau vẫn nhớ nghĩa là trí nhớ khá bền.
- Quên (`y = 0` → kẹp thành 0,01): `h_obs = −3 / log2(0,01) = −3 / (−6,644) ≈ 0,45 ngày` (≈ 11 giờ).

**Ba phần của loss:**

1. `(p̂ − y)²`: dự đoán `p̂ = 0,7` mà người học nhớ (`y = 1`) thì phạt `0,09`; mà quên (`y = 0`) thì phạt `0,49`.
2. `α·(ĥ − h_obs)²`: kéo half-life dự đoán về gần half-life quan sát. Settles & Meeder cho thấy thêm phần này giúp model học nhanh và ổn định hơn.
3. `λ·‖θ‖²`: giữ trọng số nhỏ, model tổng quát hơn cho người học mới.

**Cách tìm `θ`:** gradient descent (bản Adam). Bắt đầu với `θ = 0` (tức `h = 1 ngày` cho mọi thẻ); mỗi bước tính đạo hàm của loss theo từng `θᵢ` rồi dịch `θᵢ` ngược hướng đạo hàm một bước nhỏ (learning rate). Lặp qua toàn bộ dữ liệu nhiều lần (epoch).

- Nhãn là 0/1 (Duolingo dùng tỉ lệ đúng trong một phiên), nên `y` được kẹp vào [0,01; 0,99] trước khi tính `h_obs`.
- Tham số mặc định: `α = 0.01`, `λ = 0.1`, learning rate 0.001 với Adam, 20 epoch, trộn ngẫu nhiên có seed cố định (kết quả chạy lại được).
- Tất cả là hàm thuần trong `src/srs/hlr.ts` (`predict`, `loss`, `gradient`); script chỉ đọc dữ liệu và lặp.

### 5.2. Chia dữ liệu

- **Theo thời gian**, 80% cũ nhất để huấn luyện, 20% mới nhất để đánh giá. Không chia ngẫu nhiên, vì như vậy model được "nhìn thấy tương lai" của chính người học đó.
- Có thể khởi đầu (pretrain) bằng **dữ liệu Duolingo** (`scripts/import-duolingo.ts`, bộ _halflife-regression_, 12,8 triệu dòng, giấy phép CC BY-NC 4.0 — chỉ dùng cho nghiên cứu): feature `last_response` không có thì lấy giá trị mặc định. Sau đó tinh chỉnh bằng dữ liệu Memora.

### 5.3. Điều kiện tối thiểu

Script **không tạo model** nếu dữ liệu Memora (sau khi lọc, mục 3.3) có ít hơn **2.000 mẫu từ ít nhất 20 người học**; chỉ in thống kê hiện có. Tránh kích hoạt một model học từ quá ít dữ liệu.

## 6. Dùng model khi người học ôn (`POST /reviews`)

### 6.1. Chọn thuật toán (`src/srs/scheduler.ts`)

```
có model active
  và user.ab_group = 'adaptive'
  và user có ≥ 50 lượt ôn (tổng, mọi thẻ)
  và thẻ không vừa bị trả lời "Chưa nhớ"          → HLR
còn lại                                            → SM-2
```

- **Thẻ vừa "Chưa nhớ"** vẫn hẹn ôn lại sau 10 phút như SM-2 (học lại trong buổi); HLR chỉ quyết định các khoảng cách theo ngày.
- **Weights lỗi / không đọc được** → quay về SM-2 và ghi log, không để lượt ôn thất bại.
- Cả hai nhánh đều cập nhật trạng thái SM-2 (`ease_factor`, `interval_days`, `repetitions`) và `half_life`, để đổi thuật toán (vd tắt model) không làm mất trạng thái.

### 6.2. Hẹn lịch

```
(7)  Δ*     = −h · log2(R) = −h · log2(0,9) ≈ 0,152 · h
(8)  Δ*     kẹp trong [1 ngày, 180 ngày]
(9)  due_at = startOfLocalDay(now, timezone, round(Δ*))
```

| Ký hiệu                 | Ý nghĩa                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `h`                     | Half-life **mới** của thẻ, tính bằng công thức (2) với feature đã cập nhật sau lượt ôn vừa xong. |
| `R`                     | **Mức giữ lại mục tiêu** (target retention) = 0,9: hẹn ôn lúc xác suất nhớ vừa giảm xuống 90%.   |
| `Δ*`                    | Số ngày tới lần ôn tiếp theo. Giải từ công thức (1): `R = 2^(−Δ*/h)` ⟹ `Δ* = −h · log2(R)`.      |
| `now`, `timezone`       | Thời điểm ôn và múi giờ của người học (`users.timezone`).                                        |
| `startOfLocalDay(…, n)` | 0 giờ sáng (giờ địa phương) của ngày cách hôm nay `n` ngày (`src/srs/time.ts`).                  |

- **Vì sao 0,9:** ôn lúc còn nhớ khá chắc thì ít quên hẳn (đỡ phải học lại), nhưng không ôn quá dày. `R` lớn hơn (vd 0,95) → ôn dày hơn, nhớ chắc hơn; `R` nhỏ hơn → ôn thưa hơn, quên nhiều hơn.
- **Ví dụ:** `h = 7,01 ngày` → `Δ* ≈ 1,07 ngày` → làm tròn thành 1 ngày (0 giờ sáng mai). `h = 40 ngày` → `Δ* ≈ 6,1` → ôn sau 6 ngày.
- Vì `Δ* ≈ 0,15·h`, một thẻ cần `h` khoảng 7 ngày trở lên mới được giãn quá 1 ngày.

Giống SM-2: đến hạn tính theo **ngày** (0 giờ sáng địa phương), xem `dueDate()` trong `src/srs/sm2.ts`. Mức giữ lại 0.9 là hằng số trong `scheduler.ts`.

### 6.3. Ghi log

- `algorithm`: thuật toán đã dùng để hẹn lịch (`hlr` / `sm2`).
- `predicted_p`, `model_version`: **luôn ghi khi có model active, kể cả với nhóm `sm2`** ("dự đoán bóng"). Nhờ vậy đo được độ chính xác của HLR trên cả hai nhóm, và so sánh công bằng với SM-2 trên cùng dữ liệu.
- `half_life` trong `study_progress` được cập nhật mỗi lượt ôn khi có model; F9 dùng nó để hiển thị "khả năng nhớ" hiện tại `2^(−Δ/h)`.

### 6.4. Cache

Worker đọc model active một lần rồi giữ trong bộ nhớ isolate **5 phút**. Kích hoạt model mới thì tối đa 5 phút sau mới có hiệu lực, không cần deploy lại.

### 6.5. Khi kích hoạt model mới

**Không tính lại `due_at`** của các thẻ đã lên lịch. Model mới áp dụng từ lượt ôn kế tiếp của từng thẻ. Lý do: tính lại phải chạy feature cho toàn bộ `study_progress` (việc nặng), và lịch cũ vẫn hợp lệ (chỉ lệch vài ngày). Thay đổi này thay cho ý "cron trên Worker tính lại `due_at`" trong kế hoạch ban đầu.

## 7. Đánh giá (`scripts/evaluate.ts`, F8)

Chạy trên 20% dữ liệu mới nhất (mục 5.2), chỉ các lượt ôn flashcard có Δ.

Với `N` lượt ôn trong tập kiểm tra, lượt thứ `i` có nhãn thật `yᵢ` (1 = nhớ, 0 = quên) và xác suất dự đoán `p̂ᵢ`:

| Chỉ số     | Công thức                                                                              | Ý nghĩa                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| MAE        | `(1/N) · Σ abs(p̂ᵢ − yᵢ)`                                                               | Sai số tuyệt đối trung bình. Càng nhỏ càng tốt. Vd dự đoán 0,8 mà người học nhớ → sai 0,2.               |
| Log-loss   | `−(1/N) · Σ [yᵢ·ln p̂ᵢ + (1−yᵢ)·ln(1−p̂ᵢ)]`                                              | Phạt nặng khi model **tự tin mà sai** (dự đoán 0,99 nhưng quên). Càng nhỏ càng tốt.                      |
| AUC        | Xác suất một lượt "nhớ" chọn ngẫu nhiên có `p̂` cao hơn một lượt "quên" chọn ngẫu nhiên | Đo khả năng **xếp hạng**: 0,5 = đoán mò, 1 = tách hoàn hảo. Không phụ thuộc `p̂` có đúng thang hay không. |
| MAE theo Δ | MAE tính riêng từng nhóm Δ < 1 ngày / 1–7 ngày / > 7 ngày                              | Tránh việc các lượt học lại trong ngày (gần như luôn nhớ) làm số liệu đẹp giả (mục 3.3).                 |

**So sánh với:**

1. **SM-2 quy đổi ra xác suất.** SM-2 chỉ cho ra khoảng cách ôn `I`, không dự đoán `p`. Giả định SM-2 hẹn lịch đúng lúc xác suất nhớ còn 90% (giống HLR), rồi áp đường cong quên dạng mũ:

   ```
   (10)  p̂_sm2 = 0,9^(Δ / I)
   ```

   - `I`: khoảng cách (ngày) SM-2 đã hẹn ở lượt ôn trước, tức `interval_days` lúc đó (script dựng lại từ lịch sử).
   - `Δ`: số ngày thật sự đã trôi qua tới lượt ôn này (người học có thể ôn muộn hơn lịch).
   - Vd `I = 6`: ôn đúng hạn (Δ = 6) → `p̂ = 0,9`; ôn muộn gấp đôi (Δ = 12) → `p̂ = 0,81`.

2. **Hằng số** `p̂ = tỉ lệ nhớ trung bình` trên tập huấn luyện (mốc tối thiểu phải vượt).
3. **Model đang active** (nếu có).

Kết quả xuất ra `reports/hlr-<version>.json` và `.csv` (bảng số liệu cho báo cáo đồ án), đồng thời lưu vào `model_weights.metrics`.

### 7.1. Quy tắc kích hoạt

Model mới chỉ được bật (`is_active = true`, tắt bản cũ trong cùng một transaction) khi **cả hai** điều kiện đúng:

- AUC cao hơn model đang active (hoặc cao hơn SM-2 nếu chưa có model nào).
- MAE không tệ hơn model đang active quá 0.005.

Không đạt thì model vẫn được lưu (`is_active = false`) để xem lại.

## 8. Thử nghiệm A/B (`scripts/ab-report.ts`, F8)

- **Nhóm:** `ab_group` gán cố định lúc đăng ký (50/50). Nhóm `adaptive` dùng HLR khi đủ điều kiện (mục 6.1), nhóm `sm2` luôn dùng SM-2.
- **Chỉ tính người học có ≥ 50 lượt ôn**, trong cùng khoảng thời gian.
- **Chỉ số chính:**
  - Tỉ lệ nhớ đúng ở các lượt ôn theo lịch (không tính học lại trong ngày, không tính quiz).
  - Số lượt ôn cần để một từ đạt "đã nhớ" ổn định (vd nhớ 3 lần liên tiếp).
  - Số lượt ôn mỗi ngày (tải ôn tập).
- **Báo cáo:** giá trị trung bình mỗi nhóm kèm **khoảng tin cậy 95%** (bootstrap theo người học, vì các lượt ôn của cùng một người không độc lập).
- Với quy mô người dùng thử của đồ án, A/B có thể không đủ ý nghĩa thống kê; khi đó phần đánh giá offline (mục 7) là kết quả chính, A/B là minh họa.

## 9. GitHub Actions (`.github/workflows/hlr.yml`)

```
on:
  schedule: cron hằng tuần (Chủ nhật, 2:00 giờ Việt Nam)
  workflow_dispatch: chạy tay, có tùy chọn `activate: false` để chỉ huấn luyện + đánh giá
jobs:
  train:
    - npm ci
    - npm run hlr:train      # đọc DATABASE_URL, ghi model_weights (is_active = false)
    - npm run hlr:evaluate   # tính chỉ số, kích hoạt nếu đạt mục 7.1
    - upload-artifact: reports/   # tải về để đưa vào báo cáo
```

- Dùng lại secret `DATABASE_URL` ở mức repository (đã có cho bước migrate). DB production phải cho phép kết nối từ ngoài (Neon mặc định cho phép).
- Script chỉ **đọc** `review_logs` / `study_progress` và **ghi** `model_weights`; không sửa dữ liệu người học.
- Thời gian chạy dự kiến dưới 5 phút với vài trăm nghìn lượt ôn.

## 10. Cấu trúc code

| File                         | Việc                                                                 |
| ---------------------------- | -------------------------------------------------------------------- |
| `src/srs/hlr.ts`             | `predict(θ, x, Δ)`, `halfLife(θ, x)`, `loss`, `gradient` — hàm thuần |
| `src/srs/features.ts`        | Tính vector feature từ trạng thái (người học, thẻ)                   |
| `src/srs/scheduler.ts`       | Chọn SM-2 / HLR, tính `due_at`, `predicted_p`                        |
| `src/services/study.ts`      | Gọi `scheduler` trong `POST /reviews`                                |
| `src/services/model.ts`      | Đọc model active, cache 5 phút                                       |
| `scripts/lib/dataset.ts`     | Đọc `review_logs`, dựng lại lịch sử, lọc mẫu, chia train/test        |
| `scripts/train-hlr.ts`       | Huấn luyện, ghi `model_weights`                                      |
| `scripts/evaluate.ts`        | Đánh giá, so sánh, kích hoạt, xuất báo cáo                           |
| `scripts/ab-report.ts`       | Báo cáo A/B                                                          |
| `scripts/import-duolingo.ts` | Đọc bộ dữ liệu Duolingo để pretrain (tùy chọn)                       |

`src/srs/*` là TypeScript thuần (không Hono / Drizzle / API Workers) để script Node dùng chung.

## 11. Test

- **Unit (`test/units.test.ts`):**
  - `p` giảm dần theo Δ; `p = 0.5` khi Δ = h.
  - Nhớ đúng liên tiếp → `h` và khoảng ôn tăng; chưa nhớ → giảm.
  - Gradient khớp đạo hàm số (finite difference).
  - Huấn luyện trên dữ liệu giả sinh từ θ biết trước thì tìm lại được θ gần đúng.
  - Feature của lượt ôn không dùng kết quả của chính lượt đó.
- **API (`test/study.test.ts`):**
  - Không có model / nhóm `sm2` / user < 50 lượt ôn → SM-2, `algorithm = 'sm2'`.
  - Nhóm `adaptive` đủ điều kiện → `algorithm = 'hlr'`, có `predicted_p`, `model_version`, `due_at` là 0 giờ sáng địa phương.
  - Weights hỏng → quay về SM-2, lượt ôn vẫn thành công.
  - Có model active thì nhóm `sm2` vẫn ghi `predicted_p` (dự đoán bóng).

## 12. Lộ trình

1. **Ngay khi lên production:** thu dữ liệu (đã có). Thêm `last_response_ms` (mục 3.2) càng sớm càng tốt để feature có đủ dữ liệu.
2. **F7 – code:** `hlr.ts`, `features.ts`, `scheduler.ts`, script huấn luyện; chạy thử với dữ liệu Duolingo / dữ liệu giả.
3. **Khi đủ dữ liệu (mục 5.3):** huấn luyện lần đầu, xem báo cáo, kích hoạt.
4. **F8:** chạy A/B vài tuần, xuất báo cáo cho đồ án.
