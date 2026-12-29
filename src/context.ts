import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'node-html-parser';
import type { APIRequestContext } from 'playwright';
import { z } from 'zod';
import { config } from './config.js';
import type { Profile } from './extract.js';
import type { School } from './geo.js';
import { firstLine } from './preflight.js';

/**
 * Факты о школе из официальных источников: Claude находит и пишет черновик (context.draft.json),
 * код скачивает каждый источник и оставляет только то, что в нём дословно есть.
 */

export const CATEGORIES = {
  capacity: 'Места и помещения',
  construction: 'Стройка и ремонт',
  welcome_classes: 'Классы для детей без немецкого',
  catchment: 'Школьная зона',
  leadership: 'Руководство школы',
  afterschool: 'Продлёнка (Hort)',
  staffing: 'Учителя и уроки',
  concerns: 'Проблемы школы',
  strengths: 'Сильные стороны',
} as const;
export type Category = keyof typeof CATEGORIES;

/**
 * Что важнее семье, когда фактов больше лимита: есть ли место и чья это зона, признанные проблемы, учителя,
 * сильные стороны, затем Willkommensklassen — для детей с 3 класса это главное, а детей до 7 лет по правилам SenBJF
 * берут в обычный класс (config/zuzug.json); продлёнка, руководство и плановая стройка — последними: стройка по плану
 * сама по себе не проблема, проблема — когда она добавляется к нехватке мест (это тема capacity).
 */
export const PRIORITY: Record<Category, number> = {
  capacity: 0,
  catchment: 1,
  concerns: 2,
  staffing: 3,
  strengths: 4,
  welcome_classes: 5,
  afterschool: 6,
  leadership: 7,
  construction: 8,
};

const DraftItem = z
  .object({
    category: z.enum(Object.keys(CATEGORIES) as [Category, ...Category[]]),
    published: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/)
      .refine((d) => d.length === 7 || new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'нет такой даты'), // дата документа
    planned: z.string().regex(/^\d{4}(-(0[1-9]|1[0-2]))?$/).nullable().default(null), // когда наступит объявленное
    url: z.string().url(),
    quote: z.string().min(30).max(600), // дословно из источника, пропуски — «…»
    summaryRu: z.string().min(10).max(160), // одна строка, числа — только из цитаты
    contradicts: z.string().nullable().default(null), // поле профиля Schulporträt, которое сообщение опровергает
  })
  .strict();
export type DraftItem = z.infer<typeof DraftItem>;

/** Зону и признанные проблемы подтверждает ведомство, а не сама школа — эти темы с сайта школы не берём. */
export const AUTHORITY_ONLY: readonly Category[] = ['catchment', 'concerns'];

export const Draft = z
  .object({
    bsn: z.string(),
    queries: z.array(z.string()).min(1), // что искали — чтобы пустой результат было с чем сверить
    items: z.array(DraftItem).max(10),
  })
  .strict();
export type Draft = z.infer<typeof Draft>;

/** Черновик по PLZ — по записи на каждую школу зон. */
export const PlzDraft = z
  .object({ schools: z.array(Draft).min(1) })
  .strict()
  .refine((d) => new Set(d.schools.map((s) => s.bsn)).size === d.schools.length, 'школа дважды в черновике');
export type PlzDraft = z.infer<typeof PlzDraft>;

const RejectedSchema = z.object({ url: z.string(), summaryRu: z.string(), reason: z.string() });
// context.json пишет код; схема — чтобы повреждённый файл не ронял lookup и plz после прогона браузера
export const ContextSchema = z.object({
  bsn: z.string(),
  checkedAt: z.string(),
  window: z.object({ publishedFrom: z.string(), plannedTo: z.string(), constructionTo: z.string().optional() }), // в старых context.json constructionTo нет
  queries: z.array(z.string()),
  // rule: 'district' — строка документа округа (config/district.json): свой срок, не окно публикаций; в старых context.json поля нет
  items: z.array(DraftItem.extend({ host: z.string(), source: z.enum(['official', 'mirror', 'school']), rule: z.literal('district').optional() })), // от новых к старым
  rejected: z.array(RejectedSchema),
});
export const PlzContextSchema = z.object({ schools: z.array(ContextSchema) });
// отчёт по адресу: одна закреплённая школа — Context; общая зона (joint) — по записи на каждую школу зоны, как у PLZ
export const AddressContextSchema = z.union([ContextSchema, PlzContextSchema]);

