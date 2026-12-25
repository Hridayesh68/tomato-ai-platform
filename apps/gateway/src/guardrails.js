import Ajv from 'ajv';

const ajv = new Ajv({ allErrors: true, strict: false });

// Convert Devanagari digits ०-९ to ASCII 0-9 for Hindi PII detection (Bonus)
const DEVANAGARI_DIGITS = { '०': '0', '१': '1', '२': '2', '३': '3', '४': '4', '५': '5', '६': '6', '७': '7', '८': '8', '९': '9' };
function normalizeHindiDigits(text) {
  return text.replace(/[०-९]/g, (d) => DEVANAGARI_DIGITS[d] || d);
}

const PII_PATTERNS = [
  // Email
  { name: 'EMAIL', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' },
  // PAN (5 letters, 4 digits, 1 letter)
  { name: 'PAN', regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, replacement: '[REDACTED_PAN]' },
  // Aadhaar (12 digits, optional spaces/hyphens)
  { name: 'AADHAAR', regex: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, replacement: '[REDACTED_AADHAAR]' },
  // Indian Phone (+91 / 0 prefix optional, 10 digits starting with 6-9)
  { name: 'PHONE', regex: /(?:\+91[\s-]?|0)?\b[6-9]\d{9}\b/g, replacement: '[REDACTED_PHONE]' },
  // Hindi PII contextual patterns (Bonus: फोन / मोबाइल / आधार / पैन followed by digits)
  { name: 'HINDI_PII', regex: /(?:फोन|मोबाइल|आधार|पैन)\s*(?:नंबर|संख्या|नं\.?)?\s*[:\-]?\s*[A-Za-z0-9०-९\s-]{8,16}/g, replacement: '[REDACTED_HINDI_PII]' },
];

export function redactPII(text) {
  if (typeof text !== 'string' || !text) return { text, redacted: false, types: [] };
  let out = normalizeHindiDigits(text);
  let redacted = false;
  const types = new Set();

  for (const p of PII_PATTERNS) {
    if (p.regex.test(out)) {
      redacted = true;
      types.add(p.name);
      out = out.replace(p.regex, p.replacement);
    }
    p.regex.lastIndex = 0;
  }
  return { text: out, redacted, types: Array.from(types) };
}

export function redactMessages(messages = []) {
  let anyRedacted = false;
  const allTypes = new Set();
  const sanitized = messages.map((m) => {
    if (typeof m.content === 'string') {
      const res = redactPII(m.content);
      if (res.redacted) {
        anyRedacted = true;
        res.types.forEach((t) => allTypes.add(t));
      }
      return { ...m, content: res.text };
    }
    return m;
  });
  return { messages: sanitized, redacted: anyRedacted, types: Array.from(allTypes) };
}

export function checkBlockedTopics(messages = [], blockedTopics = []) {
  if (!Array.isArray(blockedTopics) || blockedTopics.length === 0) return { blocked: false };
  const combined = messages
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n')
    .toLowerCase();

  for (const topic of blockedTopics) {
    const clean = String(topic).trim().toLowerCase();
    if (!clean) continue;
    const normalized = clean.replace(/[_-]+/g, ' ');
    if (combined.includes(clean) || combined.includes(normalized)) {
      return { blocked: true, topic };
    }
  }
  return { blocked: false };
}

export function extractJsonSchema(body) {
  if (body?.response_format?.type === 'json_schema' && body.response_format.json_schema?.schema) {
    return body.response_format.json_schema.schema;
  }
  if (body?.json_schema) return body.json_schema;
  return null;
}

export function validateJsonOutput(content, schema) {
  if (!schema) return { valid: true };
  try {
    const stripped = String(content || '')
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed = JSON.parse(stripped);
    const validate = ajv.compile(schema);
    const ok = validate(parsed);
    if (!ok) {
      return { valid: false, error: ajv.errorsText(validate.errors) };
    }
    return { valid: true, parsed };
  } catch (err) {
    return { valid: false, error: `Invalid JSON: ${err.message}` };
  }
}
