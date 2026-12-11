/**
 * Visiting cards → lead fields. Two inputs:
 *  - a QR code on the card (vCard or MeCard): exact, used whenever present;
 *  - the card's printed text, read on the phone by ML Kit: best guess, which
 *    the salesperson checks before saving.
 * Pure functions, no React Native imports, so they can be tested anywhere.
 */
export interface CardFields {
  name?: string;
  phones: string[];          // mobiles first, then landlines; +91… where Indian
  email?: string;
  company?: string;
  designation?: string;
  website?: string;
  address?: string;
  city?: string;
}

/** One printed line, with its height on the photo when known (bigger text is
 *  more often the person's or company's name). */
export interface CardLine { text: string; height?: number }

const CITIES = ['New Delhi', 'Delhi', 'Noida', 'Greater Noida', 'Ghaziabad', 'Gurugram', 'Gurgaon', 'Faridabad', 'Mumbai', 'Navi Mumbai', 'Thane', 'Pune',
  'Bengaluru', 'Bangalore', 'Hyderabad', 'Secunderabad', 'Chennai', 'Kolkata', 'Ahmedabad', 'Gandhinagar', 'Surat', 'Vadodara', 'Jaipur', 'Lucknow',
  'Chandigarh', 'Mohali', 'Panchkula', 'Indore', 'Bhopal', 'Nagpur', 'Nashik', 'Kochi', 'Cochin', 'Thiruvananthapuram', 'Coimbatore', 'Mysuru', 'Mysore',
  'Visakhapatnam', 'Vijayawada', 'Bhubaneswar', 'Patna', 'Ranchi', 'Dehradun', 'Goa', 'Panaji', 'Ludhiana', 'Amritsar', 'Kanpur', 'Agra', 'Varanasi',
  'Raipur', 'Guwahati', 'Mangaluru', 'Mangalore', 'Dubai', 'Abu Dhabi', 'Sharjah', 'Singapore', 'London'];

const DESIGNATION = /\b(director|managing director|md|ceo|cfo|coo|cto|founder|co-?founder|partner|proprietor|owner|chairman|president|vice president|vp|avp|head|manager|mgr|executive|exec|officer|consultant|advisor|adviser|associate|engineer|architect|designer|agent|broker|sales|marketing|business development|bd|relationship|lead|specialist|coordinator|supervisor|analyst|accountant|secretary|assistant|representative|counsellor|counselor|principal|trainee|intern|gm|agm|dgm)\b/i;
const COMPANY = /\b(pvt\.?|private|ltd\.?|limited|llp|inc\.?|corp\.?|corporation|co\.|company|group|realty|realtors?|builders?|developers?|developments?|infra(?:structure)?|infratech|properties|property|estates?|constructions?|construct|homes|housing|buildcon|buildwell|projects|ventures|enterprises|associates|solutions|services|consultants|international|industries|technologies|tech|global|holdings|habitat|spaces|land|hospitality|hotels?|exports|traders|trading)\b/i;
const ADDRESS = /\b(road|rd\.?|street|st\.|marg|lane|ln\.?|nagar|sector|sec\.?|phase|block|plot|floor|flr|tower|wing|building|bldg|complex|plaza|mall|park|chowk|near|opp\.?|opposite|behind|colony|enclave|vihar|extension|extn|apartments?|society|layout|cross|main|stage|india|district|dist\.?|tehsil|taluka|po\b|p\.o\.|ps\b|highway|bypass|gali|bazar|bazaar|market|office no|shop no|unit|suite)\b/i;
const PINCODE = /\b[1-9]\d{2}\s?\d{3}\b/;
const LABEL = /^\s*(?:mob(?:ile)?|cell|m|ph(?:one)?|tel(?:ephone)?|t|off(?:ice)?|o|res|r|fax|f|whats\s?app|wa|e-?mail|email|e|mail|web(?:site)?|w|url|add(?:ress)?|a|regd?\.?\s*off(?:ice)?|corp\.?\s*off(?:ice)?|head\s*off(?:ice)?|site\s*off(?:ice)?)\s*(?:no\.?)?\s*[:.\-–]\s*/i;
const EMAIL = /[a-z0-9._%+-]+\s?@\s?[a-z0-9.-]+\.[a-z]{2,}/i;
const WEBSITE = /\b(?:https?:\/\/)?(?:www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|in|co\.in|net|org|co|io|biz|info|realty|homes|properties|estate|ae|uk)\b(?:\/\S*)?/i;

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const letters = (s: string) => (s.match(/[a-z]/gi) ?? []).length;

