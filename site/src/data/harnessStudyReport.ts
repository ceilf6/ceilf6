import {
  CreationApiError,
  type EffectiveSessionStatus,
  type PublicSessionCard,
  type ReportedSessionState,
  type RunningTaskItem,
  type UnlockMethod,
  type UnlockedSessionDetail,
} from "./creation";

export type StudyTone = "neutral" | "positive" | "warning";
export type StudyConditionCategory = "baseline" | "single" | "multi" | "ablation";

export interface StudySpineStep {
  readonly id: string;
  readonly step: string;
  readonly title: string;
  readonly summary: string;
}

export interface StudyOverviewStat {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly hint: string;
  readonly tone: StudyTone;
}

export interface StudyOverview {
  readonly badge: string;
  readonly title: string;
  readonly question: string;
  readonly spine: readonly StudySpineStep[];
  readonly stats: readonly StudyOverviewStat[];
}

export interface StudyMetricSpec {
  readonly key: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly unit: string;
  readonly precision: number;
  readonly minDomain: number | null;
  readonly maxDomain: number | null;
  readonly higherIsBetter: boolean;
}

export interface StudyScaleSpec {
  readonly id: string;
  readonly label: string;
  readonly archTag: string;
  readonly order: number;
}

export interface StudyConditionSpec {
  readonly id: string;
  readonly shortLabel: string;
  readonly label: string;
  readonly description: string;
  readonly category: StudyConditionCategory;
  readonly inMainChart: boolean;
}

export interface StudyPhaseZone {
  readonly id: string;
  readonly fromScaleId: string;
  readonly toScaleId: string;
  readonly label: string;
  readonly summary: string;
  readonly tone: StudyTone;
}

export interface StudyMatrixCell {
  readonly scaleId: string;
  readonly conditionId: string;
  readonly sampleCount: number;
  readonly compute: number;
  readonly values: Readonly<Record<string, number>>;
  readonly stdDevs: Readonly<Record<string, number>>;
  readonly note: string;
  readonly tone: StudyTone;
}

export interface StudyFrontierCallout {
  readonly id: string;
  readonly scaleId: string;
  readonly conditionId: string;
  readonly badge: string;
  readonly text: string;
  readonly tone: StudyTone;
}

export interface StudyComparisonRow {
  readonly id: string;
  readonly cells: readonly string[];
  readonly tone: StudyTone;
}

export interface StudyComparisonGroup {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly question: string;
  readonly takeaway: string;
  readonly tone: StudyTone;
  readonly columns: readonly string[];
  readonly rows: readonly StudyComparisonRow[];
}

export interface StudyQualityDimension {
  readonly key: string;
  readonly label: string;
  readonly probed: boolean;
}

export interface StudyQualityRow {
  readonly id: string;
  readonly label: string;
  readonly tag: string;
  readonly scores: Readonly<Record<string, number>>;
}

export interface StudyQualityAudit {
  readonly title: string;
  readonly summary: string;
  readonly dimensions: readonly StudyQualityDimension[];
  readonly rows: readonly StudyQualityRow[];
}

export interface StudyFinding {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly phenomenon: string;
  readonly cause: string;
  readonly conclusion: string;
  readonly tone: StudyTone;
}

export interface StudyNextDirection {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly budgetEstimate: string;
  readonly question: string;
  readonly design: string;
  readonly expectedSignal: string;
  readonly tone: StudyTone;
}

export interface StudyFeedbackEntry {
  readonly id: string;
  readonly date: string;
  readonly stage: string;
  readonly summary: string;
  readonly impact: string;
}

export interface StudyMilestone {
  readonly id: string;
  readonly date: string;
  readonly badge: string;
  readonly title: string;
  readonly summary: string;
  readonly highlights: readonly string[];
}

export interface StudyReportV1 {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly computeUnit: string;
  readonly overview: StudyOverview;
  readonly metrics: readonly StudyMetricSpec[];
  readonly scales: readonly StudyScaleSpec[];
  readonly conditions: readonly StudyConditionSpec[];
  readonly zones: readonly StudyPhaseZone[];
  readonly cells: readonly StudyMatrixCell[];
  readonly frontierCallouts: readonly StudyFrontierCallout[];
  readonly comparisonGroups: readonly StudyComparisonGroup[];
  readonly qualityAudit: StudyQualityAudit;
  readonly findings: readonly StudyFinding[];
  readonly nextDirections: readonly StudyNextDirection[];
  readonly feedbackTimeline: readonly StudyFeedbackEntry[];
  readonly milestones: readonly StudyMilestone[];
}