export type Context = z.infer<typeof ContextSchema>;
export type ContextItem = Context['items'][number];
export type Rejected = z.infer<typeof RejectedSchema>;

export type PlzContext = z.infer<typeof PlzContextSchema>;

export type Fetched = { url: string; status: number; contentType: string; body: Buffer };

// ---------- текст источника ----------

/** Одинаково для страницы и цитаты: переносы слов в PDF, кавычки, тире, пробелы, регистр. */
export function normalize(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/­/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // невидимые управляющие символы в вёрстке сайта («Spanisch-\u0015Muttersprachler»)
    .replace(/(\p{Ll})-[ \t]*\n\s*(\p{Ll})/gu, '$1$2') // «Auswir-\nkungen»
    .replace(/-[ \t]*\n\s*/g, '-') // «Tempelhof-\nSchöneberg»
    .replace(/[„“”«»"]/g, '"')
    .replace(/[‚‘’']/g, "'")
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export const isPdf = (f: Pick<Fetched, 'contentType' | 'body'>) =>
  f.contentType.includes('pdf') || f.body.subarray(0, 5).toString('latin1') === '%PDF-';

/** Текст документа: у HTML — только основное содержимое страницы, без меню и скрытых блоков. */
export async function pageText(f: Pick<Fetched, 'contentType' | 'body'>): Promise<string> {
  if (isPdf(f)) return pdfText(f.body);
  const charset = f.contentType.match(/charset=([\w-]+)/i)?.[1] ?? 'utf-8';
  let html: string;
  try {
    html = new TextDecoder(charset).decode(f.body);
  } catch {
    html = new TextDecoder('utf-8').decode(f.body); // неизвестная кодировка в заголовке
  }
  const root = parse(html);
  root.querySelectorAll('script, style, noscript, template, [hidden], [aria-hidden=true]').forEach((n) => n.remove());
  return (root.querySelector('main, [role=main], article') ?? root.querySelector('body') ?? root).structuredText;
}

const MAX_PDF_PAGES = 60;

async function pdfText(body: Buffer): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(body), verbosity: 0 });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= Math.min(doc.numPages, MAX_PDF_PAGES); i++) {
    const { items } = await (await doc.getPage(i)).getTextContent();
    pages.push(items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join(''));
  }
  await task.destroy();
  return pages.join('\n');
}

// ---------- проверки одной записи (text — уже normalize) ----------

/** Позиция цитаты в тексте или null; части через «…» идут по порядку и недалеко друг от друга. */
export function findQuote(text: string, quote: string): { start: number; end: number } | null {
  const parts = quote.split(/…|\.\.\./).map(normalize).filter(Boolean);
  if (!parts.length || parts.some((p) => p.length < 15)) return null;
  let start = -1;
  let end = 0;
  for (const p of parts) {
    const i = text.indexOf(p, end);
    if (i < 0 || (start >= 0 && i - end > 200)) return null; // «…» пропускает полфразы, а не абзац
    if (start < 0) start = i;
    end = i + p.length;
  }
  return { start, end };
}

/** Как школу называют в документах: номер или имя без «Grundschule»/«Schule» («Bruno-H.-Bürgel-Schule» ↔ «…-Grundschule»). */
export function schoolKeys(s: Pick<School, 'bsn' | 'name'>): string[] {
  const full = normalize(s.name.replace(/\(.*?\)/g, ''));
  const core = full
    .replace(/[-\s]*\b(grundschule|gemeinschaftsschule|schule)(?=$|[\s-])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // одно слово («schöneberger», «am schloss» без места) слишком общее — тогда только полное имя
  const distinct = core.replace(/^(am|an der|im|in der) /, '');
  if (distinct.length >= 6 && /[\s-]/.test(core)) return [s.bsn.toLowerCase(), core];
  // и сокращение, как в ответах округа: «(Paul-Klee-GS, Käthe-Kollwitz-GS, Ruppin-GS)»; «Cecilien-Schule» с bsn …G… — тоже «Cecilien-GS»
  const short = full.match(/^[\p{L}\d.]+-(grund|gemeinschafts)?schule$/u);
  const kind = short && (short[1] ?? (s.bsn[2] === 'G' ? 'grund' : undefined));
  return [s.bsn.toLowerCase(), full, ...(kind ? [`${core}-${kind === 'grund' ? 'gs' : 'gems'}`] : [])];
}

/**
 * Школа ещё без имени: в реестре «40. Schule (Grundschule)», а Bezirksamt пишет «40. Grundschule». Номера в округах повторяются
 * (40. Grundschule есть и в Marzahn-Hellersdorf), поэтому такое имя считается только в документе на сайте своего округа.
 */
export function numberedKeys(s: Pick<School, 'name'> & Partial<Pick<School, 'bezirk'>>, url: string): string[] {
  const m = /^0?(\d+)\. Schule \((Grundschule|Gemeinschaftsschule)\)$/.exec(s.name);
  if (!m || !s.bezirk) return [];
  const slug = s.bezirk.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue');
  return onSource(new URL(url), [`berlin.de/ba-${slug}/`]) ? [`${m[1]}. ${m[2].toLowerCase()}`] : [];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// имена школ в тексте: «melli-beese-schule», «nahariya-grundschule», «paul-klee-gs», «schule am ginkobaum», номер «07g32»
const ANY_SCHOOL = /(?<![\p{L}\d])(?:[\p{L}\d.]+-)+(?:(?:grund|gemeinschafts|ober|sekundar|gesamt)?schule|gs|gems|iss)(?![\p{L}\d])|(?<![\p{L}\d])(?:grund)?schule (?:am|an der|an den|im|in der) [\p{L}-]+|(?<![\p{L}\d])\d{2}[a-z]\d{2}(?![\p{L}\d])/gu;

type Mention = { start: number; end: number; ours: boolean };

const SCHOOL_WORD = '(?:(?:grund|gemeinschafts)?schule|gs|gems)'; // «-GS», «-GemS» — сокращения в ответах округа

/**
 * Номер и полное имя — отдельным словом, не школа другого типа. Имя без «Grundschule» — только рядом со словом
 * «schule» («melli-beese-schule», «grundschule am arkonaplatz»): «kurt-tucholsky-straße» и «spielplatz am arkonaplatz» — не школа.
 */
const ownPattern = (k: string) => {
  const key = escapeRe(k);
  if (/^\d{2}[a-z]\d{2}$/.test(k) || new RegExp(`(^|[\\s-])${SCHOOL_WORD}($|[\\s-])`).test(k))
    return `(?<![\\p{L}\\d])${key}(?![\\p{L}\\d])(?![\\s-]*(ober|sekundar|gesamt)schule|[\\s-]*gymnasium)`;
  return `(?<![\\p{L}\\d])${key}[\\s-]*${SCHOOL_WORD}(?![\\p{L}\\d])|(?<=(?<![\\p{L}\\d])${SCHOOL_WORD}[\\s-]+)${key}(?![\\p{L}\\d])`;
};

/** Все упоминания школ: свои — по ключам, остальные — чужие. */
function mentions(text: string, keys: string[]): Mention[] {
  const own: Mention[] = keys.flatMap((k) =>
    [...text.matchAll(new RegExp(ownPattern(k), 'gu'))].map(
      (m) => ({ start: m.index, end: m.index + m[0].length, ours: true }),
    ),
  );
  const others = [...text.matchAll(ANY_SCHOOL)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length, ours: false }))
    .filter((o) => !own.some((m) => m.start < o.end && o.start < m.end)); // «melli-beese-schule» — своя
  return [...own, ...others].sort((a, b) => a.start - b.start);
}

/**
 * Цитата — про эту школу: если в цитате названы школы, среди них есть эта; если нет — ближайшая школа,
 * названная перед цитатой (не дальше 1500 знаков), — эта. В ответе обо всех школах округа соседняя не проходит.
 */
export function mentionsSchool(text: string, at: { start: number; end: number }, keys: string[]): boolean {
  const all = mentions(text, keys);
  const inside = all.filter((m) => m.start >= at.start && m.end <= at.end);
  if (inside.length) return inside.some((m) => m.ours);
  const before = all.filter((m) => m.end <= at.start && at.start - m.end <= 1500).at(-1);
  return before?.ours ?? false;
}

// маркер ответа: «Antwort auf 1. Frage», «Antwort auf die 2. Nachfrage» (BVV), «Zu 1.:», «Zu 1. und 2.:», «Zu 3. bis 5.:» (Abgeordnetenhaus)
const ANSWER = /antwort auf (?:die )?(\d+)\. (?:nach)?frage|(?<![\p{L}\d])zu (?:frage )?(\d+)\.?(?:(?:,| und| bis| -) ?\d+\.?)*:/gu;

/**
 * Цитата из вопроса депутата, а не из ответа ведомства: вопрос — от «N.» до маркера ответа на него
 * («1. Frage … Antwort auf 1. Frage», «1. … ? 2. … ? Zu 1. und 2.:»). Нет маркеров ответа — нет и вопросов.
 */
export function inQuestion(text: string, at: { start: number; end: number }): boolean {
  let prevEnd = 0;
  for (const m of text.matchAll(ANSWER)) {
    // «1. » — начало вопроса, но не «1. Juni» и не «1. 2.»
    const start = new RegExp(`(?<![\\p{L}\\d.])${m[1] ?? m[2]}\\. (?!(${MONTHS.join('|')}|maerz|\\d))`, 'gu');
    const q = [...text.slice(prevEnd, m.index).matchAll(start)].at(-1);
    if (q && prevEnd + q.index < at.end && at.start < m.index) return true;
    prevEnd = m.index + m[0].length;
  }
  return false;
}

const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];

