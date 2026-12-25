#!/usr/bin/env node
// Open jobs import: collects live India jobs that companies publish on public job boards and writes a compact
// snapshot the static site reads. No dependencies (Node 20+), so the same file runs here and in the public
// site's scheduled GitHub Action.
//
//   node scripts/feeds/import-jobs.mjs [outDir=public/open-jobs] [sources=scripts/feeds/sources.json]
//
// Sources, all read-only and published by the companies for anyone to share:
//   Greenhouse, Lever, Ashby and SmartRecruiters public job-board APIs (no key).
//   Adzuna (ADZUNA_APP_ID + ADZUNA_APP_KEY) and Jooble (JOOBLE_KEY): licensed aggregator APIs, used only when
//   their keys are set as environment variables (GitHub Actions secrets). Keys never go into the site.
// Every job keeps a link back to the original posting; candidates apply there. Nothing about any person is
// collected: job posts only.
//
// Output: <outDir>/index.json  (list fields for search and matching)
//         <outDir>/d/<n>.json   (descriptions, 32 shards so a job page loads ~1/32 of the text)

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SHARDS = 96; // small description files, so a job page loads quickly on a phone
const UA = 'CollarShiftJobImport/1.0 (+https://adubaynlight.github.io/collar-shift-demo/)';
const MAX_DESC = 9000;

// ------------------------------------------------------------------ text helpers (exported for tests)

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', bull: '•' };
export function decodeEntities(s = '') {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return ENT[e.toLowerCase()] ?? m;
  });
}

/** HTML (possibly entity-escaped, as Greenhouse sends it) to plain text with paragraph breaks and bullets. */
export function htmlToText(html = '') {
  let s = html.includes('&lt;') ? decodeEntities(html) : html;
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<li[^>]*>/gi, '\n• ').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|ul|ol|li|tr|section)>/gi, '\n').replace(/<[^>]+>/g, '');
  return decodeEntities(s).replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const IN_PLACES = ['india', 'bengaluru', 'bangalore', 'mumbai', 'navi mumbai', 'thane', 'pune', 'delhi', 'new delhi', 'gurgaon', 'gurugram', 'noida', 'greater noida', 'ghaziabad', 'faridabad', 'hyderabad', 'secunderabad', 'chennai', 'kolkata', 'ahmedabad', 'gandhinagar', 'vadodara', 'surat', 'jaipur', 'lucknow', 'kanpur', 'indore', 'bhopal', 'nagpur', 'nashik', 'aurangabad', 'kochi', 'cochin', 'thiruvananthapuram', 'trivandrum', 'coimbatore', 'madurai', 'mysuru', 'mysore', 'mangaluru', 'mangalore', 'hubli', 'belagavi', 'chandigarh', 'mohali', 'ludhiana', 'amritsar', 'dehradun', 'bhubaneswar', 'visakhapatnam', 'vizag', 'vijayawada', 'guwahati', 'patna', 'ranchi', 'raipur', 'goa', 'panaji', 'sriperumbudur', 'hosur', 'chakan', 'manesar', 'bawal', 'nashik'];
const IN_RE = new RegExp(`\\b(${IN_PLACES.map((p) => p.replace(/ /g, '\\s+')).join('|')})\\b`, 'i');
export const isIndia = (...parts) => parts.some((p) => p && IN_RE.test(String(p)));

