// Seed-packet text parser: pulls labelled fields out of OCR text. The farmer always confirms the result.
export type Parsed = Partial<Record<'company' | 'crop' | 'product' | 'variety' | 'batch_id' | 'pack_date' | 'expiry_date' | 'quantity' | 'price', string>>

/** dd/mm/yyyy (Indian order) or yyyy-mm-dd -> yyyy-mm-dd; unparseable dates are returned as read. */
export function normDate(s: string): string {
  const m = s.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/)
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3]
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  }
  const iso = s.match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/)
  return iso ? `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}` : s.trim()
}

const DATE = String.raw`(\d{1,4}[./-]\d{1,2}[./-]\d{1,4})`
const RULES: [keyof Parsed, RegExp, ((v: string) => string)?][] = [
  ['batch_id', /(?:lot|batch|लॉट|बॅच|बैच)\s*(?:no\.?|number|#|क्र\.?|संख्या|नं\.?)?\s*[:\-]?\s*([A-Z0-9][A-Z0-9\-/]{2,})/i, (v) => v.toUpperCase()],
  ['pack_date', new RegExp(String.raw`(?:date\s*of\s*pack(?:ing|ed)?|pack(?:ing|ed)?\s*date|pkd|d\.?o\.?p|test(?:ing)?\s*date|पॅकिंग|पैकिंग)[^0-9]{0,20}` + DATE, 'i'), normDate],
  ['expiry_date', new RegExp(String.raw`(?:valid\s*(?:up\s*to|upto|till)|expiry|exp\.?|best\s*before|use\s*before|वैध)[^0-9]{0,20}` + DATE, 'i'), normDate],
  ['variety', /(?:variety|hybrid\s*name|वाण|किस्म)\s*[:\-]\s*(.+)/i],
  ['crop', /(?:crop|पीक|फसल)\s*[:\-]\s*(.+)/i],
  ['company', /(?:marketed\s*by|manufactured\s*by|mfd\.?\s*by|produced\s*by|company)\s*[:\-]?\s*(.+)/i],
  ['quantity', /(?:net\s*(?:qty|quantity|wt|weight|content)\.?|निव्वळ|शुद्ध)\s*[:\-]?\s*([\d.]+\s*(?:g|gm|gms|kg|grams?))/i],
  ['price', /(?:m\.?r\.?p\.?|price|किंमत|मूल्य)[^0-9]{0,15}([\d,]+(?:\.\d+)?)/i, (v) => v.replace(/,/g, '')],
]

export function parsePacket(text: string): Parsed {
  const out: Parsed = {}
  for (const [field, re, fix] of RULES) {
    const m = text.match(re)
    if (m) out[field] = (fix ? fix(m[1]) : m[1]).trim()
  }
  if (!out.company) {
    // Fallback: first line that looks like a company name.
    const line = text.split('\n').find((l) => /(pvt|ltd|limited|seeds|agro|llp)/i.test(l))
    if (line) out.company = line.trim()
  }
  if (out.crop && !out.product) out.product = out.crop
  return out
}
