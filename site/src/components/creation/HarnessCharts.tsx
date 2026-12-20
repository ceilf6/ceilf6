import { useId, useMemo, useState } from "react";
import {
  getOwnFiniteNumber,
  type StudyConditionSpec,
  type StudyMatrixCell,
  type StudyMetricSpec,
  type StudyQualityAudit,
  type StudyReportV1,
  type StudyScaleSpec,
} from "../../data/harnessStudyReport";

const SERIES_STROKES = [
  "var(--text-muted)",
  "var(--accent-gold)",
  "var(--accent-cyan)",
  "var(--accent-violet)",
  "var(--accent-dawn)",
  "var(--accent-amber)",
] as const;

type MarkerShape = "circle" | "diamond" | "square" | "triangle" | "ring";
const SERIES_SHAPES: readonly MarkerShape[] = [
  "circle",
  "square",
  "diamond",
  "triangle",
  "ring",
];

export function formatMetricValue(
  value: number,
  metric: StudyMetricSpec,
): string {
  const fixed = value.toFixed(metric.precision);
  return metric.unit ? `${fixed}${metric.unit}` : fixed;
}

export function buildMetricYTicks(
  yMin: number,
  yMax: number,
  metric: StudyMetricSpec,
): Array<{ value: number; label: string }> {
  const rawValues = [0, 0.25, 0.5, 0.75, 1].map(
    (ratio) => yMin + (yMax - yMin) * ratio,
  );
  let prec = metric.precision;
  const formatAt = (v: number, p: number) => {
    const fixed = v.toFixed(p);
    return metric.unit ? `${fixed}${metric.unit}` : fixed;
  };
  let labels = rawValues.map((v) => formatAt(v, prec));
  while (new Set(labels).size < rawValues.length && prec < 6) {
    prec += 1;
    labels = rawValues.map((v) => formatAt(v, prec));
  }
  return rawValues.map((value, i) => ({ value, label: labels[i] }));
}

export function formatComputeValue(compute: number): string {
  if (!Number.isFinite(compute)) return "—";
  if (compute === 0) return "0";
  const abs = Math.abs(compute);
  if (abs >= 1e6 || abs < 1e-3) {
    return compute.toExponential(2);
  }
  if (abs >= 0.1) {
    return compute.toFixed(2);
  }
  return Number(compute.toPrecision(3)).toString();
}

export interface LogComputeTick {
  readonly value: number;
  readonly log: number;
  readonly label: string;
}

export function formatComputeTick(tick: number, precision = 3): string {
  if (!Number.isFinite(tick) || tick <= 0) return "0";
  if (tick >= 1e6 || tick < 1e-3) {
    return Number(tick.toPrecision(Math.max(2, precision - 1))).toExponential();
  }
  return Number(tick.toPrecision(precision)).toString();
}

export function buildLogComputeAxis(logValues: readonly number[]): {
  minLog: number;
  maxLog: number;
  ticks: LogComputeTick[];
} {
  const rawMin = logValues.length > 0 ? Math.min(...logValues) : -1;
  const rawMax = logValues.length > 0 ? Math.max(...logValues) : 1;
  const span = Math.max(0, rawMax - rawMin);
  const pad = Math.max(0.06, span * 0.12);
  const minLog = rawMin - pad;
  const maxLog = rawMax + pad;
  const totalSpan = maxLog - minLog;

  const startExp = Math.floor(minLog) - 1;
  const endExp = Math.ceil(maxLog) + 1;
  const candidateLogs: number[] = [];

  if (totalSpan > 3.5) {
    const expStep = Math.max(1, Math.ceil((endExp - startExp) / 7));
    for (let exp = Math.ceil(minLog); exp <= Math.floor(maxLog); exp += expStep) {
      candidateLogs.push(exp);
    }
  } else {
    const mults = [1, 2, 5];
    const edgeMargin = totalSpan * 0.04;
    for (let exp = startExp; exp <= endExp; exp += 1) {
      const base = 10 ** exp;
      for (const m of mults) {
        const lg = Math.log10(m * base);
        if (lg >= minLog + edgeMargin && lg <= maxLog - edgeMargin) {
          candidateLogs.push(lg);
        }
      }
    }
  }

  const minLogGap = totalSpan * 0.14;
  const spacedLogs: number[] = [];
  for (const lg of candidateLogs) {
    if (
      spacedLogs.length === 0 ||
      lg - spacedLogs[spacedLogs.length - 1] >= minLogGap
    ) {
      spacedLogs.push(lg);
    }
  }

  const finalLogs =
    spacedLogs.length >= 2
      ? spacedLogs
      : [0.2, 0.5, 0.8].map((ratio) => minLog + totalSpan * ratio);

  const values = finalLogs.map((lg) => 10 ** lg);
  let chosenPrecision = 3;
  let labels = values.map((v) => formatComputeTick(v, chosenPrecision));
  while (new Set(labels).size < values.length && chosenPrecision < 8) {
    chosenPrecision += 1;
    labels = values.map((v) => formatComputeTick(v, chosenPrecision));
  }

  return {
    minLog,
    maxLog,
    ticks: finalLogs.map((lg, idx) => ({
      value: values[idx],
      log: lg,
      label: labels[idx],
    })),
  };
}

