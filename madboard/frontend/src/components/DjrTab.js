import React, { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CircularProgress,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Typography,
  useTheme,
} from "@mui/material";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatAxisTick, RUN_COLORS } from "../utils/formatting";
import ChartTooltip from "./ChartTooltip";

const DJR_SUFFIX = "_djrs.dat";

/** Whether a run has differential jet rates from a shower of merged events */
export function hasDjrFiles(runInfo) {
  return Boolean(
    runInfo &&
      Array.isArray(runInfo.files) &&
      runInfo.files.some((file) => file.endsWith(DJR_SUFFIX)),
  );
}

/** "log10(d01/GeV)" -> "0 → 1 jets": the transition a jet rate measures */
function djrTitle(name) {
  const match = name.match(/d(\d)(\d)/);
  return match ? `DJR ${match[1]} → ${match[2]} jets` : name;
}

/**
 * The points of one histogram as a step line: the value per unit of the
 * observable, with its statistical band and optionally another band, plus a
 * last point closing the final bin.
 */
function stepPoints(histogram, band) {
  const points = histogram.values.map((value, index) => {
    const width = histogram.xmax[index] - histogram.xmin[index] || 1;
    const error = histogram.errors[index] || 0;
    const point = {
      x: histogram.xmin[index],
      y: value / width,
      yError: [(value - error) / width, (value + error) / width],
    };
    if (band) {
      point.ySyst = [band.min[index] / width, band.max[index] / width];
    }
    return point;
  });
  const last = points[points.length - 1];
  if (last)
    points.push({ ...last, x: histogram.xmax[histogram.xmax.length - 1] });
  return points;
}

/** The sum of the jet samples, for files that hold no whole-sample histogram */
function sumHistograms(histograms) {
  const first = histograms[0];
  return {
    ...first,
    jet_sample: null,
    values: first.values.map((_, index) =>
      histograms.reduce((total, h) => total + (h.values[index] || 0), 0),
    ),
    errors: first.errors.map((_, index) =>
      Math.sqrt(
        histograms.reduce((total, h) => total + (h.errors[index] || 0) ** 2, 0),
      ),
    ),
    bands: {},
  };
}

/**
 * Values that cannot be drawn on a log axis left out. A band whose lower edge
 * is not positive goes as a whole: half a band is drawn down to the axis.
 */
function forLogScale(points) {
  const positive = (value) => (value > 0 ? value : null);
  const band = (edges) =>
    edges && edges[0] > 0 && edges[1] > 0 ? edges : [null, null];
  return points.map((point) => ({
    ...point,
    y: positive(point.y),
    yError: band(point.yError),
    ySyst: point.ySyst && band(point.ySyst),
  }));
}