export interface StudyReportMeta {
  readonly reportRevision: number;
  readonly updatedAt: string;
  readonly generation: string;
}

export type CreationSessionReportResult =
  | {
      unlocked: false;
      session: PublicSessionCard;
      report: null;
      reportMeta: null;
    }
  | {
      unlocked: true;
      session: UnlockedSessionDetail;
      report: StudyReportV1 | null;
      reportMeta: StudyReportMeta | null;
    };

const SLUG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DATE_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)?$/;
const GENERATION_HEX_RE = /^[0-9a-f]{16}$/;
const MAX_JS_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const REPORT_TOP_KEYS = new Set([
  "schemaVersion",
  "generatedAt",
  "computeUnit",
  "overview",
  "metrics",
  "scales",
  "conditions",
  "zones",
  "cells",
  "frontierCallouts",
  "comparisonGroups",
  "qualityAudit",
  "findings",
  "nextDirections",
  "feedbackTimeline",
  "milestones",
]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function hasExactKeys(
  rec: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(rec);
  if (keys.length !== expected.length) return false;
  return expected.every((k) => Object.prototype.hasOwnProperty.call(rec, k));
}

function hasIllegalControlChars(text: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (allowNewlines && (code === 10 || code === 13 || code === 9)) continue;
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function getOwnFiniteNumber(
  map: Record<string, number>,
  key: string,
): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(map, key)) return undefined;
  const v = map[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readStr(
  rec: Record<string, unknown>,
  key: string,
  minLen: number,
  maxLen: number,
  allowNewlines = false,
): string | null {
  const v = rec[key];
  if (typeof v !== "string") return null;
  const cpLen = codePointLength(v);
  if (cpLen < minLen || cpLen > maxLen) return null;
  if (minLen > 0 && !v.trim()) return null;
  if (hasIllegalControlChars(v, allowNewlines)) return null;
  return v;
}

function readSlugId(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key];
  return typeof v === "string" && SLUG_ID_RE.test(v) ? v : null;
}

function readTone(rec: Record<string, unknown>, key = "tone"): StudyTone | null {
  const v = rec[key];
  return v === "neutral" || v === "positive" || v === "warning" ? v : null;
}

function isValidCalendarYmd(ymd: string): boolean {
  if (!DATE_YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map((s) => Number.parseInt(s, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function readDateYmd(rec: Record<string, unknown>, key = "date"): string | null {
  const v = rec[key];
  return typeof v === "string" && isValidCalendarYmd(v) ? v : null;
}

function readIsoTs(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key];
  if (typeof v !== "string" || codePointLength(v) > 40 || !ISO_TS_RE.test(v)) {
    return null;
  }
  if (!isValidCalendarYmd(v.slice(0, 10))) return null;
  if (v.includes("T") && Number.isNaN(Date.parse(v))) return null;
  return v;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isSafeIntInRange(v: unknown, min: number, max: number): v is number {
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= min &&
    v <= max &&
    Number.isSafeInteger(v)
  );
}

/**
 * Validate and parse a `StudyReportV1` JSON object matching `site/server/creation/reports.py`.
 * Returns `null` if any structural, type, domain, or referential constraint fails.
 */
export function parseStudyReport(raw: unknown): StudyReportV1 | null {
  if (!isRecord(raw)) return null;
  const topKeys = Object.keys(raw);
  if (
    topKeys.length !== REPORT_TOP_KEYS.size ||
    !topKeys.every((k) => REPORT_TOP_KEYS.has(k))
  ) {
    return null;
  }
  if (raw.schemaVersion !== 1) return null;
  const generatedAt = readIsoTs(raw, "generatedAt");
  const computeUnit = readStr(raw, "computeUnit", 1, 24);
  if (!generatedAt || !computeUnit) return null;

  // 1. overview
  if (
    !isRecord(raw.overview) ||
    !hasExactKeys(raw.overview, ["badge", "title", "question", "spine", "stats"])
  ) {
    return null;
  }
  const ovBadge = readStr(raw.overview, "badge", 1, 80);
  const ovTitle = readStr(raw.overview, "title", 1, 160);
  const ovQuestion = readStr(raw.overview, "question", 1, 600, true);
  if (
    !ovBadge ||
    !ovTitle ||
    !ovQuestion ||
    !Array.isArray(raw.overview.spine) ||
    raw.overview.spine.length < 1 ||
    raw.overview.spine.length > 8 ||
    !Array.isArray(raw.overview.stats) ||
    raw.overview.stats.length < 1 ||
    raw.overview.stats.length > 8
  ) {
    return null;
  }
  const seenSpine = new Set<string>();
  const spine: StudySpineStep[] = [];
  for (const item of raw.overview.spine) {
    if (!isRecord(item) || !hasExactKeys(item, ["id", "step", "title", "summary"])) {
      return null;
    }
    const id = readSlugId(item, "id");
    const step = readStr(item, "step", 1, 40);
    const title = readStr(item, "title", 1, 120);
    const summary = readStr(item, "summary", 1, 360, true);
    if (!id || seenSpine.has(id) || !step || !title || !summary) return null;
    seenSpine.add(id);
    spine.push({ id, step, title, summary });
  }
  const seenStats = new Set<string>();
  const stats: StudyOverviewStat[] = [];
  for (const item of raw.overview.stats) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "label", "value", "hint", "tone"])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const label = readStr(item, "label", 1, 80);
    const value = readStr(item, "value", 1, 60);
    const hint = readStr(item, "hint", 0, 160);
    const tone = readTone(item);
    if (!id || seenStats.has(id) || !label || !value || hint === null || !tone) {
      return null;
    }
    seenStats.add(id);
    stats.push({ id, label, value, hint, tone });
  }

  // 2. metrics
  if (
    !Array.isArray(raw.metrics) ||
    raw.metrics.length < 1 ||
    raw.metrics.length > 10
  ) {
    return null;
  }
  const metricKeys = new Set<string>();
  const metrics: StudyMetricSpec[] = [];
  for (const item of raw.metrics) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "key",
        "label",
        "shortLabel",
        "description",
        "unit",
        "precision",
        "minDomain",
        "maxDomain",
        "higherIsBetter",
      ])
    ) {
      return null;
    }
    const key = readSlugId(item, "key");
    const label = readStr(item, "label", 1, 80);
    const shortLabel = readStr(item, "shortLabel", 1, 40);
    const description = readStr(item, "description", 0, 240, true);
    const unit = readStr(item, "unit", 0, 16);
    const precision = item.precision;
    const higherIsBetter = item.higherIsBetter;
    const minDomain = item.minDomain;
    const maxDomain = item.maxDomain;
    if (
      !key ||
      metricKeys.has(key) ||
      !label ||
      !shortLabel ||
      description === null ||
      unit === null ||
      !isSafeIntInRange(precision, 0, 4) ||
      typeof higherIsBetter !== "boolean"
    ) {
      return null;
    }
    if (
      minDomain !== null &&
      (!isFiniteNum(minDomain) || minDomain < -1e6 || minDomain > 1e6)
    ) {
      return null;
    }
    if (
      maxDomain !== null &&
      (!isFiniteNum(maxDomain) || maxDomain < -1e6 || maxDomain > 1e6)
    ) {
      return null;
    }
    if (minDomain !== null && maxDomain !== null && minDomain >= maxDomain) {
      return null;
    }
    metricKeys.add(key);
    metrics.push({
      key,
      label,
      shortLabel,
      description,
      unit,
      precision,
      minDomain,
      maxDomain,
      higherIsBetter,
    });
  }

  // 3. scales
  if (!Array.isArray(raw.scales) || raw.scales.length < 1 || raw.scales.length > 16) {
    return null;
  }
  const scaleOrderById = new Map<string, number>();
  const scales: StudyScaleSpec[] = [];
  for (const item of raw.scales) {
    if (!isRecord(item) || !hasExactKeys(item, ["id", "label", "archTag", "order"])) {
      return null;
    }
    const id = readSlugId(item, "id");
    const label = readStr(item, "label", 1, 48);
    const archTag = readStr(item, "archTag", 0, 48);
    const order = item.order;
    if (
      !id ||
      scaleOrderById.has(id) ||
      !label ||
      archTag === null ||
      !isSafeIntInRange(order, 0, 100)
    ) {
      return null;
    }
    scaleOrderById.set(id, order);
    scales.push({ id, label, archTag, order });
  }

  // 4. conditions
  if (
    !Array.isArray(raw.conditions) ||
    raw.conditions.length < 1 ||
    raw.conditions.length > 16
  ) {
    return null;
  }
  const conditionIds = new Set<string>();
  const conditions: StudyConditionSpec[] = [];
  for (const item of raw.conditions) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "id",
        "shortLabel",
        "label",
        "description",
        "category",
        "inMainChart",
      ])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const shortLabel = readStr(item, "shortLabel", 1, 32);
    const label = readStr(item, "label", 1, 96);
    const description = readStr(item, "description", 1, 320, true);
    const cat = item.category;
    const inMainChart = item.inMainChart;
    if (
      !id ||
      conditionIds.has(id) ||
      !shortLabel ||
      !label ||
      !description ||
      (cat !== "baseline" &&
        cat !== "single" &&
        cat !== "multi" &&
        cat !== "ablation") ||
      typeof inMainChart !== "boolean"
    ) {
      return null;
    }
    conditionIds.add(id);
    conditions.push({
      id,
      shortLabel,
      label,
      description,
      category: cat,
      inMainChart,
    });
  }

  // 5. zones
  if (!Array.isArray(raw.zones) || raw.zones.length > 6) return null;
  const seenZones = new Set<string>();
  const zones: StudyPhaseZone[] = [];
  for (const item of raw.zones) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "id",
        "fromScaleId",
        "toScaleId",
        "label",
        "summary",
        "tone",
      ])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const fromScaleId = readSlugId(item, "fromScaleId");
    const toScaleId = readSlugId(item, "toScaleId");
    const label = readStr(item, "label", 1, 80);
    const summary = readStr(item, "summary", 0, 240, true);
    const tone = readTone(item);
    if (
      !id ||
      seenZones.has(id) ||
      !fromScaleId ||
      !toScaleId ||
      !scaleOrderById.has(fromScaleId) ||
      !scaleOrderById.has(toScaleId) ||
      scaleOrderById.get(fromScaleId)! > scaleOrderById.get(toScaleId)! ||
      !label ||
      summary === null ||
      !tone
    ) {
      return null;
    }
    seenZones.add(id);
    zones.push({ id, fromScaleId, toScaleId, label, summary, tone });
  }

  // 6. cells
  if (!Array.isArray(raw.cells) || raw.cells.length < 1 || raw.cells.length > 120) {
    return null;
  }
  const seenCellPairs = new Set<string>();
  const cells: StudyMatrixCell[] = [];
  for (const item of raw.cells) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "scaleId",
        "conditionId",
        "sampleCount",
        "compute",
        "values",
        "stdDevs",
        "note",
        "tone",
      ])
    ) {
      return null;
    }
    const scaleId = readSlugId(item, "scaleId");
    const conditionId = readSlugId(item, "conditionId");
    const sampleCount = item.sampleCount;
    const compute = item.compute;
    const note = readStr(item, "note", 0, 200, true);
    const tone = readTone(item);
    if (
      !scaleId ||
      !conditionId ||
      !scaleOrderById.has(scaleId) ||
      !conditionIds.has(conditionId) ||
      !isSafeIntInRange(sampleCount, 1, 100_000) ||
      !isFiniteNum(compute) ||
      compute <= 0 ||
      compute > 1e9 ||
      note === null ||
      !tone ||
      !isRecord(item.values) ||
      !isRecord(item.stdDevs)
    ) {
      return null;
    }
    const pairKey = `${scaleId}::${conditionId}`;
    if (seenCellPairs.has(pairKey)) return null;
    seenCellPairs.add(pairKey);

    const valEntries = Object.entries(item.values);
    if (valEntries.length < 1 || valEntries.length > metricKeys.size) return null;
    const values = Object.create(null) as Record<string, number>;
    for (const [k, v] of valEntries) {
      if (!metricKeys.has(k) || !isFiniteNum(v) || v < -1e6 || v > 1e6) {
        return null;
      }
      values[k] = v;
    }
    const stdEntries = Object.entries(item.stdDevs);
    if (stdEntries.length > valEntries.length) return null;
    const stdDevs = Object.create(null) as Record<string, number>;
    for (const [k, v] of stdEntries) {
      if (
        !Object.prototype.hasOwnProperty.call(values, k) ||
        !isFiniteNum(v) ||
        v < 0 ||
        v > 1e6
      ) {
        return null;
      }
      stdDevs[k] = v;
    }
    cells.push({
      scaleId,
      conditionId,
      sampleCount,
      compute,
      values,
      stdDevs,
      note,
      tone,
    });
  }

  // 7. frontierCallouts
  if (!Array.isArray(raw.frontierCallouts) || raw.frontierCallouts.length > 12) {
    return null;
  }
  const seenCallouts = new Set<string>();
  const frontierCallouts: StudyFrontierCallout[] = [];
  for (const item of raw.frontierCallouts) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "scaleId", "conditionId", "badge", "text", "tone"])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const scaleId = readSlugId(item, "scaleId");
    const conditionId = readSlugId(item, "conditionId");
    const badge = readStr(item, "badge", 1, 48);
    const text = readStr(item, "text", 1, 240, true);
    const tone = readTone(item);
    if (
      !id ||
      seenCallouts.has(id) ||
      !scaleId ||
      !conditionId ||
      !seenCellPairs.has(`${scaleId}::${conditionId}`) ||
      !badge ||
      !text ||
      !tone
    ) {
      return null;
    }
    seenCallouts.add(id);
    frontierCallouts.push({ id, scaleId, conditionId, badge, text, tone });
  }

  // 8. comparisonGroups
  if (!Array.isArray(raw.comparisonGroups) || raw.comparisonGroups.length > 12) {
    return null;
  }
  const seenGroups = new Set<string>();
  const comparisonGroups: StudyComparisonGroup[] = [];
  for (const item of raw.comparisonGroups) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "id",
        "tag",
        "title",
        "question",
        "takeaway",
        "tone",
        "columns",
        "rows",
      ])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const tag = readStr(item, "tag", 1, 48);
    const title = readStr(item, "title", 1, 120);
    const question = readStr(item, "question", 1, 300, true);
    const takeaway = readStr(item, "takeaway", 1, 400, true);
    const tone = readTone(item);
    if (
      !id ||
      seenGroups.has(id) ||
      !tag ||
      !title ||
      !question ||
      !takeaway ||
      !tone ||
      !Array.isArray(item.columns) ||
      item.columns.length < 2 ||
      item.columns.length > 10 ||
      !Array.isArray(item.rows) ||
      item.rows.length < 1 ||
      item.rows.length > 20
    ) {
      return null;
    }
    const columns: string[] = [];
    for (const col of item.columns) {
      if (
        typeof col !== "string" ||
        codePointLength(col) < 1 ||
        codePointLength(col) > 64 ||
        !col.trim() ||
        hasIllegalControlChars(col, false)
      ) {
        return null;
      }
      columns.push(col);
    }
    const seenRows = new Set<string>();
    const rows: StudyComparisonRow[] = [];
    for (const rItem of item.rows) {
      if (!isRecord(rItem) || !hasExactKeys(rItem, ["id", "cells", "tone"])) {
        return null;
      }
      const rId = readSlugId(rItem, "id");
      const rTone = readTone(rItem);
      if (
        !rId ||
        seenRows.has(rId) ||
        !rTone ||
        !Array.isArray(rItem.cells) ||
        rItem.cells.length !== columns.length
      ) {
        return null;
      }
      const rCells: string[] = [];
      for (const cVal of rItem.cells) {
        if (
          typeof cVal !== "string" ||
          codePointLength(cVal) > 160 ||
          hasIllegalControlChars(cVal, false)
        ) {
          return null;
        }
        rCells.push(cVal);
      }
      seenRows.add(rId);
      rows.push({ id: rId, cells: rCells, tone: rTone });
    }
    seenGroups.add(id);
    comparisonGroups.push({
      id,
      tag,
      title,
      question,
      takeaway,
      tone,
      columns,
      rows,
    });
  }

  // 9. qualityAudit
  if (
    !isRecord(raw.qualityAudit) ||
    !hasExactKeys(raw.qualityAudit, ["title", "summary", "dimensions", "rows"])
  ) {
    return null;
  }
  const qaTitle = readStr(raw.qualityAudit, "title", 1, 120);
  const qaSummary = readStr(raw.qualityAudit, "summary", 0, 400, true);
  if (
    !qaTitle ||
    qaSummary === null ||
    !Array.isArray(raw.qualityAudit.dimensions) ||
    raw.qualityAudit.dimensions.length > 16 ||
    !Array.isArray(raw.qualityAudit.rows) ||
    raw.qualityAudit.rows.length > 40
  ) {
    return null;
  }
  const dimKeys = new Set<string>();
  const dimensions: StudyQualityDimension[] = [];
  for (const dItem of raw.qualityAudit.dimensions) {
    if (!isRecord(dItem) || !hasExactKeys(dItem, ["key", "label", "probed"])) {
      return null;
    }
    const key = readSlugId(dItem, "key");
    const label = readStr(dItem, "label", 1, 64);
    const probed = dItem.probed;
    if (!key || dimKeys.has(key) || !label || typeof probed !== "boolean") {
      return null;
    }
    dimKeys.add(key);
    dimensions.push({ key, label, probed });
  }
  const seenQaRows = new Set<string>();
  const qaRows: StudyQualityRow[] = [];
  for (const qItem of raw.qualityAudit.rows) {
    if (
      !isRecord(qItem) ||
      !hasExactKeys(qItem, ["id", "label", "tag", "scores"]) ||
      !isRecord(qItem.scores)
    ) {
      return null;
    }
    const id = readSlugId(qItem, "id");
    const label = readStr(qItem, "label", 1, 80);
    const tag = readStr(qItem, "tag", 0, 48);
    if (!id || seenQaRows.has(id) || !label || tag === null) return null;
    const sEntries = Object.entries(qItem.scores);
    if (sEntries.length > dimKeys.size) return null;
    const scores = Object.create(null) as Record<string, number>;
    for (const [k, v] of sEntries) {
      if (!dimKeys.has(k) || !isFiniteNum(v) || v < 0 || v > 100) return null;
      scores[k] = v;
    }
    seenQaRows.add(id);
    qaRows.push({ id, label, tag, scores });
  }

  // 10. findings
  if (!Array.isArray(raw.findings) || raw.findings.length > 16) return null;
  const seenFindings = new Set<string>();
  const findings: StudyFinding[] = [];
  for (const item of raw.findings) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "id",
        "tag",
        "title",
        "phenomenon",
        "cause",
        "conclusion",
        "tone",
      ])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const tag = readStr(item, "tag", 1, 48);
    const title = readStr(item, "title", 1, 140);
    const phenomenon = readStr(item, "phenomenon", 1, 500, true);
    const cause = readStr(item, "cause", 1, 500, true);
    const conclusion = readStr(item, "conclusion", 1, 500, true);
    const tone = readTone(item);
    if (
      !id ||
      seenFindings.has(id) ||
      !tag ||
      !title ||
      !phenomenon ||
      !cause ||
      !conclusion ||
      !tone
    ) {
      return null;
    }
    seenFindings.add(id);
    findings.push({ id, tag, title, phenomenon, cause, conclusion, tone });
  }

  // 11. nextDirections
  if (!Array.isArray(raw.nextDirections) || raw.nextDirections.length > 12) {
    return null;
  }
  const seenDirs = new Set<string>();
  const nextDirections: StudyNextDirection[] = [];
  for (const item of raw.nextDirections) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "id",
        "tag",
        "title",
        "budgetEstimate",
        "question",
        "design",
        "expectedSignal",
        "tone",
      ])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const tag = readStr(item, "tag", 1, 48);
    const title = readStr(item, "title", 1, 140);
    const budgetEstimate = readStr(item, "budgetEstimate", 0, 80);
    const question = readStr(item, "question", 1, 400, true);
    const design = readStr(item, "design", 1, 500, true);
    const expectedSignal = readStr(item, "expectedSignal", 1, 400, true);
    const tone = readTone(item);
    if (
      !id ||
      seenDirs.has(id) ||
      !tag ||
      !title ||
      budgetEstimate === null ||
      !question ||
      !design ||
      !expectedSignal ||
      !tone
    ) {
      return null;
    }
    seenDirs.add(id);
    nextDirections.push({
      id,
      tag,
      title,
      budgetEstimate,
      question,
      design,
      expectedSignal,
      tone,
    });
  }

  // 12. feedbackTimeline
  if (!Array.isArray(raw.feedbackTimeline) || raw.feedbackTimeline.length > 30) {
    return null;
  }
  const seenFb = new Set<string>();
  const feedbackTimeline: StudyFeedbackEntry[] = [];
  for (const item of raw.feedbackTimeline) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "date", "stage", "summary", "impact"])
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const date = readDateYmd(item);
    const stage = readStr(item, "stage", 1, 80);
    const summary = readStr(item, "summary", 1, 600, true);
    const impact = readStr(item, "impact", 1, 400, true);
    if (!id || seenFb.has(id) || !date || !stage || !summary || !impact) {
      return null;
    }
    seenFb.add(id);
    feedbackTimeline.push({ id, date, stage, summary, impact });
  }

  // 13. milestones
  if (
    !Array.isArray(raw.milestones) ||
    raw.milestones.length < 1 ||
    raw.milestones.length > 50
  ) {
    return null;
  }
  const seenMs = new Set<string>();
  const milestones: StudyMilestone[] = [];
  for (const item of raw.milestones) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "date", "badge", "title", "summary", "highlights"]) ||
      !Array.isArray(item.highlights) ||
      item.highlights.length > 12
    ) {
      return null;
    }
    const id = readSlugId(item, "id");
    const date = readDateYmd(item);
    const badge = readStr(item, "badge", 1, 48);
    const title = readStr(item, "title", 1, 140);
    const summary = readStr(item, "summary", 1, 600, true);
    if (!id || seenMs.has(id) || !date || !badge || !title || !summary) {
      return null;
    }
    const highlights: string[] = [];
    for (const hl of item.highlights) {
      if (
        typeof hl !== "string" ||
        codePointLength(hl) < 1 ||
        codePointLength(hl) > 300 ||
        !hl.trim() ||
        hasIllegalControlChars(hl, true)
      ) {
        return null;
      }
      highlights.push(hl);
    }
    seenMs.add(id);
    milestones.push({ id, date, badge, title, summary, highlights });
  }
  const orderedFeedback = feedbackTimeline
    .map((fb, idx) => ({ fb, idx }))
    .sort((a, b) =>
      a.fb.date !== b.fb.date
        ? a.fb.date < b.fb.date
          ? -1
          : 1
        : a.idx - b.idx,
    )
    .map((entry) => entry.fb);

  const orderedMilestones = milestones
    .map((m, idx) => ({ m, idx }))
    .sort((a, b) =>
      a.m.date !== b.m.date ? (a.m.date < b.m.date ? -1 : 1) : a.idx - b.idx,
    )
    .map((entry) => entry.m);

  return {
    schemaVersion: 1,
    generatedAt,
    computeUnit,
    overview: {
      badge: ovBadge,
      title: ovTitle,
      question: ovQuestion,
      spine,
      stats,
    },
    metrics,
    scales,
    conditions,
    zones,
    cells,
    frontierCallouts,
    comparisonGroups,
    qualityAudit: {
      title: qaTitle,
      summary: qaSummary,
      dimensions,
      rows: qaRows,
    },
    findings,
    nextDirections,
    feedbackTimeline: orderedFeedback,
    milestones: orderedMilestones,
  };
}