function renderMarker(
  shape: MarkerShape,
  cx: number,
  cy: number,
  r: number,
  stroke: string,
  active: boolean,
) {
  const size = active ? r * 1.35 : r;
  const fill = shape === "ring" ? "var(--bg-deep)" : stroke;
  const strokeWidth = shape === "ring" ? 2.4 : active ? 2.2 : 1.5;
  const ringStroke = shape === "ring" ? stroke : "var(--bg-void)";

  switch (shape) {
    case "diamond":
      return (
        <polygon
          points={`${cx},${cy - size * 1.25} ${cx + size * 1.25},${cy} ${cx},${cy + size * 1.25} ${cx - size * 1.25},${cy}`}
          fill={fill}
          stroke={ringStroke}
          strokeWidth={strokeWidth}
        />
      );
    case "square":
      return (
        <rect
          x={cx - size * 0.95}
          y={cy - size * 0.95}
          width={size * 1.9}
          height={size * 1.9}
          rx={2}
          fill={fill}
          stroke={ringStroke}
          strokeWidth={strokeWidth}
        />
      );
    case "triangle":
      return (
        <polygon
          points={`${cx},${cy - size * 1.3} ${cx + size * 1.2},${cy + size} ${cx - size * 1.2},${cy + size}`}
          fill={fill}
          stroke={ringStroke}
          strokeWidth={strokeWidth}
        />
      );
    case "ring":
    case "circle":
    default:
      return (
        <circle
          cx={cx}
          cy={cy}
          r={size}
          fill={fill}
          stroke={ringStroke}
          strokeWidth={strokeWidth}
        />
      );
  }
}

export function computeMetricDomain(
  metric: StudyMetricSpec,
  values: readonly number[],
): [number, number] {
  if (metric.minDomain !== null && metric.maxDomain !== null) {
    if (values.length === 0) {
      return [metric.minDomain, metric.maxDomain];
    }
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    if (rawMin >= metric.minDomain && rawMax <= metric.maxDomain) {
      return [metric.minDomain, metric.maxDomain];
    }
    const effMin = Math.min(metric.minDomain, rawMin);
    const effMax = Math.max(metric.maxDomain, rawMax);
    const overflowPad = Math.max(1e-6, (effMax - effMin) * 0.08);
    const lo = rawMin < metric.minDomain ? rawMin - overflowPad : metric.minDomain;
    const hi = rawMax > metric.maxDomain ? rawMax + overflowPad : metric.maxDomain;
    return [lo, hi];
  }
  const rawMin = values.length > 0 ? Math.min(...values) : 0;
  const rawMax = values.length > 0 ? Math.max(...values) : 100;
  const span = rawMax - rawMin;
  const pad =
    span > 0
      ? span * 0.12
      : rawMax === 0
        ? 1
        : Math.abs(rawMax) * 0.12;

  let lo: number;
  if (metric.minDomain !== null) {
    lo = Math.min(metric.minDomain, rawMin);
  } else if (rawMin >= 0) {
    lo = 0;
  } else {
    lo = rawMin - pad;
  }

  let hi: number;
  if (metric.maxDomain !== null) {
    hi = Math.max(metric.maxDomain, rawMax);
  } else if (rawMin >= 0) {
    const fromZeroPad = (rawMax - lo) * 0.12;
    hi = rawMax + Math.max(pad, fromZeroPad);
  } else {
    hi = rawMax + pad;
  }

  if (hi <= lo) {
    const fallbackPad = pad > 0 ? pad : 1;
    if (metric.minDomain !== null && metric.maxDomain === null) {
      hi = lo + fallbackPad;
    } else if (metric.maxDomain !== null && metric.minDomain === null) {
      lo = hi - fallbackPad;
    } else {
      hi = lo + 1;
    }
  }
  return [lo, hi];
}