/** Every phone number in a piece of text, normalised. Pincodes, GSTINs and
 *  dates are left alone because they are too short or contain letters. */
export function findPhones(text: string): { mobile: string[]; landline: string[] } {
  const mobile: string[] = [], landline: string[] = [];
  const runs = text.match(/\+?\(?\d[\d\s\-().]{6,}\d/g) ?? [];
  for (const run of runs) {
    let d = run.replace(/\D/g, '');
    const chunks: string[] = [];
    // "98100 12345 98110 54321" read as one run: split it back into numbers.
    while (d.length > 13) {
      const m = d.match(/^(?:91)?[6-9]\d{9}/) ?? d.match(/^0\d{10}/);
      if (!m) break;
      chunks.push(m[0]); d = d.slice(m[0].length);
    }
    chunks.push(d);
    for (const c of chunks) {
      if (/^(?:91)?[6-9]\d{9}$/.test(c)) mobile.push(`+91${c.slice(-10)}`);
      else if (/^0[6-9]\d{9}$/.test(c)) mobile.push(`+91${c.slice(1)}`);
      else if (/^0\d{9,10}$/.test(c)) landline.push(c);                         // 011-4567 8900, 0120 456 7890
      else if (/^91[1-5]\d{8,9}$/.test(c) && run.trim().startsWith('+')) landline.push(`+${c}`);
      else if (run.trim().startsWith('+') && c.length >= 9 && c.length <= 13 && !c.startsWith('91')) mobile.push(`+${c}`);   // +971 50…, other countries
    }
  }
  const uniq = (a: string[]) => [...new Set(a)];
  return { mobile: uniq(mobile), landline: uniq(landline) };
}

/** QR codes printed on cards: vCard (BEGIN:VCARD) or MeCard (MECARD:). */
export function parseCardQr(data: string): CardFields | null {
  const t = data.trim();
  if (/^BEGIN:VCARD/i.test(t)) {
    const lines = t.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const f: CardFields = { phones: [] };
    const val = (l: string) => l.slice(l.indexOf(':') + 1).trim().replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/gi, ', ');
    let n: string | undefined;
    const tel: string[] = [];
    for (const l of lines) {
      const key = l.slice(0, l.indexOf(':')).split(';')[0].toUpperCase().replace(/^ITEM\d+\./, '');
      const v = val(l);
      if (!v) continue;
      if (key === 'FN') f.name = squash(v);
      else if (key === 'N') n = v.split(';').slice(0, 2).reverse().filter(Boolean).join(' ');
      else if (key === 'TEL') tel.push(v);
      else if (key === 'EMAIL') f.email ??= v.toLowerCase();
      else if (key === 'ORG') f.company = squash(v.split(';').filter(Boolean).join(', '));
      else if (key === 'TITLE') f.designation = squash(v);
      else if (key === 'URL') f.website ??= v;
      else if (key === 'ADR') { const p = v.split(';').map(x => x.trim()).filter(Boolean); f.address = p.join(', '); f.city ??= v.split(';')[3]?.trim() || undefined; }
    }
    f.name ??= n && squash(n);
    const ph = findPhones(tel.join(' / '));
    f.phones = [...ph.mobile, ...ph.landline];
    return f;
  }
  if (/^MECARD:/i.test(t)) {
    const f: CardFields = { phones: [] };
    const tel: string[] = [];
    for (const part of t.slice(7).split(/(?<!\\);/)) {
      const i = part.indexOf(':'); if (i < 0) continue;
      const k = part.slice(0, i).toUpperCase(), v = part.slice(i + 1).replace(/\\([;:,])/g, '$1').trim();
      if (!v) continue;
      if (k === 'N') f.name = squash(v.includes(',') ? v.split(',').reverse().join(' ') : v);
      else if (k === 'TEL') tel.push(v);
      else if (k === 'EMAIL') f.email ??= v.toLowerCase();
      else if (k === 'ORG') f.company = v;
      else if (k === 'URL') f.website ??= v;
      else if (k === 'ADR') f.address = v;
    }
    const ph = findPhones(tel.join(' / '));
    f.phones = [...ph.mobile, ...ph.landline];
    return f;
  }
  return null;
}

