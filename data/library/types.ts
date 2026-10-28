// Dữ liệu thư viện bộ từ mẫu (seed bằng `npm run db:seed:library`).
// Nội dung (nghĩa tiếng Việt, câu ví dụ) do nhóm tự biên soạn.

import type { AgeGroup, Interest } from '../../src/lib/schemas'

export const CEFR_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const
export type CefrLevel = (typeof CEFR_LEVELS)[number]

/** [từ, loại từ, IPA (giọng Mỹ), nghĩa tiếng Việt, câu ví dụ] */
export type LibraryCardTuple = [
  word: string,
  partOfSpeech: string,
  ipa: string,
  meaning: string,
  example: string,
]

export type LibraryDeckData = {
  /** Khóa ổn định, không đổi sau khi đã seed lên production */
  slug: string
  title: string
  description: string
  level: CefrLevel
  topic: string
  /** Mã chủ đề quan tâm (INTERESTS), dùng để gợi ý theo khảo sát ban đầu. Ít nhất 1. */
  interests: Interest[]
  /** Nhóm tuổi phù hợp (F15): trẻ em / thiếu niên / người lớn. Ít nhất 1. */
  ageGroups: AgeGroup[]
  cards: LibraryCardTuple[]
}
