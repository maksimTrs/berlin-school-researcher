import { readFileSync } from 'node:fs';
import { request, type APIRequestContext } from 'playwright';
import { z } from 'zod';

const Config = z.object({
  trendYears: z.number().int().min(1),
  neighbors: z.number().int().min(0),
  // год начала учебного года, с которого ребёнок пойдёт в школу в Берлине (2027 → 2027/28); null — текущий
  entryYear: z.number().int().min(2026).nullable(),
  maxAddresses: z.number().int().min(1),
  defaultAddress: z.string(),
  viewport: z.object({ width: z.number(), height: z.number() }),
  // ручные поправки «код зоны → bsn школы» из справочника района; список — общая зона нескольких школ (gemeinsamer ESB);
  // приоритет над пространственным сопоставлением. Коды зон — слоя targetEsbLayer: сменился слой — canary сверяет их с новым
  esbOverrides: z.record(z.string(), z.union([z.string().regex(/^\d{2}[A-Z]\d{2}$/), z.array(z.string().regex(/^\d{2}[A-Z]\d{2}$/)).min(2).refine((l) => new Set(l).size === l.length, 'школа дважды в поправке')])),
  // школы без своей зоны (SESB — «überbezirkliches Angebot»), стоящие в чужой: bsn → почему, строкой в отчёт; источник — таблица в README
  // слой зон, по которому поправки сверены с источниками (таблица в README): сменился слой — canary просит пересверить
  esbOverridesLayer: z.string().regex(/^esb_\d{4}$/),
  // поправки и smoke-тесты сверены, пока слой был «(Planung)»: год начался — plannedLayerStale просит сверить с утверждённым
  checkedOnPlannedLayer: z.boolean(),
  schoolsWithoutZone: z.record(z.string().regex(/^\d{2}[A-Z]\d{2}$/), z.string().min(10)),
  // факты из официальных источников в начале отчёта (src/context.ts)
  context: z.object({
    pastMonths: z.number().int().min(1), // публикации не старше
    futureMonths: z.number().int().min(0), // план, который наступит не позже
    constructionFutureMonths: z.number().int().min(0), // стройка — на годы начальной школы вперёд; позже futureMonths — «дальний план»
    plannedMaxAgeMonths: z.number().int().min(1), // …но и сам план объявлен не раньше
    maxItems: z.number().int().min(1),
    plzMaxItemsPerSchool: z.number().int().min(1), // в отчёте по PLZ школ несколько — фактов на каждую меньше
    maxPerCategory: z.number().int().min(1),
    officialSources: z.array(z.string()).min(1), // «домен[/начало пути]», домен — с поддоменами
    mirrorHosts: z.array(z.string()), // сайты фракций с копиями официальных ответов
  }),
});

/**
 * Слой зон текущего учебного года: esb_2026 — «Einschulbereiche - Schuljahr 2026/2027» (GetCapabilities),
 * следующий — «(Planung)», ещё может измениться. Учебный год — с 1 августа по Берлину (с этого дня Schulpflicht).
 * Слоя ещё нет — preflight не пропустит, прошлогодний не подставляем.
 */
export function currentEsbLayer(now = new Date()): string {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit' })
    .format(now)
    .split('-')
    .map(Number);
  return `esb_${m >= 8 ? y : y - 1}`;
}

/**
 * Слой, по которому ищем школу: зона действует того года, когда ребёнок поступает, поэтому при переезде к будущему
 * учебному году (entryYear) — его слой, пусть ещё «(Planung)». Год уже начался или не задан — слой текущего.
 */
export function targetEsbLayer(entryYear: number | null, now = new Date()): string {
  const current = currentEsbLayer(now);
  const target = `esb_${entryYear}`;
  return entryYear !== null && target > current ? target : current;
}

/** «2027/28» по имени слоя и плановый ли он на дату `at` (учебный год ещё не начался — границы могут измениться). */
export const layerYear = (layer: string, at: Date) => {
  const y = Number(layer.slice(4));
  return { year: `${y}/${String((y + 1) % 100).padStart(2, '0')}`, planned: layer > currentEsbLayer(at) };
};

/** День по берлинскому времени (YYYY-MM-DD): с 00:00 до 02:00 по Берлину по UTC ещё вчера. */
export const berlinDay = (at: string | Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(at));

const settings = Config.parse(JSON.parse(readFileSync(new URL('../config/config.json', import.meta.url), 'utf8')));
export const config = { ...settings, esbLayer: targetEsbLayer(settings.entryYear) };

/** Слой, на котором сняты значения живых тестов `test:smoke` S1–S8 (tests/smoke.test.ts): на другом слое они пропускаются. */
export const SNAPSHOT_LAYER = 'esb_2027';

/** Значения smoke-тестов сняты на прошлом слое — проверки зон молча пропускаются; `stale` говорит снять их заново. */
export const smokeStale = (snapshot = SNAPSHOT_LAYER, current = config.esbLayer): string[] =>
  snapshot === current
    ? []
    : [`test:smoke: значения S1–S8 сняты на слое ${snapshot}, а текущий — ${current}, поэтому проверки зон пропускаются: сними значения заново в tests/smoke.test.ts и поставь SNAPSHOT_LAYER = "${current}" в src/config.ts`];

/** Имя слоя при утверждении не меняется, а границы могут: сверенное по плану 1 августа надо сверить снова. */
export const plannedLayerStale = (now = new Date(), checkedOnPlan = config.checkedOnPlannedLayer, checked = config.esbOverridesLayer): string[] =>
  checkedOnPlan && !layerYear(checked, now).planned
    ? [`слой ${checked} больше не план, а esbOverrides и test:smoke сверены по плану: сверь поправки с источниками (таблица в README), прогони npm run test:smoke и поставь checkedOnPlannedLayer: false в config/config.json`]
    : [];

export const isRemote = process.env.CLAUDE_CODE_REMOTE === 'true';

// Chromium и APIRequestContext не читают HTTPS_PROXY сами — в облачной сессии трафик идёт через прокси.
const proxyServer = process.env.HTTPS_PROXY ?? process.env.https_proxy;
export const network = {
  proxy: proxyServer ? { server: proxyServer } : undefined,
  ignoreHTTPSErrors: isRemote,
};

export function newApi(): Promise<APIRequestContext> {
  return request.newContext({ ...network, timeout: 30_000 });
}