/** Minimum and maximum years asked for, read from text such as "3-5 years of experience" or "minimum 2 yrs". */
export function parseExperience(text = '') {
  const t = text.replace(/\s+/g, ' ');
  const re = /(?:(minimum|min\.?|at least|over|more than)\s+(?:of\s+)?)?(\d{1,2})(?:\.\d)?\s*(\+|plus)?\s*(?:(?:-|–|to)\s*(\d{1,2})\s*\+?)?\s*(?:years?|yrs?)\b([^.;\n]{0,60})/gi;
  let best = null;
  for (const m of t.matchAll(re)) {
    const min = Number(m[2]); const max = m[4] ? Number(m[4]) : undefined;
    const tail = m[5].toLowerCase(); const head = t.slice(Math.max(0, m.index - 40), m.index).split(/[.;!?]\s/).pop().toLowerCase(); // same sentence only
    const about = /experien|exp\b|work|industry|relevant|hands-on|professional|background/.test(tail) || /experien|minimum|at least/.test(head) || m[1];
    if (!about || min > 25 || (max !== undefined && (max < min || max > 30))) continue;
    if (/(founded|old|history|since|ago|anniversary)/.test(tail + head)) continue;
    if (!best || min < best.min) best = { min, max };
  }
  return best ? { expMin: best.min * 12, expMax: best.max !== undefined ? best.max * 12 : undefined } : {};
}