function DjrChart({ name, histograms }) {
  const [scale, setScale] = useState("log");
  // the total is the curve that matters: drawn in the text color, it stands
  // out against the jet samples in the light and the dark theme alike
  const totalColor = useTheme().palette.text.primary;

  const series = useMemo(() => {
    const samples = histograms
      .filter((h) => h.jet_sample !== null)
      .sort((a, b) => a.jet_sample - b.jet_sample);
    const total =
      histograms.find((h) => h.jet_sample === null) ||
      (samples.length > 0 ? sumHistograms(samples) : null);
    const result = samples.map((histogram, index) => ({
      key: `sample_${histogram.jet_sample}`,
      label: `${histogram.jet_sample} jet sample`,
      color: RUN_COLORS[index % RUN_COLORS.length],
      points: stepPoints(histogram),
      total: false,
    }));
    if (total) {
      result.push({
        key: "total",
        label: "Total",
        color: totalColor,
        points: stepPoints(total, total.bands.merging),
        total: true,
      });
    }
    return result;
  }, [histograms, totalColor]);

  const hasMergingBand = series.some(
    (s) => s.total && s.points.some((point) => point.ySyst),
  );

  return (
    <Card>
      <CardContent>
        <Stack
          direction="row"
          justifyContent="space-between"
          alignItems="center"
          sx={{ mb: 2 }}
        >
          <Typography variant="h6">{djrTitle(name)}</Typography>
          <Button
            variant="outlined"
            size="small"
            onClick={() => setScale(scale === "log" ? "linear" : "log")}
          >
            {scale === "linear" ? "Switch to Log" : "Switch to Linear"}
          </Button>
        </Stack>
        <ResponsiveContainer width="100%" height={380}>
          <ComposedChart>
            <CartesianGrid opacity={0.5} />
            <XAxis
              dataKey="x"
              type="number"
              domain={["dataMin", "dataMax"]}
              tickFormatter={formatAxisTick}
              label={{
                value: name,
                position: "insideBottomRight",
                offset: -5,
              }}
            />
            <YAxis
              scale={scale}
              domain={[scale === "log" ? "auto" : 0, "auto"]}
              allowDataOverflow={scale === "log"}
              tickFormatter={formatAxisTick}
              width={70}
              label={{
                value: "dσ/dlog₁₀d (pb)",
                angle: -90,
                position: "insideLeft",
              }}
            />
            <Tooltip content={<ChartTooltip xLabel={name} />} />
            <Legend wrapperStyle={{ paddingTop: 16 }} />
            {series.flatMap((s) => {
              const data = scale === "log" ? forLogScale(s.points) : s.points;
              return [
                s.total && hasMergingBand && (
                  <Area
                    key={`syst_${s.key}`}
                    type="stepAfter"
                    dataKey="ySyst"
                    data={data}
                    stroke="none"
                    fill={s.color}
                    fillOpacity={0.1}
                    isAnimationActive={false}
                    legendType="none"
                  />
                ),
                <Area
                  key={`error_${s.key}`}
                  type="stepAfter"
                  dataKey="yError"
                  data={data}
                  stroke="none"
                  fill={s.color}
                  fillOpacity={0.2}
                  isAnimationActive={false}
                  legendType="none"
                />,
                <Line
                  key={`line_${s.key}`}
                  type="stepAfter"
                  dataKey="y"
                  data={data}
                  name={s.label}
                  stroke={s.color}
                  strokeWidth={s.total ? 2 : 1.5}
                  strokeDasharray={s.total ? undefined : "5 3"}
                  dot={false}
                  isAnimationActive={false}
                />,
              ].filter(Boolean);
            })}
          </ComposedChart>
        </ResponsiveContainer>
        {hasMergingBand && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: "block", mt: 1 }}
          >
            Lighter band around the total: merging scale variation.
          </Typography>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The differential jet rates of a merged sample after the shower, split by
 * the number of matrix-element jets the events came from: a smooth total
 * across the merging scale is the standard check of the merging.
 */
function DjrTab({ selectedProcess, selectedRun, runsData }) {
  const runsWithDjrs = useMemo(
    () => Object.keys(runsData).filter((run) => hasDjrFiles(runsData[run])),
    [runsData],
  );
  const [chosenRun, setChosenRun] = useState(null);
  const run =
    chosenRun && runsWithDjrs.includes(chosenRun)
      ? chosenRun
      : runsWithDjrs.includes(selectedRun)
        ? selectedRun
        : runsWithDjrs[0];

  const [djrs, setDjrs] = useState(null);
  const [error, setError] = useState(null);
  const [chosenTag, setChosenTag] = useState(null);

  useEffect(() => {
    if (!run) return;
    let cancelled = false;
    setDjrs(null);
    setError(null);
    fetch(`/api/processes/${selectedProcess}/runs/${run}/djrs`)
      .then((response) => {
        if (!response.ok) throw new Error("Failed to load the jet rates");
        return response.json();
      })
      .then((data) => !cancelled && setDjrs(data.djrs || []))
      .catch((err) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [selectedProcess, run]);

  const entry = useMemo(() => {
    if (!djrs || djrs.length === 0) return null;
    return djrs.find((d) => d.tag === chosenTag) || djrs[0];
  }, [djrs, chosenTag]);

  // the histograms of one observable together, in the order of the file
  const byName = useMemo(() => {
    const groups = new Map();
    (entry?.histograms || []).forEach((histogram) => {
      if (!groups.has(histogram.name)) groups.set(histogram.name, []);
      groups.get(histogram.name).push(histogram);
    });
    return [...groups.entries()];
  }, [entry]);

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <Card>
        <CardContent>
          <Typography variant="h6">Differential jet rates</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            After the shower, by the number of jets of the matrix element the
            events come from. The total should be smooth across the merging
            scale.
          </Typography>
          <Stack direction="row" spacing={2}>
            <FormControl size="small" sx={{ minWidth: 160 }}>
              <InputLabel id="djr-run-label">Run</InputLabel>
              <Select
                labelId="djr-run-label"
                label="Run"
                value={run || ""}
                onChange={(event) => setChosenRun(event.target.value)}
              >
                {runsWithDjrs.map((name) => (
                  <MenuItem key={name} value={name}>
                    {name}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            {djrs && djrs.length > 1 && (
              <FormControl size="small" sx={{ minWidth: 160 }}>
                <InputLabel id="djr-tag-label">Shower</InputLabel>
                <Select
                  labelId="djr-tag-label"
                  label="Shower"
                  value={entry?.tag || ""}
                  onChange={(event) => setChosenTag(event.target.value)}
                >
                  {djrs.map((d) => (
                    <MenuItem key={d.tag} value={d.tag}>
                      {d.tag}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}
          </Stack>
        </CardContent>
      </Card>

      {error && <Alert severity="error">{error}</Alert>}
      {!error && djrs === null && <CircularProgress />}
      {djrs && djrs.length === 0 && (
        <Alert severity="info">The jet rates of {run} could not be read.</Alert>
      )}

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr", lg: "repeat(2, 1fr)" },
          gap: 3,
        }}
      >
        {byName.map(([name, histograms]) => (
          <DjrChart
            key={`${entry.tag}_${name}`}
            name={name}
            histograms={histograms}
          />
        ))}
      </Box>
    </Box>
  );
}

export default DjrTab;
