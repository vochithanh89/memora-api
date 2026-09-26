const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Id trên URL không phải UUID thì coi như không tồn tại (404), thay vì để Postgres ném lỗi
 * ép kiểu thành 500.
 */
export const isUuid = (value: string) => UUID_RE.test(value)