/** Skills named in a job ad, from a fixed vocabulary covering IT and non-IT work. */
const SKILLS = [
  ['Java', /\bjava\b(?!script)/i], ['JavaScript', /\bjavascript\b|\bes6\b/i], ['TypeScript', /\btypescript\b/i], ['Python', /\bpython\b/i],
  ['Go', /\bgolang\b|\bgo \(golang\)/i], ['C++', /\bc\+\+/i], ['C#', /\bc#/i], ['.NET', /\.net\b/i], ['Kotlin', /\bkotlin\b/i], ['Swift', /\bswift\b(?! code)/i],
  ['Scala', /\bscala\b/i], ['Rust', /\brust\b(?! belt)/i], ['PHP', /\bphp\b/i], ['Ruby', /\bruby\b/i], ['SQL', /\bsql\b|\bmysql\b|\bpostgres/i],
  ['React', /\breact(?:\.js|js)?\b(?! to)/i], ['Angular', /\bangular\b/i], ['Node.js', /\bnode(?:\.js|js)\b/i], ['Spring', /\bspring boot\b|\bspring framework\b/i],
  ['Android', /\bandroid\b/i], ['iOS', /\bios\b/i], ['AWS', /\baws\b|amazon web services/i], ['Azure', /\bazure\b/i], ['GCP', /\bgcp\b|google cloud/i],
  ['Kubernetes', /\bkubernetes\b|\bk8s\b/i], ['Docker', /\bdocker\b/i], ['Terraform', /\bterraform\b/i], ['Linux', /\blinux\b|\bunix\b/i], ['CI/CD', /\bci\/cd\b|continuous integration/i],
  ['Kafka', /\bkafka\b/i], ['Spark', /\bspark\b/i], ['Airflow', /\bairflow\b/i], ['Snowflake', /\bsnowflake\b/i], ['Databricks', /\bdatabricks\b/i],
  ['Machine learning', /machine learning|\bml\b/i], ['Deep learning', /deep learning|pytorch|tensorflow/i], ['LLMs and GenAI', /\bllms?\b|generative ai|\bgenai\b/i], ['NLP', /\bnlp\b|natural language/i],
  ['Data analysis', /data analy|analytics/i], ['Statistics', /\bstatistic/i], ['Tableau', /\btableau\b/i], ['Power BI', /power ?bi\b/i], ['Excel', /\bexcel\b|spreadsheets?/i],
  ['Testing and QA', /\bqa\b|quality assurance|test automation|selenium|cypress|playwright/i], ['Cybersecurity', /cyber ?security|information security|\bsoc\b|\bsiem\b|vulnerabilit|penetration test|threat (detection|hunting)/i], ['Networking', /\bnetworking\b|tcp\/ip|routing and switching|\bccna\b/i],
  ['ServiceNow', /servicenow/i], ['ITIL', /\bitil\b/i], ['Troubleshooting', /troubleshoot/i], ['Salesforce', /salesforce/i], ['SAP', /\bsap\b/i],
  ['UX and UI design', /\bux\b|\bui\b|user experience|figma/i], ['Product management', /product manag|product owner|roadmap/i], ['Project management', /project manag|\bpmp\b|programme manag|program manag/i],
  ['Agile', /\bagile\b|\bscrum\b|kanban/i], ['Stakeholder management', /stakeholder/i],
  ['Accounting', /accounting|accounts payable|accounts receivable|general ledger|bookkeeping/i], ['Audit', /\baudit(or|ing|s)?\b/i], ['Taxation and GST', /\bgst\b|\btax(ation)?\b|\btds\b/i], ['Tally', /\btally\b/i],
  ['Financial reporting', /financial reporting|financial statements|\bifrs\b|\bgaap\b|\bind as\b/i], ['Reconciliation', /reconcil/i], ['Payroll', /payroll/i], ['FP&A', /fp&a|financial planning|budgeting|forecasting/i],
  ['Recruitment', /\brecruiter\b|talent acquisition|end-to-end recruitment|recruitment (cycle|life ?cycle|operations)|sourcing (candidates|profiles)/i], ['HR operations', /\bhr operations\b|hr generalist|employee relations|\bhrbp\b|hr business partner/i],
  ['Sales', /\bsales\b/i], ['B2B sales', /\bb2b\b|enterprise sales|key account/i], ['Negotiation', /negotiat/i], ['CRM', /\bcrm\b|hubspot/i], ['Business development', /business development/i],
  ['Marketing', /\bmarketing\b/i], ['SEO', /\bseo\b/i], ['Performance marketing', /performance marketing|paid (search|social)|google ads|meta ads/i], ['Content', /content (writing|strategy|marketing)|copywrit/i],
  ['Customer support', /customer (support|service|success)|helpdesk|help desk/i], ['Account management', /account manag/i], ['Communication', /communication skills|excellent communication|written and verbal/i],
  ['Supply chain', /supply chain/i], ['Procurement', /procurement|purchasing|sourcing of materials|vendor management/i], ['Logistics', /logistics|warehous|inventory/i],
  ['Manufacturing', /manufactur|production planning|shop floor/i], ['Quality', /quality (control|engineering|management)|\biso 9001\b|\bqms\b/i], ["Lean and Six Sigma", /\blean\b|six sigma|kaizen/i],
  ['AutoCAD', /autocad/i], ['SolidWorks', /solidworks/i], ['CATIA', /\bcatia\b/i], ['MATLAB', /matlab|simulink/i], ['Embedded systems', /embedded/i], ['AUTOSAR', /autosar/i], ['PLC and automation', /\bplc\b|\bscada\b/i],
  ['Mechanical engineering', /mechanical engineer/i], ['Electrical engineering', /electrical engineer/i], ['Electronics', /electronics/i],
  ['Clinical research', /clinical (research|trials?|operations)/i], ['Pharmacovigilance', /pharmacovigilance|drug safety/i], ['Regulatory affairs', /regulatory affairs|regulatory submissions/i],
  ['Legal', /legal counsel|contracts? (review|drafting|negotiation)|litigation|corporate law|\bllb\b/i],
];
/** Company boilerplate (equal opportunity, benefits, privacy, "about us") names skills the role does not need. */
const BOILERPLATE = /equal (employment )?opportunit|reasonable accommodation|accommodations?\b.*disabilit|privacy (notice|policy|statement)|we (offer|provide)\b.*benefit|our benefits|perks|\bbenefits\b|diversity|inclusion|background check|#li-|about (us|the company|the team)\b|who we are|our (mission|story|values)|recruitment (fraud|scam)|never ask.*(fee|payment)|e-?verify/i;
export function roleText(desc = '') {
  return desc.split(/\n{2,}/).filter((p) => !BOILERPLATE.test(p)).join('\n\n');
}
export function extractSkills(text = '', title = '') {
  const t = roleText(text);
  return SKILLS.filter(([, re]) => re.test(title)).concat(SKILLS.filter(([, re]) => !re.test(title) && re.test(t)))
    .map(([label]) => label).slice(0, 10);
}

export function employmentType(raw = '', title = '') {
  const r = raw.toLowerCase(), t = `${r} ${title.toLowerCase()}`;
  // Word boundaries: "Internal Audit Manager" is not an internship, and a "Consultant" title is not a contract.
  // Some boards tag senior roles as internships by mistake; the title wins.
  const senior = /\b(senior|sr|lead|principal|staff|manager|head|director|architect)\b/i.test(title) && !/\bintern(ship)?s?\b/i.test(title);
  if (!senior && /\bintern(ship)?s?\b/.test(t)) return 'Internship';
  if (/contract|temporary|fixed[- ]term|consult/.test(r) || /\b(contract|contractual|temporary|fixed[- ]term)\b/.test(t)) return 'Contract';
  if (/part[- ]time/.test(t)) return 'Part-time';
  return 'Full-time';
}

const shard = (id) => { let h = 0; for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % SHARDS; };
export { shard };

/** Internal codes some boards put in titles ("IN_RBIN_Senior Manager_Operations") made readable. */
export function cleanTitle(t = '') {
  return t.replace(/^(?:[A-Z]{2,6}_)+/, '').replace(/\s*_+\s*/g, ' – ').replace(/\s{2,}/g, ' ').trim();
}
/** "bengaluru, , India" to "Bengaluru, India". */
export function cleanLocation(l = '') {
  return l.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (x === x.toLowerCase() ? x.replace(/\b\w/g, (c) => c.toUpperCase()) : x)).join(', ');
}

