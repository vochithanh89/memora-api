import { a1 } from './a1'
import { a2 } from './a2'
import { b1 } from './b1'
import { b2 } from './b2'
import { c1 } from './c1'
import { c2 } from './c2'
import type { LibraryDeckData } from './types'

export { CEFR_LEVELS, type CefrLevel, type LibraryDeckData } from './types'

/** Toàn bộ bộ từ mẫu, theo thứ tự hiển thị (A1 → C2). */
export const LIBRARY_DECKS: LibraryDeckData[] = [...a1, ...a2, ...b1, ...b2, ...c1, ...c2]