export function ScaleMechanismChart({
  report,
  selectedMetric,
}: {
  report: StudyReportV1;
  selectedMetric: StudyMetricSpec;
}) {
  const titleId = useId();
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const orderedScales = useMemo(
    () => [...report.scales].sort((a, b) => a.order - b.order),
    [report.scales],
  );
  const mainConditions = useMemo(
    () => report.conditions.filter((c) => c.inMainChart),
    [report.conditions],
  );
  const fullCondIdxById = useMemo(
    () => new Map(report.conditions.map((c, idx) => [c.id, idx])),
    [report.conditions],
  );

  const cellMap = useMemo(() => {
    const map = new Map<string, StudyMatrixCell>();
    for (const cell of report.cells) {
      map.set(`${cell.scaleId}::${cell.conditionId}`, cell);
    }
    return map;
  }, [report.cells]);

  const presentPoints = useMemo(() => {
    const pts: Array<{
      key: string;
      scale: StudyScaleSpec;
      scaleIdx: number;
      cond: StudyConditionSpec;
      condIdx: number;
      cell: StudyMatrixCell;
      val: number;
      std: number | undefined;
    }> = [];

    mainConditions.forEach((cond) => {
      const condIdx = fullCondIdxById.get(cond.id) ?? 0;
      orderedScales.forEach((scale, scaleIdx) => {
        const key = `${scale.id}::${cond.id}`;
        const cell = cellMap.get(key);
        if (!cell) return;
        const val = getOwnFiniteNumber(cell.values, selectedMetric.key);
        if (val === undefined) return;
        pts.push({
          key,
          scale,
          scaleIdx,
          cond,
          condIdx,
          cell,
          val,
          std: getOwnFiniteNumber(cell.stdDevs, selectedMetric.key),
        });
      });
    });
    return pts;
  }, [cellMap, fullCondIdxById, mainConditions, orderedScales, selectedMetric.key]);

  if (presentPoints.length === 0) {
    return (
      <div
        className="harness-chart-empty"
        data-testid="harness-scale-chart-empty"
      >
        当前所选指标暂无数据点。
      </div>
    );
  }

  const [yMin, yMax] = computeMetricDomain(
    selectedMetric,
    presentPoints.map((p) => p.val),
  );

  const W = 880;
  const H = 386;
  const padL = 66;
  const padR = 30;
  const padT = 44;
  const padB = 64;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const scaleCount = orderedScales.length;
  const xForIndex = (idx: number) =>
    scaleCount <= 1
      ? padL + plotW / 2
      : padL + (idx / (scaleCount - 1)) * plotW;
  const stepHalf = scaleCount <= 1 ? plotW / 2 : plotW / ((scaleCount - 1) * 2);
  const yForValue = (v: number) => {
    const clamped = Math.min(yMax, Math.max(yMin, v));
    return padT + plotH - ((clamped - yMin) / (yMax - yMin)) * plotH;
  };

  const scaleIdxById = new Map<string, number>(
    orderedScales.map((s, idx) => [s.id, idx]),
  );

  const yTicks = buildMetricYTicks(yMin, yMax, selectedMetric);

  const activePoint =
    presentPoints.find((p) => p.key === activeKey) ??
    presentPoints.reduce((best, cur) =>
      selectedMetric.higherIsBetter
        ? cur.val > best.val
          ? cur
          : best
        : cur.val < best.val
          ? cur
          : best,
    );

  return (
    <div className="harness-chart-wrap" data-testid="harness-scale-chart">
      <div className="harness-legend-row" aria-label="图表系列图例">
        {mainConditions.map((cond) => {
          const idx = fullCondIdxById.get(cond.id) ?? 0;
          const stroke = SERIES_STROKES[idx % SERIES_STROKES.length];
          const shape = SERIES_SHAPES[idx % SERIES_SHAPES.length];
          return (
            <span key={cond.id} className="harness-legend-item">
              <svg
                width="20"
                height="14"
                viewBox="0 0 20 14"
                aria-hidden="true"
              >
                <line
                  x1="1"
                  y1="7"
                  x2="19"
                  y2="7"
                  stroke={stroke}
                  strokeWidth="2"
                />
                {renderMarker(shape, 10, 7, 3.6, stroke, false)}
              </svg>
              <span>{cond.shortLabel}</span>
            </span>
          );
        })}
      </div>

      <div className="harness-svg-scroll">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="harness-svg"
          role="img"
          aria-labelledby={titleId}
        >
          <title id={titleId}>
            {selectedMetric.label} 跨规模与机制对比趋势图
          </title>

          {report.zones.map((zone) => {
            const i0 = scaleIdxById.get(zone.fromScaleId);
            const i1 = scaleIdxById.get(zone.toScaleId);
            if (i0 === undefined || i1 === undefined) return null;
            const x0 = Math.max(padL - 12, xForIndex(i0) - stepHalf * 0.86);
            const x1 = Math.min(
              padL + plotW + 12,
              xForIndex(i1) + stepHalf * 0.86,
            );
            const bandFill =
              zone.tone === "positive"
                ? "rgba(var(--accent-cyan-rgb), 0.08)"
                : zone.tone === "warning"
                  ? "rgba(var(--accent-amber-rgb), 0.08)"
                  : "rgba(var(--grid-line-rgb), 0.06)";
            const bandStroke =
              zone.tone === "positive"
                ? "rgba(var(--accent-cyan-rgb), 0.28)"
                : zone.tone === "warning"
                  ? "rgba(var(--accent-amber-rgb), 0.28)"
                  : "rgba(var(--grid-line-rgb), 0.18)";
            return (
              <g key={zone.id}>
                <rect
                  x={x0}
                  y={padT - 26}
                  width={Math.max(24, x1 - x0)}
                  height={plotH + 26}
                  rx={8}
                  fill={bandFill}
                  stroke={bandStroke}
                  strokeDasharray="3 3"
                />
                <text
                  x={(x0 + x1) / 2}
                  y={padT - 10}
                  textAnchor="middle"
                  className="harness-svg-zone-label"
                >
                  {zone.label}
                </text>
              </g>
            );
          })}

          {yTicks.map((yt, idx) => {
            const y = yForValue(yt.value);
            return (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={y}
                  x2={padL + plotW}
                  y2={y}
                  stroke="rgba(var(--grid-line-rgb), 0.16)"
                  strokeWidth="1"
                />
                <text
                  x={padL - 10}
                  y={y + 4}
                  textAnchor="end"
                  className="harness-svg-axis-label"
                >
                  {yt.label}
                </text>
              </g>
            );
          })}

          {orderedScales.map((sc, idx) => {
            const x = xForIndex(idx);
            return (
              <g key={sc.id}>
                <line
                  x1={x}
                  y1={padT}
                  x2={x}
                  y2={padT + plotH}
                  stroke="rgba(var(--grid-line-rgb), 0.1)"
                  strokeDasharray="2 4"
                />
                <text
                  x={x}
                  y={padT + plotH + 22}
                  textAnchor="middle"
                  className="harness-svg-scale-label"
                >
                  {sc.label}
                </text>
                {sc.archTag && (
                  <text
                    x={x}
                    y={padT + plotH + 40}
                    textAnchor="middle"
                    className="harness-svg-arch-label"
                  >
                    {sc.archTag}
                  </text>
                )}
              </g>
            );
          })}

          {mainConditions.map((cond) => {
            const condIdx = fullCondIdxById.get(cond.id) ?? 0;
            const stroke = SERIES_STROKES[condIdx % SERIES_STROKES.length];
            const seriesPts = presentPoints
              .filter((p) => p.cond.id === cond.id)
              .sort((a, b) => a.scaleIdx - b.scaleIdx);
            if (seriesPts.length < 2) return null;
            const d = seriesPts
              .map(
                (p, i) =>
                  `${i === 0 ? "M" : "L"} ${xForIndex(p.scaleIdx).toFixed(1)} ${yForValue(p.val).toFixed(1)}`,
              )
              .join(" ");
            return (
              <path
                key={cond.id}
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={cond.category === "baseline" ? "2" : "2.6"}
                strokeDasharray={
                  cond.category === "baseline" ? "5 4" : undefined
                }
              />
            );
          })}

          {presentPoints.map((pt) => {
            const cx = xForIndex(pt.scaleIdx);
            const cy = yForValue(pt.val);
            const stroke = SERIES_STROKES[pt.condIdx % SERIES_STROKES.length];
            const shape = SERIES_SHAPES[pt.condIdx % SERIES_SHAPES.length];
            const isSelected = activePoint.key === pt.key;
            return (
              <g
                key={pt.key}
                role="button"
                tabIndex={0}
                aria-label={`${pt.scale.label} · ${pt.cond.shortLabel}: ${formatMetricValue(pt.val, selectedMetric)}`}
                data-testid={`scale-point-${pt.scale.id}-${pt.cond.id}`}
                className="harness-svg-point"
                onMouseEnter={() => setActiveKey(pt.key)}
                onFocus={() => setActiveKey(pt.key)}
                onClick={() => setActiveKey(pt.key)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveKey(pt.key);
                  }
                }}
              >
                <circle cx={cx} cy={cy} r={14} fill="transparent" />
                {isSelected && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={10}
                    fill="none"
                    stroke={stroke}
                    strokeOpacity="0.45"
                    strokeWidth="2"
                  />
                )}
                {renderMarker(shape, cx, cy, 4.8, stroke, isSelected)}
              </g>
            );
          })}
        </svg>
      </div>

      <div
        className="harness-inspector"
        data-testid="harness-scale-point-inspector"
      >
        <div className="harness-inspector-main">
          <span className="harness-inspector-pill">
            {activePoint.scale.label}
            {activePoint.scale.archTag ? ` · ${activePoint.scale.archTag}` : ""}
          </span>
          <strong className="harness-inspector-cond">
            {activePoint.cond.label}
          </strong>
          <span className="harness-inspector-val">
            {formatMetricValue(activePoint.val, selectedMetric)}
            {activePoint.std !== undefined
              ? ` ± ${activePoint.std.toFixed(selectedMetric.precision)}${selectedMetric.unit}`
              : ""}
          </span>
          <span className="harness-inspector-meta">
            样本 {activePoint.cell.sampleCount} · 开销{" "}
            {formatComputeValue(activePoint.cell.compute)} {report.computeUnit}
          </span>
        </div>
        {activePoint.cell.note && (
          <p className="harness-inspector-note">{activePoint.cell.note}</p>
        )}
      </div>
    </div>
  );
}