const MONTH_NAME = `(?<!\\p{L})(${MONTHS.join('|')}|maerz)(?!\\p{L})`;
const monthNo = (name: string) => (name === 'maerz' ? 3 : MONTHS.indexOf(name) + 1);

// «29.06.2026», «18. Februar 2026», «2026-02-18», «Februar 2026» → [год, месяц, день | null]
const DATE_FORMATS: [RegExp, (m: RegExpExecArray) => [number, number, number | null]][] = [
  [/(?<!\d)(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})(?!\d)/u, (m) => [+m[3], +m[2], +m[1]]],
  [new RegExp(`(?<!\\d)(\\d{1,2})\\.\\s*${MONTH_NAME}\\s+(\\d{4})(?!\\d)`, 'u'), (m) => [+m[3], monthNo(m[2]), +m[1]]],
  [/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/u, (m) => [+m[1], +m[2], +m[3]]],
  [new RegExp(`${MONTH_NAME}\\s+(\\d{4})(?!\\d)`, 'u'), (m) => [+m[2], monthNo(m[1]), null]],
];

/**
 * Дата публикации — первая дата в шапке («Pressemitteilung vom 29.06.2026», «… am 18.02.2026»), для месяца сверяется месяц.
 * Дата плана дальше в тексте («Fertigstellung im August 2026») — не дата документа.
 */
