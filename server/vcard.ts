/**
 * vCard (.vcf) parser — zero dependencies.
 *
 * Handles what iOS/macOS/Google export in practice: vCard 2.1 / 3.0 / 4.0,
 * line folding, escaped values, typed multi-value TEL/EMAIL/URL/ADR,
 * base64 photos, BDAY in several formats, CATEGORIES, X-SOCIALPROFILE.
 * Tolerant by design: unknown properties are ignored, malformed cards are
 * reported, never thrown across a whole file.
 */

export interface ParsedCard {
  firstName: string;
  lastName: string;
  birthday: string | null;          // YYYY-MM-DD
  photo: string | null;             // data URL
  notes: string;                    // NOTE + ORG/TITLE/ADR folded in, CSV-import convention
  connectionTags: string[];
  industryTags: string[];
  contactMethods: { type: string; value: string }[];
}

export interface ParseVcfResult {
  cards: ParsedCard[];              // successfully parsed, in file order
  errors: string[];                 // one entry per skipped card
}

// ── Low-level line handling ──────────────────────────────────────────────────

/** Unfold RFC 6350 folded lines (CRLF/LF followed by space or tab).
 *  Also joins quoted-printable soft breaks ('=' at end of line), which old
 *  Apple exports use inside ENCODING=QUOTED-PRINTABLE properties. */
function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const last = lines[lines.length - 1];
    if (
      lines.length > 0 &&
      last.endsWith("=") &&
      /quoted-printable/i.test(last.split(":")[0] ?? "")
    ) {
      // QP soft break (takes precedence over WSP folding): the '=' explicitly
      // means "no newline here", so join raw onto last — a leading space on
      // the continuation is literal content.
      lines[lines.length - 1] = last.slice(0, -1) + raw;
    } else if ((raw.startsWith(" ") || raw.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] = last + raw.slice(1);
    } else {
      lines.push(raw);
    }
  }
  return lines;
}

/** Decode quoted-printable segments (old vCard 2.1 exports use it for non-ASCII). */
function decodeQuotedPrintable(s: string): string {
  // UTF-8 chars encode as runs of =XX bytes — decode each run as one group.
  return s.replace(/(?:=[0-9A-F]{2})+/gi, (m) => {
    try { return Buffer.from(m.replace(/=/g, ""), "hex").toString("utf8"); } catch { return m; }
  });
}

/** Unescape a vCard value: \n \N → newline, \\ \, \; → literal chars. */
function unescapeValue(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      const n = s[i + 1];
      if (n === "n" || n === "N") { out += "\n"; i++; }
      else if (n === "\\" || n === "," || n === ";") { out += n; i++; }
      else { out += c; }
    } else {
      out += c;
    }
  }
  return out;
}

/** Split on a separator that is not backslash-escaped. */
function splitUnescaped(s: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) { cur += s[i] + s[i + 1]; i++; }
    else if (s[i] === sep) { parts.push(cur); cur = ""; }
    else { cur += s[i]; }
  }
  parts.push(cur);
  return parts.map(unescapeValue);
}

interface VProp {
  name: string;
  params: string[];                 // raw param tokens, e.g. "TYPE=CELL", "JPEG"
  value: string;                    // unescaped but NOT split into components
}

/**
 * Parse one property line: [group.]NAME[;PARAM=VAL;PARAM]:value
 * Params may be quoted, so the colon/semicolon scan is quote-aware.
 */
function parseProperty(line: string): VProp | null {
  let inQuote = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) { colonIdx = i; break; }
  }
  if (colonIdx < 0) return null;

  const head = line.slice(0, colonIdx);
  let value = line.slice(colonIdx + 1);

  // Quote-aware split on ';' for the header segment
  const segs: string[] = [];
  let cur = "";
  inQuote = false;
  for (const c of head) {
    if (c === '"') { inQuote = !inQuote; continue; }
    if (c === ";" && !inQuote) { segs.push(cur); cur = ""; }
    else cur += c;
  }
  segs.push(cur);

  const fullName = (segs.shift() ?? "").trim();
  const name = fullName.includes(".") ? fullName.slice(fullName.indexOf(".") + 1) : fullName;
  if (!name) return null;

  const params = segs.map(s => s.trim()).filter(Boolean);

  // vCard 2.1 quoted-printable marker often rides at the end of the value
  // (e.g. "NOTE;ENCODING=QUOTED-PRINTABLE:hello=\r\n world") — soft breaks are
  // already handled by folding; decode hex sequences now.
  const isQP = params.some(p => /quoted-printable/i.test(p));
  if (isQP) value = decodeQuotedPrintable(value);

  return { name: name.toUpperCase(), params, value: unescapeValue(value) };
}