export function ComputeFrontierChart({
  report,
  selectedMetric,
}: {
  report: StudyReportV1;
  selectedMetric: StudyMetricSpec;
}) {
  const titleId = useId();
  const [highlightedPair, setHighlightedPair] = useState<string | null>(null);

  const scaleById = useMemo(
    () => new Map(report.scales.map((s) => [s.id, s])),
    [report.scales],
  );
  const condById = useMemo(
    () => new Map(report.conditions.map((c, idx) => [c.id, { spec: c, idx }])),
    [report.conditions],
  );

  const points = useMemo(() => {
    return report.cells
      .map((cell) => {
        const val = getOwnFiniteNumber(cell.values, selectedMetric.key);
        const sc = scaleById.get(cell.scaleId);
        const cd = condById.get(cell.conditionId);
        if (
          val === undefined ||
          !sc ||
          !cd ||
          cell.compute <= 0
        ) {
          return null;
        }
        return {
          pairKey: `${cell.scaleId}::${cell.conditionId}`,
          cell,
          scale: sc,
          cond: cd.spec,
          condIdx: cd.idx,
          val,
          logComp: Math.log10(cell.compute),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [condById, report.cells, scaleById, selectedMetric.key]);

  const visibleCallouts = useMemo(() => {
    const presentSet = new Set(points.map((p) => p.pairKey));
    return report.frontierCallouts.filter((fc) =>
      presentSet.has(`${fc.scaleId}::${fc.conditionId}`),
    );
  }, [points, report.frontierCallouts]);

  if (points.length === 0) {
    return (
      <div
        className="harness-chart-empty"
        data-testid="harness-frontier-chart-empty"
      >
        当前所选指标暂无算力对比数据点。
      </div>
    );
  }

  const logValues = points.map((p) => p.logComp);
  const { minLog, maxLog, ticks: xTicks } = buildLogComputeAxis(logValues);
  const [yMin, yMax] = computeMetricDomain(
    selectedMetric,
    points.map((p) => p.val),
  );

  const W = 760;
  const H = 340;
  const padL = 64;
  const padR = 26;
  const padT = 24;
  const padB = 52;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xForLog = (lg: number) =>
    padL + ((lg - minLog) / (maxLog - minLog)) * plotW;
  const yForVal = (v: number) => {
    const clamped = Math.min(yMax, Math.max(yMin, v));
    return padT + plotH - ((clamped - yMin) / (yMax - yMin)) * plotH;
  };

  const yTicks = buildMetricYTicks(yMin, yMax, selectedMetric);

  const activePair =
    highlightedPair && points.some((p) => p.pairKey === highlightedPair)
      ? highlightedPair
      : visibleCallouts.length > 0
        ? `${visibleCallouts[0].scaleId}::${visibleCallouts[0].conditionId}`
        : points[0].pairKey;

  return (
    <div
      className="harness-frontier-layout"
      data-testid="harness-frontier-chart"
    >
      <div className="harness-svg-scroll">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="harness-svg"
          role="img"
          aria-labelledby={titleId}
        >
          <title id={titleId}>
            算力开销（{report.computeUnit} 对数轴）与 {selectedMetric.shortLabel}{" "}
            性价比分布图
          </title>

          {yTicks.map((yt, idx) => {
            const y = yForVal(yt.value);
            return (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={y}
                  x2={padL + plotW}
                  y2={y}
                  stroke="rgba(var(--grid-line-rgb), 0.15)"
                />
                <text
                  x={padL - 10}
                  y={y + 4}
                  textAnchor="end"
                  className="harness-svg-axis-label"
                >
                  {yt.label}
                </text>
              </g>
            );
          })}

          {xTicks.map((tk) => {
            const x = xForLog(tk.log);
            return (
              <g key={tk.label}>
                <line
                  x1={x}
                  y1={padT}
                  x2={x}
                  y2={padT + plotH}
                  stroke="rgba(var(--grid-line-rgb), 0.1)"
                  strokeDasharray="2 4"
                />
                <text
                  x={x}
                  y={padT + plotH + 20}
                  textAnchor="middle"
                  className="harness-svg-axis-label"
                  data-testid="frontier-x-tick"
                >
                  {tk.label}
                </text>
              </g>
            );
          })}

          <text
            x={padL + plotW / 2}
            y={H - 8}
            textAnchor="middle"
            className="harness-svg-arch-label"
          >
            单轨迹推理开销（{report.computeUnit}，对数刻度）
          </text>

          {report.scales.map((sc) => {
            const scPts = points
              .filter((p) => p.scale.id === sc.id && p.cond.inMainChart)
              .sort((a, b) => a.condIdx - b.condIdx);
            if (scPts.length < 2) return null;
            const d = scPts
              .map(
                (p, i) =>
                  `${i === 0 ? "M" : "L"} ${xForLog(p.logComp).toFixed(1)} ${yForVal(p.val).toFixed(1)}`,
              )
              .join(" ");
            return (
              <path
                key={sc.id}
                d={d}
                fill="none"
                stroke="rgba(var(--grid-line-rgb), 0.34)"
                strokeWidth="1.5"
              />
            );
          })}

          {points.map((pt) => {
            const cx = xForLog(pt.logComp);
            const cy = yForVal(pt.val);
            const stroke = SERIES_STROKES[pt.condIdx % SERIES_STROKES.length];
            const shape = SERIES_SHAPES[pt.condIdx % SERIES_SHAPES.length];
            const isHi = pt.pairKey === activePair;
            return (
              <g
                key={pt.pairKey}
                className="harness-svg-point"
                onMouseEnter={() => setHighlightedPair(pt.pairKey)}
                onClick={() => setHighlightedPair(pt.pairKey)}
              >
                <circle cx={cx} cy={cy} r={12} fill="transparent" />
                {isHi && (
                  <>
                    <circle
                      cx={cx}
                      cy={cy}
                      r={11}
                      fill="none"
                      stroke={stroke}
                      strokeWidth="2"
                      strokeOpacity="0.6"
                    />
                    <text
                      x={Math.min(padL + plotW - 44, Math.max(padL + 36, cx))}
                      y={Math.max(padT + 14, cy - 13)}
                      textAnchor="middle"
                      className="harness-svg-point-tag"
                    >
                      {pt.scale.label}·{pt.cond.id}
                    </text>
                  </>
                )}
                {renderMarker(shape, cx, cy, 4.6, stroke, isHi)}
              </g>
            );
          })}
        </svg>
      </div>

      {visibleCallouts.length > 0 && (
        <div
          className="harness-callout-list"
          data-testid="harness-frontier-callouts"
        >
          {visibleCallouts.map((fc) => {
            const pairKey = `${fc.scaleId}::${fc.conditionId}`;
            const isCurrent = pairKey === activePair;
            return (
              <button
                key={fc.id}
                type="button"
                data-testid={`frontier-callout-${fc.id}`}
                className={`harness-callout-btn harness-tone--${fc.tone}${
                  isCurrent ? " is-active" : ""
                }`}
                onMouseEnter={() => setHighlightedPair(pairKey)}
                onFocus={() => setHighlightedPair(pairKey)}
                onClick={() => setHighlightedPair(pairKey)}
              >
                <span className="harness-callout-badge">{fc.badge}</span>
                <span className="harness-callout-text">{fc.text}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function QualityAuditBars({ audit }: { audit: StudyQualityAudit }) {
  const [selectedRowId, setSelectedRowId] = useState<string>(
    audit.rows[0]?.id ?? "",
  );

  if (audit.dimensions.length === 0 || audit.rows.length === 0) {
    return null;
  }

  const activeRow =
    audit.rows.find((r) => r.id === selectedRowId) ?? audit.rows[0];

  return (
    <div className="harness-audit-box" data-testid="harness-quality-audit">
      <div className="harness-filter-row" role="tablist" aria-label="选择对比模型与条件">
        {audit.rows.map((row) => {
          const active = row.id === activeRow.id;
          return (
            <button
              key={row.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`harness-pill-btn${active ? " is-active" : ""}`}
              onClick={() => setSelectedRowId(row.id)}
            >
              <span>{row.label}</span>
              {row.tag && <small className="harness-pill-tag">{row.tag}</small>}
            </button>
          );
        })}
      </div>

      <div className="harness-audit-bars">
        {audit.dimensions.map((dim) => {
          const score = getOwnFiniteNumber(activeRow.scores, dim.key);
          const hasScore = score !== undefined;
          const pct = hasScore ? Math.min(100, Math.max(0, score)) : 0;
          return (
            <div key={dim.key} className="harness-audit-row">
              <div className="harness-audit-label-row">
                <span className="harness-audit-dim-name">
                  {dim.label}
                  <span
                    className={`harness-probe-chip${
                      dim.probed ? " is-probed" : " is-blind"
                    }`}
                  >
                    {dim.probed ? "探针已覆盖" : "探针未测"}
                  </span>
                </span>
                <strong className="harness-audit-score">
                  {hasScore ? `${pct.toFixed(1)}%` : "—"}
                </strong>
              </div>
              <div className="harness-audit-track" aria-hidden="true">
                <div
                  className={`harness-audit-fill${
                    dim.probed ? " is-probed" : " is-blind"
                  }`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
