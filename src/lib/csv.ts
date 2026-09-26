/**
 * Parse CSV theo RFC 4180: hỗ trợ ô trong dấu ngoặc kép (chứa dấu phẩy, xuống dòng, `""`).
 * Tự nhận dấu phân cách tab khi dán từ Excel / Google Sheets.
 */
export function parseCsv(input: string): string[][] {
  // Bỏ BOM (U+FEFF) mà Excel thêm vào đầu file CSV UTF-8
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const firstLine = text.slice(0, text.search(/\r?\n|$/))
  const delimiter = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ','

  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"' && field === '') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  // Bỏ dòng trống hoàn toàn
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''))
}