export function isDocumentDate(header: string, published: string): boolean {
  const first = firstDate(header);
  const [y, m, d] = published.split('-').map(Number);
  return !!first && first[0] === y && first[1] === m && (!d || first[2] === d);
}

/** Первая дата в тексте — [год, месяц, день | null] или null. */
export function firstDate(header: string): [number, number, number | null] | null {
  return (
    DATE_FORMATS.map(([re, parse]) => {
      const m = re.exec(header);
      return m ? { at: m.index, date: parse(m) } : null;
    })
      .filter((f) => f !== null)
      .sort((a, b) => a.at - b.at)[0]?.date ?? null
  );
}

/**
 * Отчёт Schulinspektion на bildung.berlin.de («DokLoader.aspx?Schulinspektion=04G04_B_20251201_1082.pdf»): в шапке PDF даты нет,
 * а имя школы в тексте пишут без диакритики («Joan-Miro»). Дата публикации и школа — из имени файла, как на Schulporträt.
 */
export function inspectionReport(url: string): { bsn: string; published: string } | null {
  const u = new URL(url);
  const m = /^(\d{2}[A-Z]\d{2})_[A-Z]_(\d{4})(\d{2})(\d{2})_\d+\.pdf$/.exec(u.searchParams.get('Schulinspektion') ?? '');
  return u.hostname === 'www.bildung.berlin.de' && u.pathname === '/Schulverzeichnis/DokLoader.aspx' && m ? { bsn: m[1], published: `${m[2]}-${m[3]}-${m[4]}` } : null;
}