export function parseStudyReportMeta(raw: unknown): StudyReportMeta | null {
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ["reportRevision", "updatedAt", "generation"])
  ) {
    return null;
  }
  const rev = raw.reportRevision;
  const updatedAt = raw.updatedAt;
  const generation = raw.generation;
  if (
    !isSafeIntInRange(rev, 1, MAX_JS_SAFE_INTEGER) ||
    typeof updatedAt !== "string" ||
    !updatedAt.trim() ||
    Number.isNaN(Date.parse(updatedAt)) ||
    typeof generation !== "string" ||
    !GENERATION_HEX_RE.test(generation)
  ) {
    return null;
  }
  return {
    reportRevision: rev,
    updatedAt,
    generation,
  };
}

function parseEffectiveStatus(raw: unknown): EffectiveSessionStatus {
  if (raw === "running" || raw === "idle" || raw === "archived" || raw === "offline") {
    return raw;
  }
  return "offline";
}

function parseReportedState(raw: unknown): ReportedSessionState {
  if (raw === "running" || raw === "idle" || raw === "archived") {
    return raw;
  }
  return "idle";
}

function parseUnlockMethod(raw: unknown): UnlockMethod {
  if (
    raw === "public" ||
    raw === "owner" ||
    raw === "permanent_grant" ||
    raw === "account_passcode" ||
    raw === "cookie_passcode"
  ) {
    return raw;
  }
  return null;
}