/** Shared shape for every source; `desc` goes to the detail shards, everything else to the index. */
export function job(o) {
  const text = `${o.dept ?? ''}\n${o.desc ?? ''}`;
  const exp = o.expMin !== undefined ? { expMin: o.expMin, expMax: o.expMax } : parseExperience(roleText(o.desc ?? ''));
  return {
    id: o.id, title: cleanTitle(o.title), company: o.company, location: cleanLocation(o.location || 'India') || 'India', remote: !!o.remote,
    dept: o.dept || undefined, type: employmentType(o.type, o.title), level: o.level || undefined,
    posted: o.posted ? new Date(o.posted).toISOString().slice(0, 10) : undefined,
    url: o.url, applyUrl: o.applyUrl || o.url, pay: o.pay || undefined,
    src: o.src, via: o.via, skills: extractSkills(text, o.title), ...exp,
    desc: (o.desc ?? '').slice(0, MAX_DESC),
  };
}

// ------------------------------------------------------------------ source mappers (exported for tests)

export function fromGreenhouse(j, company, board) {
  const loc = j.location?.name ?? '';
  const offices = (j.offices ?? []).map((o) => o.name).join(' ');
  if (!isIndia(loc, offices)) return null;
  return job({ id: `gh-${board}-${j.id}`, title: j.title, company, location: loc, remote: /remote/i.test(loc), dept: j.departments?.[0]?.name,
    posted: j.first_published ?? j.updated_at, url: j.absolute_url, desc: htmlToText(j.content ?? ''), src: 'greenhouse', via: 'Company careers page (Greenhouse)' });
}

