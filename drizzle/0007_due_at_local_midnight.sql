-- Lịch ôn theo ngày: thẻ có interval_days ≥ 1 đến hạn từ 0 giờ sáng (múi giờ của người học)
-- thay vì đúng giờ phút đã học. Làm tròn các due_at hiện có về nửa đêm địa phương của ngày đó.
-- Thẻ học lại trong ngày (interval_days = 0, hẹn 10 phút) giữ nguyên.
UPDATE "study_progress" AS sp
SET "due_at" = (date_trunc('day', sp."due_at" AT TIME ZONE u."timezone")) AT TIME ZONE u."timezone"
FROM "users" AS u
WHERE u."id" = sp."user_id" AND sp."interval_days" > 0;