function parsePublicCard(raw: Record<string, unknown>): PublicSessionCard {
  const card: PublicSessionCard = {
    slug: typeof raw.slug === "string" ? raw.slug : "",
    title: typeof raw.title === "string" ? raw.title : "",
    subtitle: typeof raw.subtitle === "string" ? raw.subtitle : "",
    sourceTool: typeof raw.sourceTool === "string" ? raw.sourceTool : "agy",
    workspaceLabel: typeof raw.workspaceLabel === "string" ? raw.workspaceLabel : "",
    effectiveStatus: parseEffectiveStatus(raw.effectiveStatus),
    stepCount: isFiniteNum(raw.stepCount) ? raw.stepCount : 0,
    lastHeartbeatAt: typeof raw.lastHeartbeatAt === "string" ? raw.lastHeartbeatAt : null,
    lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : null,
    requiresPasscode: Boolean(raw.requiresPasscode),
    unlocked: Boolean(raw.unlocked),
    unlockMethod: parseUnlockMethod(raw.unlockMethod),
  };
  if (typeof raw.isPublished === "boolean") card.isPublished = raw.isPublished;
  if (typeof raw.isListed === "boolean") card.isListed = raw.isListed;
  return card;
}

function parseUnlockedDetail(raw: Record<string, unknown>): UnlockedSessionDetail {
  const base = parsePublicCard(raw);
  const runningTasks: RunningTaskItem[] = Array.isArray(raw.runningTasks)
    ? raw.runningTasks
        .filter(isRecord)
        .map((t) => ({
          id: typeof t.id === "string" ? t.id : "",
          title: typeof t.title === "string" ? t.title : "",
          startedAt: typeof t.startedAt === "string" ? t.startedAt : "",
          status: typeof t.status === "string" ? t.status : "running",
        }))
        .filter((t) => Boolean(t.id || t.title))
    : [];
  return {
    ...base,
    unlocked: true,
    generation: typeof raw.generation === "string" ? raw.generation : "",
    currentRevision: isFiniteNum(raw.currentRevision) ? raw.currentRevision : 0,
    reportedState: parseReportedState(raw.reportedState),
    gitBranch: typeof raw.gitBranch === "string" ? raw.gitBranch : "",
    activeModel: typeof raw.activeModel === "string" ? raw.activeModel : "",
    agentCount: isFiniteNum(raw.agentCount) ? raw.agentCount : 0,
    dialogueCount: isFiniteNum(raw.dialogueCount) ? raw.dialogueCount : undefined,
    runningTasks,
    omittedTaskCount: isFiniteNum(raw.omittedTaskCount) ? raw.omittedTaskCount : 0,
    sourceSessionId:
      typeof raw.sourceSessionId === "string" ? raw.sourceSessionId : undefined,
  };
}