const bareHost = (url: string) => new URL(url).hostname.replace(/^www\./, '');

// путь сайта школы без «/» в конце: у части школ сайт — раздел общего домена («grundschule38-marzahn.net/38-grundschule»)
const sitePath = (url: string) => new URL(url).pathname.replace(/\/+$/, '');

/**
 * Сайт самой школы (поле internet в Schulverzeichnis) — новости и планы школы, с пометкой «со слов школы»; кроме тем AUTHORITY_ONLY.
 * Тот же домен (с www или без) и, если сайт школы — раздел домена, страница внутри этого раздела.
 */
export const onSchoolSite = (url: string, web: string | null | undefined) => {
  if (!web || !/^https?:/.test(web) || bareHost(url) !== bareHost(web)) return false;
  const base = sitePath(web);
  const path = sitePath(url);
  return !base || path === base || path.startsWith(`${base}/`);
};

/** Главная страница сайта школы — список новостей и разделов, а не документ. */
export const schoolHome = (url: string, web: string | null | undefined) => !!web && onSchoolSite(url, web) && sitePath(url) === sitePath(web);

/** Документ без схемы, www, query и якоря: тот же PDF по http или без www — тот же документ. */
export const docKey = (url: string) => `${bareHost(url)}${new URL(url).pathname}`;

const numbers = (s: string) => (s.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));

/** Числа в однострочнике — только те, что есть в цитате: пересказ не добавляет цифр. */
export function foreignNumbers(summary: string, quote: string): string[] {
  const inQuote = new Set(numbers(quote));
  return numbers(summary).filter((n) => !inQuote.has(n));
}

const monthIndex = (s: string) => {
  const [y, m] = s.split('-').map(Number);
  return y * 12 + (m ? m - 1 : 0);
};
const monthOf = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;

/** Месяц по берлинскому времени: в 00:30 1 ноября в Берлине уже ноябрь, а по UTC — ещё октябрь. */
const berlinMonth = (now: Date) => {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit' })
    .format(now)
    .split('-')
    .map(Number);
  return y * 12 + m - 1;
};

/** Планы отсчитываем от начала учёбы (август entryYear), если оно ещё впереди: семье важно, что будет в школе тогда. */
export function contextWindow(now: Date, entryYear = config.entryYear) {
  const n = berlinMonth(now);
  const start = Math.max(n, entryYear === null ? n : entryYear * 12 + 7);
  return {
    now: n,
    publishedFrom: monthOf(n - config.context.pastMonths),
    plannedTo: monthOf(start + config.context.futureMonths),
    constructionTo: monthOf(start + config.context.constructionFutureMonths),
  };
}

/** Дальний план: начнётся позже окна plannedTo — так можно только стройке (constructionFutureMonths). */
export const longTerm = (item: Pick<DraftItem, 'planned'>, plannedTo: string) => !!item.planned && monthIndex(item.planned) > monthIndex(plannedTo);

/**
 * «🗓 Дальние планы» в отчёте и longTerm в stdout context: только стройка из поиска Claude. Санация из инвестплана округа —
 * строкой «Плановый ремонт», пристройка из плана (тема «Места») — рядом с дефицитом мест.
 */
export const farPlan = (item: Pick<ContextItem, 'category' | 'planned' | 'rule'>, plannedTo: string) =>
  item.category === 'construction' && item.rule !== 'district' && longTerm(item, plannedTo);

/**
 * Публикация за последние pastMonths или план, который наступит не позже futureMonths от начала учёбы
 * (стройка — constructionFutureMonths: ребёнок проучится в начальной школе ~6 лет). null — подходит.
 */
export function outOfWindow(item: Pick<DraftItem, 'published' | 'planned'> & { category?: Category }, now: Date, entryYear = config.entryYear): string | null {
  const w = contextWindow(now, entryYear);
  const construction = item.category === 'construction';
  const pub = monthIndex(item.published);
  if (pub > w.now) return 'дата публикации в будущем';
  if (w.now - pub <= config.context.pastMonths) return null;
  if (item.planned && w.now - pub <= config.context.plannedMaxAgeMonths) {
    const from = monthIndex(item.planned);
    const to = item.planned.length === 4 ? from + 11 : from;
    if (to >= w.now && from <= monthIndex(construction ? w.constructionTo : w.plannedTo)) return null;
  }
  return `старше ${config.context.pastMonths} мес. и не план до ${construction ? w.constructionTo : w.plannedTo}`;
}