/** Printed card text → fields. Lines come from ML Kit in reading order. */
export function parseCardText(input: CardLine[] | string): CardFields {
  const raw: CardLine[] = typeof input === 'string' ? input.split(/\r?\n/).map(text => ({ text })) : input;
  // "Rahul Sharma | Sales Manager" and "M: 98… • E: a@b.in" are several facts on one line.
  const lines: CardLine[] = [];
  for (const l of raw) for (const part of l.text.split(/\s*[|•·]\s*/)) if (squash(part)) lines.push({ text: squash(part), height: l.height });

  const f: CardFields = { phones: [] };
  const used = new Set<number>();
  const all = lines.map(l => l.text).join('\n');

  const em = all.match(EMAIL);
  if (em) f.email = em[0].replace(/\s/g, '').toLowerCase();
  const ph = findPhones(lines.filter(l => !EMAIL.test(l.text)).map(l => l.text.replace(LABEL, '')).join('\n'));
  f.phones = [...ph.mobile, ...ph.landline];
  for (const l of lines) {
    const w = l.text.replace(EMAIL, ' ').match(WEBSITE);
    if (w && !/@/.test(w[0])) { f.website = w[0].replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase(); break; }
  }

  lines.forEach((l, i) => {
    const t = l.text.replace(LABEL, '');
    const digits = (t.match(/\d/g) ?? []).length;
    if (EMAIL.test(t) || (WEBSITE.test(t) && letters(t.replace(WEBSITE, '')) < 3) || (digits >= 7 && letters(t) < 6 && !PINCODE.test(t))) used.add(i);
  });

  // Address: lines with address words or a pincode, kept together in order.
  const addr: number[] = [];
  lines.forEach((l, i) => {
    if (used.has(i)) return;
    const t = l.text.replace(LABEL, '');
    if (PINCODE.test(t) || (ADDRESS.test(t) && (/\d/.test(t) || t.split(' ').length >= 3) && !DESIGNATION.test(t))) addr.push(i);
  });
  if (addr.length) {
    f.address = addr.map(i => lines[i].text.replace(LABEL, '')).join(', ').replace(/,\s*,/g, ',');
    addr.forEach(i => used.add(i));
  }
  const cityHay = [f.address ?? '', ...lines.map(l => l.text)].join(' ');
  f.city = CITIES.find(c => new RegExp(`\\b${c.replace(/ /g, '\\s+')}\\b`, 'i').test(cityHay));

  // Designation, then company, from what's left.
  const isDesig = (t: string) => DESIGNATION.test(t) && t.split(' ').length <= 6 && !COMPANY.test(t.replace(/\b(sales|marketing|business development)\b/gi, ''));
  // "Neha Gupta, Director" on one line: split it before looking for a title line.
  lines.forEach((l, i) => {
    if (used.has(i)) return;
    const m = l.text.match(/^([A-Za-z.\s]{3,40}),\s*(.+)$/);
    if (m && isDesig(m[2]) && !DESIGNATION.test(m[1]) && !COMPANY.test(m[1])) { f.designation ??= squash(m[2]); lines[i] = { ...l, text: squash(m[1]) }; }
  });
  const di = f.designation ? -1 : lines.findIndex((l, i) => !used.has(i) && isDesig(l.text));
  if (di >= 0) { f.designation = lines[di].text; used.add(di); }
  const domain = (f.website ?? f.email?.split('@')[1] ?? '').replace(/^www\./, '').split('.')[0].toLowerCase();
  const generic = ['gmail', 'yahoo', 'hotmail', 'outlook', 'rediffmail', 'icloud', 'live', 'ymail', 'aol', 'proton', 'protonmail', 'zoho'];
  const ci = lines.findIndex((l, i) => !used.has(i) && COMPANY.test(l.text) && !isDesig(l.text));
  if (ci >= 0) { f.company = lines[ci].text; used.add(ci); }
  else if (domain && !generic.includes(domain)) {
    const di2 = lines.findIndex((l, i) => !used.has(i) && l.text.toLowerCase().replace(/[^a-z]/g, '').includes(domain.replace(/[^a-z]/g, '')) && domain.length >= 4);
    if (di2 >= 0) { f.company = lines[di2].text; used.add(di2); }
  }

  // Name: a short line of letters only, preferring big text, the line next to
  // the designation, and words that also appear in the email address.
  const local = (f.email?.split('@')[0] ?? '').toLowerCase().replace(/[^a-z]/g, ' ');
  const heights = lines.map(l => l.height ?? 0).filter(Boolean).sort((a, b) => b - a);
  const best = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l, i }) => !used.has(i) && /^[A-Za-z][A-Za-z.' -]{1,40}$/.test(l.text) && l.text.split(/\s+/).length >= 1 && l.text.split(/\s+/).length <= 4
      && !COMPANY.test(l.text) && !DESIGNATION.test(l.text) && !ADDRESS.test(l.text) && letters(l.text) >= 3 && !CITIES.some(c => c.toLowerCase() === l.text.toLowerCase()))
    .map(({ l, i }) => {
      const words = l.text.replace(/^(mr|mrs|ms|dr|er|ca|adv|prof)\.?\s+/i, '').split(/\s+/);
      let score = words.length >= 2 ? 3 : 0;
      if (words.every(w => /^[A-Z][a-z'.-]+$|^[A-Z]{2,}$|^[A-Z]\.?$/.test(w))) score += 2;
      if (di >= 0 && Math.abs(i - di) === 1) score += 3;
      if (local && words.some(w => w.length >= 3 && local.includes(w.toLowerCase()))) score += 4;
      if (l.height && heights.length) score += l.height >= heights[0] * 0.95 ? 1 : l.height >= heights[Math.min(1, heights.length - 1)] * 0.95 ? 2 : 0;
      if (domain && l.text.toLowerCase().replace(/[^a-z]/g, '').includes(domain)) score -= 6;   // that's the brand, not the person
      return { text: l.text, score };
    })
    .sort((a, b) => b.score - a.score)[0];
  if (best && best.score >= 2) f.name = best.text.replace(/\s+/g, ' ');

  return f;
}

/** "85L", "85 lakh", "1.2 Cr", "8500000" → rupees. */
export function parseBudget(s: string): number | undefined {
  const t = s.trim().toLowerCase().replace(/[₹,\s]/g, '').replace(/rs\.?/, '');
  if (!t) return undefined;
  const m = t.match(/^(\d+(?:\.\d+)?)(cr|crore|crores|l|lac|lacs|lakh|lakhs|k)?$/);
  if (!m) return undefined;
  const n = parseFloat(m[1]), u = m[2] ?? '';
  const v = u.startsWith('c') ? n * 1e7 : u.startsWith('l') ? n * 1e5 : u === 'k' ? n * 1e3 : n;
  return Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}