export function fromLever(j, company, board) {
  const loc = [j.categories?.location, ...(j.categories?.allLocations ?? [])].filter(Boolean).join(' / ');
  if (!isIndia(loc) && j.country !== 'IN') return null;
  const lists = (j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`).join('\n\n');
  const s = j.salaryRange;
  const pay = s && s.min ? { min: s.min, max: s.max ?? s.min, cur: s.currency ?? 'INR', per: /month/.test(s.interval ?? '') ? 'month' : /hour/.test(s.interval ?? '') ? 'hour' : 'year' } : undefined;
  return job({ id: `lv-${board}-${j.id}`, title: j.text, company, location: j.categories?.location ?? loc, remote: j.workplaceType === 'remote',
    dept: j.categories?.team ?? j.categories?.department, type: j.categories?.commitment, posted: j.createdAt, url: j.hostedUrl, applyUrl: j.applyUrl,
    pay, desc: [j.descriptionPlain, lists, j.additionalPlain].filter(Boolean).join('\n\n').trim(), src: 'lever', via: 'Company careers page (Lever)' });
}

export function fromAshby(j, company, board) {
  const locs = [j.location, ...(j.secondaryLocations ?? []).map((l) => l.location)].filter(Boolean);
  const country = j.address?.postalAddress?.addressCountry ?? '';
  const inLocs = locs.filter((l) => isIndia(l));
  if (!inLocs.length && !isIndia(country)) return null;
  return job({ id: `ab-${board}-${j.id}`, title: j.title, company, location: inLocs.join(' / ') || j.location, remote: !!j.isRemote,
    dept: j.department ?? j.team, type: j.employmentType, posted: j.publishedAt, url: j.jobUrl, applyUrl: j.applyUrl,
    desc: j.descriptionPlain ?? htmlToText(j.descriptionHtml ?? ''), src: 'ashby', via: 'Company careers page (Ashby)' });
}

const SR_LEVEL = { internship: 'fresher', entry_level: 'fresher', associate: 'early', mid_senior_level: 'mid', director: 'senior', executive: 'leader' };
export function fromSmartRecruiters(p, detail, company, board) {
  if ((p.location?.country ?? '').toLowerCase() !== 'in' && !isIndia(p.location?.fullLocation, p.location?.city)) return null;
  const sec = detail?.jobAd?.sections ?? {};
  const desc = ['jobDescription', 'qualifications', 'additionalInformation'].map((k) => sec[k]?.text ? `${sec[k].title ?? ''}\n${htmlToText(sec[k].text)}` : '').filter(Boolean).join('\n\n');
  const url = detail?.postingUrl ?? `https://jobs.smartrecruiters.com/${board}/${p.id}`;
  return job({ id: `sr-${board}-${p.id}`, title: p.name, company, location: p.location?.fullLocation ?? [p.location?.city, 'India'].filter(Boolean).join(', '),
    remote: !!p.location?.remote, dept: p.department?.label ?? p.function?.label, type: p.typeOfEmployment?.label, level: SR_LEVEL[p.experienceLevel?.id],
    posted: p.releasedDate, url, applyUrl: detail?.applyUrl ?? url, desc, src: 'smartrecruiters', via: 'Company careers page (SmartRecruiters)' });
}

export function fromAdzuna(r) {
  const pay = r.salary_min ? { min: Math.round(r.salary_min), max: Math.round(r.salary_max ?? r.salary_min), cur: 'INR', per: 'year', estimate: r.salary_is_predicted === '1' } : undefined;
  return job({ id: `az-${r.id}`, title: htmlToText(r.title), company: r.company?.display_name ?? 'Company not named', location: r.location?.display_name ?? 'India',
    remote: /remote|work from home/i.test(`${r.title} ${r.description}`), dept: r.category?.label, type: r.contract_time === 'part_time' ? 'part-time' : r.contract_type,
    posted: r.created, url: r.redirect_url, desc: htmlToText(r.description), pay, src: 'adzuna', via: 'Jobs by Adzuna' });
}

export function fromJooble(r) {
  return job({ id: `jb-${r.id}`, title: htmlToText(r.title), company: r.company || 'Company not named', location: r.location || 'India',
    remote: /remote|work from home/i.test(`${r.title} ${r.location}`), type: r.type, posted: r.updated, url: r.link, desc: htmlToText(r.snippet),
    src: 'jooble', via: `Jooble${r.source ? ` (from ${r.source})` : ''}` });
}

// ------------------------------------------------------------------ fetching

async function getJson(url, init = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(30000) });
      if (r.status === 404) return null;
      if (r.status === 429 || r.status >= 500) { await new Promise((res) => setTimeout(res, 1500 * (attempt + 1))); continue; }
      if (!r.ok) return null;
      return await r.json();
    } catch { await new Promise((res) => setTimeout(res, 1000 * (attempt + 1))); }
  }
  return null;
}

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/** Raised when a board did not answer, so its last good jobs are kept instead of looking closed. */
class BoardDown extends Error {}
const must = (d, board) => { if (!d) throw new BoardDown(board); return d; };