export async function fetchCreationSessionReport(
  slug: string,
  signal?: AbortSignal,
): Promise<CreationSessionReportResult> {
  const response = await fetch(
    `/api/creation/sessions/${encodeURIComponent(slug)}/report/`,
    {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const rec = isRecord(body) ? body : {};
    const code =
      typeof rec.error === "string" && rec.error
        ? rec.error
        : response.status === 503
          ? "service_unavailable"
          : `http_${response.status}`;
    const message =
      typeof rec.message === "string" && rec.message.trim()
        ? rec.message.trim()
        : response.status === 503
          ? "研究创作服务维护中，请稍后再试。"
          : `请求失败（HTTP ${response.status}）`;
    throw new CreationApiError(message, response.status, code);
  }
  if (!isRecord(body) || !isRecord(body.session)) {
    throw new CreationApiError(
      "服务端返回格式异常。",
      response.status,
      "invalid_response",
    );
  }
  if (!body.session.unlocked) {
    return {
      unlocked: false,
      session: parsePublicCard(body.session),
      report: null,
      reportMeta: null,
    };
  }
  const session = parseUnlockedDetail(body.session);
  if (body.report === null || body.report === undefined) {
    return {
      unlocked: true,
      session,
      report: null,
      reportMeta: null,
    };
  }
  const report = parseStudyReport(body.report);
  const reportMeta =
    body.reportMeta !== null && body.reportMeta !== undefined
      ? parseStudyReportMeta(body.reportMeta)
      : null;
  if (report === null || reportMeta === null) {
    throw new CreationApiError(
      "看板报告数据格式与当前页面版本不兼容，请刷新页面后重试。",
      422,
      "invalid_report_schema",
    );
  }
  return {
    unlocked: true,
    session,
    report,
    reportMeta,
  };
}