/** «berlin.de/ba-» — домен с поддоменами и начало пути: на berlin.de есть и ленты агентств (/aktuelles/berlin/). */
const onSource = (url: URL, list: string[]) =>
  list.some((entry) => {
    const [host, ...path] = entry.split('/');
    const prefix = path.length ? `/${path.join('/')}` : '/';
    return (url.hostname === host || url.hostname.endsWith(`.${host}`)) && url.pathname.startsWith(prefix);
  });

/**
 * Страница-список («…/pressemitteilungen/2026/», «…/aktuelles/index.php»), а не документ: первая дата в её шапке —
 * у самой свежей заметки, и цитата из старой прошла бы как свежая. У документа адрес — файл («….1687371.php», «….pdf»).
 */
export const isListing = (url: string) => /\/(index\.php)?$/.test(new URL(url).pathname);

export function sourceKind(url: string): 'official' | 'mirror' | null {
  const u = new URL(url);
  return onSource(u, config.context.officialSources) ? 'official' : onSource(u, config.context.mirrorHosts) ? 'mirror' : null;
}

/** Переадресации — вручную: каждый шаг должен оставаться в списке источников (или на сайте школы — allow), а не уходить на любой адрес. */
export const fetchFollowing =
  (api: Pick<APIRequestContext, 'get'>, allow: (url: string) => boolean = () => false) =>
  async (url: string): Promise<Fetched> => {
    let current = url;
    for (let hop = 0, waits = 0; hop <= 5; hop++) {
      const res = await api.get(current, { maxRedirects: 0, maxRetries: 1 });
      // berlin.de отвечает 429 на частые запросы (Retry-After: 2) — ждём и повторяем, не больше 3 раз
      if (res.status() === 429 && waits < 3) {
        waits++;
        hop--;
        await new Promise((r) => setTimeout(r, Math.min(Number(res.headers()['retry-after']) || 2, 10) * 1000));
        continue;
      }
      const location = res.status() >= 300 && res.status() < 400 ? res.headers()['location'] : undefined;
      if (!location) return { url: current, status: res.status(), contentType: res.headers()['content-type'] ?? '', body: await res.body() };
      current = new URL(location, current).toString();
      if (!sourceKind(current) && !allow(current)) return { url: current, status: 200, contentType: '', body: Buffer.alloc(0) }; // verifyDraft отклонит
    }
    throw new Error('больше 5 переадресаций');
  };

/**
 * Запросы по одному и с паузой после каждого: сверки canary шлют на berlin.de ~30 запросов подряд, и без паузы
 * последние получают 429 даже после повторов fetchFollowing — снимок остаётся несверенным.
 */
export const paced = (fetchUrl: (url: string) => Promise<Fetched>, ms: number) => {
  let last: Promise<unknown> = Promise.resolve();
  return (url: string): Promise<Fetched> => {
    const run = last.then(() => fetchUrl(url));
    last = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, ms)));
    return run;
  };
};

/** В context.json есть поиск Claude хотя бы по одной школе (queries) — тогда его обновляет только npm run context. */
export const claudeSearched = (ctx: Context | PlzContext | null) => !!ctx && ('schools' in ctx ? ctx.schools : [ctx]).some((c) => c.queries.length > 0);