async function readBoard({ ats, board, company }, prev = new Map()) {
  if (ats === 'greenhouse') {
    const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${board}/jobs?content=true`);
    return (must(d, board).jobs ?? []).map((j) => fromGreenhouse(j, company, board));
  }
  if (ats === 'lever') {
    const d = await getJson(`https://api.lever.co/v0/postings/${board}?mode=json`);
    return (Array.isArray(must(d, board)) ? d : []).map((j) => fromLever(j, company, board));
  }
  if (ats === 'ashby') {
    const d = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`);
    return (must(d, board).jobs ?? []).map((j) => fromAshby(j, company, board));
  }
  if (ats === 'smartrecruiters') {
    const list = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      const d = await getJson(`https://api.smartrecruiters.com/v1/companies/${board}/postings?country=in&limit=100&offset=${offset}`);
      list.push(...(must(d, board).content ?? []));
      if (list.length >= (d.totalFound ?? 0)) break;
    }
    // An ad already read with the same title and date is reused, so a refresh asks only for new ads.
    return mapLimit(list, 8, async (p) => {
      const old = prev.get(`sr-${board}-${p.id}`);
      if (old?.desc && old.posted === (p.releasedDate ?? '').slice(0, 10) && old.title === cleanTitle(p.name)) return old;
      return fromSmartRecruiters(p, await getJson(`https://api.smartrecruiters.com/v1/companies/${board}/postings/${p.id}`), company, board);
    });
  }
  console.warn(`Unknown job board type: ${ats}`);
  return [];
}

/** Work that company career pages rarely list. Each feed is asked for these by name, after its newest jobs. */
export const ASK_FOR = ['nurse', 'doctor', 'teacher', 'driver', 'delivery', 'warehouse', 'electrician', 'technician', 'accountant', 'lab technician'];

async function readAdzuna() {
  const id = process.env.ADZUNA_APP_ID, key = process.env.ADZUNA_APP_KEY;
  if (!id || !key) return [];
  // Fewer than 20 calls a refresh, to stay inside a free key's limits.
  const pages = Number(process.env.ADZUNA_PAGES ?? 9), out = [];
  const asks = [...Array.from({ length: pages }, (_, n) => [n + 1, '']), ...ASK_FOR.map((w) => [1, `&title_only=${encodeURIComponent(w)}`])];
  for (const [p, extra] of asks) {
    const d = await getJson(`https://api.adzuna.com/v1/api/jobs/in/search/${p}?app_id=${encodeURIComponent(id)}&app_key=${encodeURIComponent(key)}&results_per_page=50&max_days_old=30&sort_by=date${extra}`);
    if (!d?.results?.length) continue;
    out.push(...d.results.map(fromAdzuna));
  }
  return out;
}