// ── Value helpers ────────────────────────────────────────────────────────────

/** Normalise a BDAY value to YYYY-MM-DD or null. Accepts 1990-01-05, 19900105, 1990-01-05T… */
export function normaliseBirthday(raw: string): string | null {
  const m = raw.trim().match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  const month = parseInt(mo), day = parseInt(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${y}-${mo}-${d}`;
}

/** Build a data URL from a PHOTO value, honouring common parameter combos. */
function photoToDataUrl(value: string, params: string[]): string | null {
  const v = value.replace(/\s+/g, "");
  if (v.startsWith("data:")) return v;                        // vCard 4.0 style
  if (!v) return null;
  // Guess mime from TYPE param (JPEG / PNG / GIF …), default jpeg (iOS default)
  const typeParam = params.find(p => /^type=/i.test(p) && !/home|work|cell|pref|voice/i.test(p));
  let mime = "image/jpeg";
  const t = typeParam?.split("=", 2)[1]?.replace(/"/g, "").toLowerCase();
  if (t === "png") mime = "image/png";
  else if (t === "gif") mime = "image/gif";
  else if (t === "bmp") mime = "image/bmp";
  else if (t === "webp") mime = "image/webp";
  return `data:${mime};base64,${v}`;
}

/** Map a URL to a canonical social method type, or "website" if unknown. */
function classifyUrl(url: string): string {
  const u = url.toLowerCase();
  if (/instagram\.com/.test(u)) return "instagram";
  if (/linkedin\.com/.test(u)) return "linkedin";
  if (/twitter\.com|(?:^|\.|\/\/)x\.com/.test(u)) return "twitter";
  if (/facebook\.com|fb\.com/.test(u)) return "facebook";
  if (/wa\.me|whatsapp\.com/.test(u)) return "whatsapp";
  if (/t\.me|telegram\.me/.test(u)) return "telegram";
  return "website";
}

// ── Card assembly ────────────────────────────────────────────────────────────

function buildCard(props: VProp[], cardIndex: number, out: ParseVcfResult): void {
  // Group properties by name, preserving order
  const byName = new Map<string, VProp[]>();
  for (const p of props) {
    const arr = byName.get(p.name) ?? [];
    arr.push(p);
    byName.set(p.name, arr);
  }
  const first = (n: string) => byName.get(n)?.[0]?.value ?? null;
  const all = (n: string) => byName.get(n) ?? [];

  // ── Names: prefer FN, fall back to N components (N:Last;First;Middle;…)
  const fn = first("FN");
  const nProp = first("N");
  let firstName = "";
  let lastName = "";
  if (fn) {
    const parts = fn.trim().split(/\s+/);
    if (parts.length === 1) firstName = parts[0];
    else { firstName = parts.slice(0, -1).join(" "); lastName = parts[parts.length - 1]; }
  } else if (nProp) {
    const comps = splitUnescaped(nProp, ";");
    lastName = comps[0]?.trim() ?? "";
    firstName = comps[1]?.trim() ?? "";
    if (!firstName && !lastName) {
      // Some exporters put the whole name in the third slot or use NICKNAME
      firstName = comps[3]?.trim() ?? "";
    }
  }
  if (!firstName && !lastName) {
    const nick = first("NICKNAME");
    if (nick) firstName = nick.trim();
  }
  if (!firstName && !lastName) {
    out.errors.push(`Card ${cardIndex + 1}: no name found, skipped`);
    return;
  }

  // ── Birthday
  let birthday: string | null = null;
  for (const p of all("BDAY")) {
    const d = normaliseBirthday(p.value);
    if (d) { birthday = d; break; }
  }

  // ── Photo (first parsable one)
  let photo: string | null = null;
  for (const p of all("PHOTO")) {
    const url = photoToDataUrl(p.value, p.params);
    if (url) { photo = url; break; }
  }

  // ── Contact methods — TEL / EMAIL / URL / X-SOCIALPROFILE, all kept
  const contactMethods: { type: string; value: string }[] = [];
  const seen = new Set<string>();

  // Order TELs: cell/iphone first, then main, then the rest
  const tels = all("TEL").map((p, i) => ({ p, i }));
  tels.sort((a, b) => {
    const rank = (pr: VProp) => {
      const types = pr.params.join("|").toLowerCase();
      if (/cell|iphone|mobile/.test(types)) return 0;
      if (/main|pref/.test(types)) return 1;
      return 2;
    };
    return rank(a.p) - rank(b.p) || a.i - b.i;
  });
  for (const { p } of tels) {
    const v = p.value.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    contactMethods.push({ type: "phone", value: v });
  }
  for (const p of all("EMAIL")) {
    const v = p.value.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    contactMethods.push({ type: "email", value: v });
  }
  for (const p of all("URL")) {
    const v = p.value.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    contactMethods.push({ type: classifyUrl(v), value: v });
  }
  // iOS exports social accounts as X-SOCIALPROFILE;TYPE=instagram:<url>
  for (const p of all("X-SOCIALPROFILE")) {
    const typeParam = p.params.find(pr => /^type=/i.test(pr));
    const t = typeParam?.split("=", 2)[1]?.replace(/"/g, "").toLowerCase() ?? "";
    const known = ["instagram", "linkedin", "twitter", "facebook", "whatsapp", "telegram"];
    const type = known.includes(t) ? t : classifyUrl(p.value);
    let v = p.value.trim();
    // iOS sometimes stores "profile:user" instead of a URL
    if (!/^https?:\/\//i.test(v) && !v.startsWith("@") && /^profile:/i.test(v)) {
      v = v.slice("profile:".length);
    }
    if (!v || seen.has(v)) continue;
    seen.add(v);
    contactMethods.push({ type, value: v });
  }

  // ── Notes: NOTE plus ORG/TITLE/ADR folded in (matches CSV import convention)
  const notesParts: string[] = [];
  for (const p of all("NOTE")) {
    const v = p.value.trim();
    if (v) notesParts.push(v);
  }
  const org = first("ORG");
  if (org) {
    const comps = splitUnescaped(org, ";").map(c => c.trim()).filter(Boolean);
    if (comps.length > 0) notesParts.push(`Company: ${comps[0]}`);
  }
  const title = first("TITLE");
  if (title) notesParts.push(`Job Title: ${title.trim()}`);
  for (const p of all("ADR")) {
    const comps = splitUnescaped(p.value, ";").map(c => c.trim()).filter(Boolean);
    if (comps.length > 0) notesParts.push(`Address: ${comps.join(", ")}`);
  }

  // ── Tags: CATEGORIES ("a,b,c" or "a;b") → connection tags
  const connectionTags: string[] = [];
  for (const p of all("CATEGORIES")) {
    for (const c of splitUnescaped(p.value.replace(/;/g, ","), ",")) {
      const t = c.trim();
      if (t && !connectionTags.includes(t)) connectionTags.push(t);
    }
  }

  out.cards.push({
    firstName,
    lastName,
    birthday,
    photo,
    notes: notesParts.join("\n"),
    connectionTags,
    industryTags: [],
    contactMethods,
  });
}

// ── Public API ───────────────────────────────────────────────────────────────

export function parseVcf(text: string): ParseVcfResult {
  const result: ParseVcfResult = { cards: [], errors: [] };

  const lines = unfold(text).map(l => l.trimEnd());

  // Slice into BEGIN:VCARD … END:VCARD blocks (tolerate stray text around them)
  const blocks: VProp[][] = [];
  let current: VProp[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^BEGIN:VCARD$/i.test(trimmed)) {
      if (current) result.errors.push(`Nested BEGIN:VCARD without END — previous card skipped`);
      current = [];
    } else if (/^END:VCARD$/i.test(trimmed)) {
      if (current) { blocks.push(current); current = null; }
    } else if (current) {
      const prop = parseProperty(trimmed);
      if (prop) current.push(prop);
      else if (trimmed && !trimmed.startsWith("#")) {
        // Malformed line inside a card — keep the card alive, drop the line
      }
    }
  }
  if (current) {
    blocks.push(current); // unterminated card: use what we have
  }

  blocks.forEach((props, i) => buildCard(props, i, result));
  return result;
}