/** Испорченный context.json не должен стоить отчёта после полного прогона браузера — тогда без блока фактов. */
export function readContext<T>(dir: string, schema: { parse: (v: unknown) => T }): T | null {
  try {
    return existsSync(join(dir, 'context.json')) ? schema.parse(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8'))) : null;
  } catch (e) {
    const why = e instanceof SyntaxError ? firstLine(e) : 'структура не та, что пишет npm run context';
    console.warn(`${join(dir, 'context.json')}: не читается (${why}) — отчёт без фактов`);
    return null;
  }
}

const MAX_BYTES = 20 * 1024 * 1024;
const HEADER = 1500; // дата публикации — в шапке документа, а не где-то в тексте («…abgeschlossen im Februar 2026»)

// копия на сайте фракции годится, только если это документ ведомства, а не пересказ
const OFFICIAL_AUTHOR = /bezirksamt|senatsverwaltung|abgeordnetenhaus|bezirksverordnetenversammlung/;
const LETTERHEAD = 120;

/**
 * Ответ ведомства: ведомство в бланке, а не фракция, и в шапке — форма ответа.
 * Запрос фракции («Antrag … an die Bezirksverordnetenversammlung: Das Bezirksamt wird ersucht…») и её
 * пресс-релиз («Die Antwort auf unsere Anfrage…») ведомство только называют.
 */
const isAuthorityAnswer = (text: string) => {
  const letterhead = text.slice(0, LETTERHEAD);
  return OFFICIAL_AUTHOR.test(letterhead) && !/fraktion/.test(letterhead) && /antwort auf|beantwortung/.test(text.slice(0, HEADER));
};

// ---------- весь черновик ----------

export async function verifyDraft(
  draft: Draft,
  school: Pick<School, 'bsn' | 'name'> & Partial<Pick<School, 'web' | 'bezirk'>>,
  profile: Profile,
  fetchUrl: (url: string) => Promise<Fetched>,
  now = new Date(),
  maxItems = config.context.maxItems,
  district: { items: ContextItem[]; rejected: Rejected[]; urls: string[] } = { items: [], rejected: [], urls: [] },
): Promise<Context> {
  if (draft.bsn !== school.bsn) throw new Error(`context.draft.json для ${draft.bsn}, а закреплённая школа — ${school.bsn}`);
  const keys = schoolKeys(school);
  const texts = new Map<string, Promise<{ final: string; pdf: boolean; text: string }>>();
  const load = (url: string) => {
    if (!texts.has(url)) {
      texts.set(
        url,
        fetchUrl(url).then(async (f) => {
          if (f.status >= 400) throw new Error(`HTTP ${f.status}`);
          if (f.body.length > MAX_BYTES) throw new Error(`больше ${MAX_BYTES / 1024 / 1024} МБ`);
          return { final: f.url, pdf: isPdf(f), text: normalize(await pageText(f)) };
        }),
      );
    }
    return texts.get(url)!;
  };

  // строки документов округа (src/district.ts) уже сверены кодом; тот же документ в черновике — повтор с чужим сроком
  const ok: ContextItem[] = [...district.items];
  const rejected: Rejected[] = [...district.rejected];
  for (const item of draft.items) {
    const reject = (reason: string) => rejected.push({ url: item.url, summaryRu: item.summaryRu, reason });
    if (district.urls.some((u) => docKey(u) === docKey(item.url))) {
      reject('документ округа из config/district.json: его строки по школе берёт код');
      continue;
    }
    // сайт школы — только её собственный домен из Schulverzeichnis и не темы AUTHORITY_ONLY
    const kind = sourceKind(item.url) ?? (!AUTHORITY_ONLY.includes(item.category) && onSchoolSite(item.url, school.web) ? 'school' : null);
    if (!kind) {
      reject(`${new URL(item.url).hostname}${new URL(item.url).pathname}: не в списке официальных источников (config.context)${onSchoolSite(item.url, school.web) ? `; тему ${item.category} подтверждает ведомство, а не сайт школы` : ''}`);
      continue;
    }
    const inspection = inspectionReport(item.url);
    if (inspection && inspection.bsn !== school.bsn) {
      reject(`отчёт Schulinspektion другой школы (${inspection.bsn})`);
      continue;
    }
    if (inspection && inspection.published !== item.published) {
      reject(`отчёт Schulinspektion опубликован ${inspection.published} (имя файла), а не ${item.published}`);
      continue;
    }
    // у сайта школы страница вроде «/profil/» — не список новостей; список — только главная (корень сайта школы)
    if (kind === 'school' ? schoolHome(item.url, school.web) : isListing(item.url)) {
      reject('страница-список, а не документ: нужна ссылка на саму заметку');
      continue;
    }
    const late = outOfWindow(item, now);
    if (late) {
      reject(late);
      continue;
    }
    if (item.contradicts && !profile.fields.some(([k]) => k === item.contradicts)) {
      reject(`в профиле нет поля «${item.contradicts}»`);
      continue;
    }
    const foreign = foreignNumbers(item.summaryRu, item.quote);
    if (foreign.length) {
      reject(`в однострочнике числа, которых нет в цитате: ${foreign.join(', ')}`);
      continue;
    }
    let page: { final: string; pdf: boolean; text: string };
    try {
      page = await load(item.url);
    } catch (e) {
      reject(`источник не загрузился: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
      continue;
    }
    if (kind === 'school' ? !onSchoolSite(page.final, school.web) : sourceKind(page.final) !== kind) {
      reject(`переадресация на ${new URL(page.final).hostname}`);
      continue;
    }
    if (kind === 'school' ? schoolHome(page.final, school.web) : isListing(page.final)) {
      reject('переадресация на страницу-список, а не документ');
      continue;
    }
    // на зеркале — только PDF ведомства: в HTML слово «Bezirksverordnetenversammlung» бывает и в меню
    if (kind === 'mirror' && (!page.pdf || !isAuthorityAnswer(page.text))) {
      reject('на сайте-зеркале не документ ведомства');
      continue;
    }
    const at = findQuote(page.text, item.quote);
    if (!at) {
      reject('цитаты нет в источнике дословно');
      continue;
    }
    if (inQuestion(page.text, at)) {
      reject('цитата из вопроса депутата, а не из ответа ведомства');
      continue;
    }
    // отчёт инспекции и сайт школы целиком о ней: школа — из имени файла / домена
    if (!inspection && kind !== 'school' && !mentionsSchool(page.text, at, [...keys, ...numberedKeys(school, page.final)])) {
      reject('рядом с цитатой школа не названа');
      continue;
    }
    // у страницы сайта школы часто нет даты — тогда published — месяц проверки, и «свежесть» значит «есть на сайте сейчас»
    const undated = kind === 'school' && !firstDate(page.text.slice(0, HEADER));
    if (undated ? item.published !== monthOf(contextWindow(now).now) : !inspection && !isDocumentDate(page.text.slice(0, HEADER), item.published)) {
      reject(undated ? `у страницы сайта школы нет даты — published должен быть месяцем проверки ${monthOf(contextWindow(now).now)}` : `первая дата в шапке документа — не ${item.published}`);
      continue;
    }
    if (item.planned && !numbers(item.quote).includes(item.planned.slice(0, 4))) {
      reject(`года плана ${item.planned.slice(0, 4)} нет в цитате`);
      continue;
    }
    ok.push({ ...item, host: new URL(page.final).hostname, source: kind });
  }

  // компактность: опровержения профиля, затем важные темы (PRIORITY), в теме — новые первыми; не больше maxPerCategory в категории и maxItems всего (у PLZ — на школу)
  const items: ContextItem[] = [];
  const seen = new Set<string>();
  // факт, опровергающий поле профиля, — первым при любой теме: иначе по лимиту пропадёт и ⚠️ у поля
  // дальние планы — после всех ближних: по лимиту уходят первыми
  const far = contextWindow(now).plannedTo;
  const rank = (i: ContextItem) => (i.contradicts ? -1 : PRIORITY[i.category] + (longTerm(i, far) ? 10 : 0));
  for (const item of ok.sort((a, b) => rank(a) - rank(b) || b.published.localeCompare(a.published))) {
    const key = `${item.url}|${normalize(item.quote)}`;
    const reject = (reason: string) => rejected.push({ url: item.url, summaryRu: item.summaryRu, reason });
    // факты документов округа — вне лимитов: иначе свежая находка Claude вытесняла бы строку плана, и отчёты по школе расходились бы
    const counted = items.filter((i) => !i.rule);
    if (seen.has(key)) reject('повтор');
    else if (item.rule === 'district') items.push(item);
    else if (counted.filter((i) => i.category === item.category).length >= config.context.maxPerCategory)
      reject(`лимит: не больше ${config.context.maxPerCategory} в категории`);
    else if (counted.length >= maxItems) reject(`лимит: не больше ${maxItems} фактов`);
    else items.push(item);
    seen.add(key);
  }

  const w = contextWindow(now);
  return {
    bsn: school.bsn,
    checkedAt: now.toISOString(),
    window: { publishedFrom: w.publishedFrom, plannedTo: w.plannedTo, constructionTo: w.constructionTo },
    queries: draft.queries,
    items: items.sort((a, b) => b.published.localeCompare(a.published)), // в отчёте — от новых к старым
    rejected,
  };
}