async function readJooble() {
  const key = process.env.JOOBLE_KEY;
  if (!key) return [];
  const pages = Number(process.env.JOOBLE_PAGES ?? 4), out = [];
  for (const [p, keywords] of [...Array.from({ length: pages }, (_, n) => [n + 1, '']), ...ASK_FOR.map((w) => [1, w])]) {
    const d = await getJson(`https://jooble.org/api/${encodeURIComponent(key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keywords, location: 'India', page: String(p) }) });
    if (!d?.jobs?.length) continue;
    out.push(...d.jobs.map(fromJooble));
  }
  return out;
}

/** Drops repeats of the same role at the same company and place (aggregators often list one job twice). */
export function dedupe(jobs) {
  const seen = new Set();
  return jobs.filter((j) => { if (/^test (employee|job|posting|requisition)\b|do not apply/i.test(j.title)) return false; const k = `${j.company}|${j.title}|${j.location}`.toLowerCase().replace(/\s+/g, ' '); if (seen.has(k)) return false; seen.add(k); return true; });
}

// Inboxes that belong to a team. Short words must stand alone ("hr@", "ta-ops@"), so "chris" is not read as "hr".
const TEAM_INBOX = /career|recruit|talent|hiring|accommodat|accessib|helpdesk|support|resume|job|complian|privacy|benefits|team|(^|[._-])(hr|ta|cv|info|help|hello|contact|legal|people)([._-]|$)/i;
/** Hides a named person's email, and any Indian mobile number, in ad text. Unknown inboxes are hidden: the company's own page has them. */
export function hidePeople(text = '') {
  return text
    .replace(/[\w.+'-]+@[\w-]+(?:\.[\w-]+)+/g, (a) => (TEAM_INBOX.test(a.split('@')[0]) ? a : '[email on the company’s site]'))
    .replace(/(?<![\w-])(?:\+91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?![\w-])/g, '[phone on the company’s site]');
}

/** Bumped when parsing rules change, so ads saved under older rules are read again. */
const RULES = 3;
const KEEP_DAYS = 3; // how long to keep a board's last good jobs while it does not answer

export const VIA = { greenhouse: 'Company careers page (Greenhouse)', lever: 'Company careers page (Lever)', ashby: 'Company careers page (Ashby)', smartrecruiters: 'Company careers page (SmartRecruiters)', adzuna: 'Jobs by Adzuna' };

/** Leaves out what the site can work out itself (see hydrateJob in src/domain/openjobs.ts), to keep the list light on phones. */
export function slim({ desc, ...j }) {
  if (!j.remote) delete j.remote;
  if (j.type === 'Full-time') delete j.type;
  if (j.via === VIA[j.src]) delete j.via;
  if (j.url === j.applyUrl) delete j.url;
  else if (j.applyUrl === `${j.url}/apply`) delete j.applyUrl;
  if (!j.skills?.length) delete j.skills;
  return j;
}
/** The reverse of slim. */
export function unslim(j) {
  const url = j.url ?? j.applyUrl;
  return { ...j, remote: !!j.remote, type: j.type ?? 'Full-time', via: j.via ?? VIA[j.src], url, applyUrl: j.applyUrl ?? (j.src === 'lever' ? `${url}/apply` : url), skills: j.skills ?? [] };
}

/** The last snapshot, for reusing unchanged ads and for boards that do not answer. */
export function readSnapshot(outDir) {
  const jobs = new Map();
  try {
    const x = JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8'));
    const d = Array.from({ length: x.shards }, (_, n) => JSON.parse(readFileSync(join(outDir, 'd', `${n}.json`), 'utf8')));
    for (const j of x.jobs) jobs.set(j.id, { ...unslim(j), desc: d[shard(j.id)][j.id] ?? '' });
    return { jobs, sources: x.sources ?? [], rules: x.rules, fetchedAt: x.fetchedAt };
  } catch { return { jobs: new Map(), sources: [], rules: undefined, fetchedAt: undefined }; }
}

/** Counts and the six newest jobs, so the home page does not load the whole list. Ads over six months old are left out,
 *  as in the list (OLD_DAYS in src/domain/openjobs.ts). Places are the raw location lines; the site maps them to cities. */
export const SUMMARY_OLD_DAYS = 180;
export function summaryOf(jobs, now = Date.now()) {
  const day = Date.parse(new Date(now).toISOString().slice(0, 10)), live = jobs.filter((j) => !j.posted || day - Date.parse(j.posted) <= SUMMARY_OLD_DAYS * 86_400_000);
  const places = new Map(), newest = [], used = new Set();
  for (const j of live) places.set(j.location, (places.get(j.location) ?? 0) + 1);
  for (const j of [...live].sort((a, b) => (b.posted ?? '').localeCompare(a.posted ?? ''))) { if (newest.length === 6) break; if (!used.has(j.company)) { used.add(j.company); newest.push(slim({ ...j })); } }
  return { total: live.length, companies: new Set(live.map((j) => j.company)).size, remote: live.filter((j) => j.remote).length, places: [...places], newest };
}

export function writeSnapshot(jobs, outDir, meta) {
  // Only the ad texts are cleared: on the published site this folder also holds the Open jobs pages themselves.
  rmSync(join(outDir, 'd'), { recursive: true, force: true });
  mkdirSync(join(outDir, 'd'), { recursive: true });
  const shards = Array.from({ length: SHARDS }, () => ({}));
  // Written in id order, so an unchanged ad stays in the same place and each refresh adds little to the site's history.
  for (const j of [...jobs].sort((a, b) => (a.id < b.id ? -1 : 1))) shards[shard(j.id)][j.id] = hidePeople(j.desc);
  writeFileSync(join(outDir, 'index.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), rules: RULES, ...meta, count: jobs.length, shards: SHARDS, jobs: jobs.map(slim) }));
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), ...summaryOf(jobs) }));
  shards.forEach((s, n) => writeFileSync(join(outDir, 'd', `${n}.json`), JSON.stringify(s)));
}

/** Previous jobs of a board that did not answer, while its last good read is recent enough. */
export function keptJobs(prev, b, now) {
  const src = prev.sources.find((s) => s.kind === b.ats && s.board === b.board) ?? prev.sources.find((s) => !s.board && s.kind === b.ats && s.name === b.company);
  const okAt = src?.okAt ?? prev.fetchedAt;
  if (!okAt || now - Date.parse(okAt) > KEEP_DAYS * 86_400_000) return { okAt, rows: [] };
  const prefix = `${{ greenhouse: 'gh', lever: 'lv', ashby: 'ab', smartrecruiters: 'sr' }[b.ats]}-${b.board}-`;
  return { okAt, rows: [...prev.jobs.values()].filter((j) => j.id.startsWith(prefix)) };
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const outDir = process.argv[2] ?? 'public/open-jobs';
  const cfg = JSON.parse(readFileSync(process.argv[3] ?? join(here, 'sources.json'), 'utf8'));
  const prev = readSnapshot(outDir), reuse = prev.rules === RULES ? prev.jobs : new Map();
  const sources = [], now = new Date();
  const perBoard = await mapLimit(cfg.boards, 8, async (b) => {
    let rows, okAt = now.toISOString();
    try { rows = (await readBoard(b, reuse)).filter(Boolean); }
    catch (e) {
      if (!(e instanceof BoardDown)) throw e;
      ({ rows, okAt } = keptJobs(prev, b, now.getTime()));
      console.warn(`${b.company} (${b.ats}) did not answer; kept ${rows.length} jobs from ${okAt ?? 'no earlier read'}.`);
    }
    sources.push({ name: b.company, kind: b.ats, board: b.board, jobs: rows.length, okAt });
    return rows;
  });
  const [adzuna, jooble] = await Promise.all([readAdzuna(), readJooble()]);
  if (adzuna.length) sources.push({ name: 'Adzuna', kind: 'adzuna', jobs: adzuna.length });
  if (jooble.length) sources.push({ name: 'Jooble', kind: 'jooble', jobs: jooble.length });
  const all = dedupe([...perBoard.flat(), ...adzuna, ...jooble]).sort((a, b) => (b.posted ?? '').localeCompare(a.posted ?? '') || (a.id < b.id ? -1 : 1));
  if (all.length === 0) { console.error('No jobs collected; keeping the previous snapshot.'); process.exit(1); }
  sources.sort((a, b) => b.jobs - a.jobs);
  writeSnapshot(all, outDir, { sources });
  console.log(`Open jobs: ${all.length} India jobs from ${sources.filter((s) => s.jobs).length} sources -> ${outDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
