import React, { useMemo, useState } from "react";
import {
  Alert,
  Box,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  Step,
  StepLabel,
  Stepper,
  Tooltip,
  Typography,
} from "@mui/material";
import { DataGrid } from "@mui/x-data-grid";
import SystematicsCard from "./SystematicsCard";
import RunTimesCard, { formatDuration } from "./RunTimesCard";
import {
  formatWithError,
  formatSIPrefix,
  formatRSD,
  formatEfficiency,
} from "../utils/formatting";
import {
  COMPACT_GRID_SX,
  HEADER_HEIGHT,
  withHeaderTooltips,
} from "../utils/dataGrid";

// The "before cuts" variants repeat the "after cuts" ones for most runs; they
// stay available in the column menu
const HIDDEN_COLUMNS = {
  samplesBeforeCuts: false,
  unweightingEfficiencyBeforeCuts: false,
};

const STATUS_COLORS = {
  done: "success",
  running: "warning",
  failed: "error",
  error: "error",
};

/** Chip color of a status; every stage still under way counts as running */
function statusColor(status) {
  if (STATUS_COLORS[status]) return STATUS_COLORS[status];
  if (status === "unknown") return "default";
  if (status.endsWith("failed")) return "error";
  return "warning";
}

// The stages of a cluster run in the order MadGraph7 goes through them; a run
// that only makes the merged gridpack stops after the second
const CLUSTER_STAGES = [
  { key: "train", label: "Train" },
  { key: "merge", label: "Merge gridpacks" },
  { key: "deploy", label: "Generate" },
  { key: "combine", label: "Combine" },
];

const CLUSTER_PASS_LABELS = {
  train: "Training jobs",
  deploy: "Generation jobs",
};

// The states of a cluster job in the order they are listed
const JOB_STATES = ["done", "running", "waiting", "failed"];

/** One labelled progress bar */
function ProgressRow({ label, value, total, detail, color = "primary" }) {
  const fraction = total > 0 ? Math.min(value / total, 1) : 0;
  return (
    <Box>
      <Stack direction="row" justifyContent="space-between">
        <Typography variant="body2">{label}</Typography>
        <Typography variant="body2" color="text.secondary">
          {detail}
        </Typography>
      </Stack>
      <LinearProgress
        variant="determinate"
        value={fraction * 100}
        color={color}
        sx={{ height: 6, borderRadius: 3, mt: 0.5 }}
      />
    </Box>
  );
}

/** How long ago a time given in seconds since the epoch was */
function formatAgo(epochSeconds) {
  const seconds = Math.max(Date.now() / 1000 - epochSeconds, 0);
  if (seconds < 60) return "less than a minute ago";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** Where a cluster run stands: its stage and the jobs of each pass */
function ClusterProgress({ cluster, runName }) {
  const stages = cluster.gridpack_only
    ? CLUSTER_STAGES.slice(0, 2)
    : CLUSTER_STAGES;
  const stageIndex = stages.findIndex((stage) => stage.key === cluster.stage);
  const activeStep =
    cluster.stage === "done" ? stages.length : Math.max(stageIndex, 0);
  const passes = Object.keys(CLUSTER_PASS_LABELS)
    .map((name) => [name, (cluster.jobs || {})[name] || []])
    .filter(([, jobs]) => jobs.length > 0);
  return (
    <Card>
      <CardContent>
        <Typography variant="h6" sx={{ mb: 2 }}>
          {cluster.gridpack_only
            ? "Cluster run (gridpack only)"
            : "Cluster run"}
        </Typography>
        <Stepper activeStep={activeStep} alternativeLabel sx={{ mb: 3 }}>
          {stages.map((stage) => (
            <Step key={stage.key}>
              <StepLabel error={cluster.failed && stage.key === cluster.stage}>
                {stage.label}
              </StepLabel>
            </Step>
          ))}
        </Stepper>
        <Stack spacing={2}>
          {passes.map(([name, jobs]) => {
            const counts = Object.fromEntries(
              JOB_STATES.map((state) => [
                state,
                jobs.filter((job) => job.state === state).length,
              ]),
            );
            const detail = JOB_STATES.filter((state) => counts[state] > 0)
              .map((state) => `${counts[state]} ${state}`)
              .join(" · ");
            return (
              <ProgressRow
                key={name}
                label={`${CLUSTER_PASS_LABELS[name]} (${jobs.length})`}
                value={counts.done}
                total={jobs.length}
                detail={detail}
                color={counts.failed > 0 ? "error" : "primary"}
              />
            );
          })}
          {passes.map(([name, jobs]) => {
            const failed = jobs.filter((job) => job.state === "failed");
            if (failed.length === 0) return null;
            const first = `Events/${runName}/cluster/${name}/job_${String(
              failed[0].index,
            ).padStart(3, "0")}/log`;
            return (
              <Alert key={`failed_${name}`} severity="error">
                {failed.length === 1 ? "Job" : "Jobs"}{" "}
                {failed.map((job) => job.index).join(", ")} of the{" "}
                {CLUSTER_PASS_LABELS[name].toLowerCase()} ended without
                finishing
                {cluster.failed
                  ? ", which stopped the run. Running it again continues it."
                  : "."}{" "}
                See {first}.
              </Alert>
            );
          })}
          {cluster.gridpack_only && (
            <Alert severity="info">
              This run only made the merged gridpack
              {cluster.gridpack
                ? `: Events/${runName}/${cluster.gridpack}`
                : ""}
              .
            </Alert>
          )}
          {cluster.stage !== "done" && cluster.last_activity && (
            <Typography variant="body2" color="text.secondary">
              Last change in the cluster directory{" "}
              {formatAgo(cluster.last_activity)}
            </Typography>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
}

/** One headline number of the run */
function SummaryItem({ label, value }) {
  return (
    <Box sx={{ minWidth: 140 }}>
      <Typography variant="caption" color="text.secondary">
        {label}
      </Typography>
      <Typography variant="h6">{value}</Typography>
    </Box>
  );
}

/**
 * Progress and health of a group of channels: the unweighted events against
 * their target, the optimization iterations and how many of the last ones
 * brought no improvement, and the events a weighting step had to drop
 */
function channelHealth(channels) {
  const sum = (key) =>
    channels.reduce((total, channel) => total + (channel[key] || 0), 0);
  const target = sum("count_target");
  return {
    progress: target > 0 ? Math.min(sum("count_unweighted") / target, 1) : null,
    done: channels.every((channel) => channel.done),
    iterations: Math.max(...channels.map((channel) => channel.iterations || 0)),
    stalledIterations: Math.max(
      ...channels.map((channel) => channel.iters_without_improvement || 0),
    ),
    invalidWeights: sum("count_invalid_step_values"),
  };
}

/** A small progress bar for a table cell */
function ProgressCell({ value, done }) {
  if (value === null || value === undefined) return "—";
  return (
    <Stack
      direction="row"
      alignItems="center"
      spacing={1}
      sx={{ height: "100%" }}
    >
      <LinearProgress
        variant="determinate"
        value={value * 100}
        color={done ? "success" : "primary"}
        sx={{ flex: 1, height: 6, borderRadius: 3 }}
      />
      <Typography variant="body2" sx={{ minWidth: 40, textAlign: "right" }}>
        {Math.round(value * 100)}%
      </Typography>
    </Stack>
  );
}

const HEALTH_COLUMNS = [
  {
    field: "progress",
    headerName: "Progress",
    description: "Unweighted events against their target",
    flex: 1,
    minWidth: 130,
    type: "number",
    renderCell: (params) => (
      <ProgressCell value={params.value} done={params.row.done} />
    ),
  },
  {
    field: "iterations",
    headerName: "Iterations",
    description:
      "Optimization iterations, and in brackets how many of the last ones brought no improvement",
    flex: 0.6,
    minWidth: 90,
    type: "number",
    renderCell: (params) =>
      params.row.stalledIterations > 0 ? (
        <span>
          {params.value}{" "}
          <Typography variant="body2" color="text.secondary" component="span">
            ({params.row.stalledIterations})
          </Typography>
        </span>
      ) : (
        String(params.value)
      ),
  },
  {
    field: "invalidWeights",
    headerName: "Invalid weights",
    description:
      "Events set to weight 0 because a weighting step gave no finite matrix element ratio",
    flex: 0.6,
    minWidth: 90,
    type: "number",
    renderCell: (params) =>
      params.value > 0 ? (
        <Typography variant="body2" color="warning.main" component="span">
          {formatSIPrefix(params.value)}
        </Typography>
      ) : (
        "0"
      ),
  },
];

function RunTab({ selectedProcess, selectedRun, runsData }) {
  const { subprocessesRows, channelsRows } = useMemo(() => {
    if (!runsData[selectedRun]) {
      return { subprocessesRows: [], channelsRows: [] };
    }

    const data = runsData[selectedRun];
    const channels = data.channels || [];
    const groupedBySubprocess = {};

    // Group channels by subprocess
    channels.forEach((channel) => {
      const subprocess = channel.subprocess || 0;
      if (!groupedBySubprocess[subprocess]) {
        groupedBySubprocess[subprocess] = [];
      }
      groupedBySubprocess[subprocess].push(channel);
    });

    // Transform subprocesses to rows
    const subprocessRows = Object.entries(groupedBySubprocess).map(
      (entry, index) => {
        const [subprocess, channelList] = entry;
        // Calculate aggregate for subprocess
        const meanValue = channelList.reduce(
          (sum, ch) => sum + (ch.mean || 0),
          0,
        );
        const errorValue = Math.sqrt(
          channelList.reduce((sum, ch) => sum + (ch.error || 0) ** 2, 0),
        );
        const countBeforeCuts = channelList.reduce(
          (sum, ch) => sum + (ch.count || 0),
          0,
        );
        const countAfterCuts = channelList.reduce(
          (sum, ch) => sum + (ch.count_after_cuts || 0),
          0,
        );
        const countBeforeCutsOpt = channelList.reduce(
          (sum, ch) => sum + (ch.count_opt || 0),
          0,
        );
        const countAfterCutsOpt = channelList.reduce(
          (sum, ch) => sum + (ch.count_after_cuts_opt || 0),
          0,
        );
        const countUnweighted = channelList.reduce(
          (sum, ch) => sum + (ch.count_unweighted || 0),
          0,
        );
        const relStdDev =
          (errorValue / meanValue) * Math.sqrt(countBeforeCutsOpt);
        const health = channelHealth(channelList);

        return {
          id: index,
          name: subprocess,
          crossSection: formatWithError(meanValue, errorValue),
          samplesBeforeCuts: formatSIPrefix(countBeforeCuts),
          samplesAfterCuts: formatSIPrefix(countAfterCuts),
          unweightedEvents: formatSIPrefix(countUnweighted),
          relativeStandardDeviation: formatRSD(relStdDev),
          unweightingEfficiencyBeforeCuts: formatEfficiency(
            countUnweighted,
            countBeforeCutsOpt,
          ),
          unweightingEfficiencyAfterCuts: formatEfficiency(
            countUnweighted,
            countAfterCutsOpt,
          ),
          ...health,
        };
      },
    );

    // Transform channels to rows
    const channelRows = channels.map((channel, index) => ({
      id: index,
      subprocess: channel.subprocess || 0,
      name: channel.name || `Channel ${index + 1}`,
      crossSection: formatWithError(channel.mean || 0, channel.error || 0),
      samplesBeforeCuts: formatSIPrefix(channel.count || 0),
      samplesAfterCuts: formatSIPrefix(channel.count_after_cuts || 0),
      unweightedEvents: formatSIPrefix(channel.count_unweighted || 0),
      relativeStandardDeviation: formatRSD(channel.rel_std_dev || 0),
      unweightingEfficiencyBeforeCuts: formatEfficiency(
        channel.count_unweighted || 0,
        channel.count_opt || 0,
      ),
      unweightingEfficiencyAfterCuts: formatEfficiency(
        channel.count_unweighted || 0,
        channel.count_after_cuts_opt || 0,
      ),
      ...channelHealth([channel]),
    }));

    return { subprocessesRows: subprocessRows, channelsRows: channelRows };
  }, [selectedRun, runsData]);

  // Headline numbers of the run, taken from the process-level aggregate
  const summary = useMemo(() => {
    const data = runsData[selectedRun] || {};
    const process = data.process || {};
    const runTimes = data.run_times || {};
    const wallTime = Object.values(runTimes).reduce(
      (total, step) => total + (step?.wall_time_sec || 0),
      0,
    );
    const hasCross =
      typeof process.mean === "number" && typeof process.error === "number";
    return {
      status: data.status || "unknown",
      crossSection: hasCross
        ? formatWithError(process.mean, process.error)
        : "—",
      unweightedEvents:
        typeof process.count_unweighted === "number"
          ? formatSIPrefix(process.count_unweighted)
          : "—",
      samples:
        typeof process.count === "number" ? formatSIPrefix(process.count) : "—",
      relStdDev:
        typeof process.rel_std_dev === "number"
          ? formatRSD(process.rel_std_dev)
          : "—",
      runTime: wallTime > 0 ? formatDuration(wallTime) : null,
      countUnweighted: process.count_unweighted,
      countTarget: process.count_target,
      invalidWeights: (data.channels || []).reduce(
        (total, channel) => total + (channel.count_invalid_step_values || 0),
        0,
      ),
      seeds:
        data.seed == null
          ? []
          : (Array.isArray(data.seed) ? data.seed : [data.seed]).map(String),
    };
  }, [selectedRun, runsData]);

  const subprocessesColumns = [
    {
      field: "name",
      headerName: "Name",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    {
      field: "crossSection",
      headerName: "Cross section",
      flex: 1,
      minWidth: 120,
      sortable: true,
    },
    {
      field: "samplesBeforeCuts",
      headerName: "Samples (before cuts)",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    {
      field: "samplesAfterCuts",
      headerName: "Samples (after cuts)",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    {
      field: "relativeStandardDeviation",
      headerName: "Relative standard deviation",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    {
      field: "unweightedEvents",
      headerName: "Unweighted events",
      flex: 1,
      minWidth: 120,
      sortable: true,
    },
    {
      field: "unweightingEfficiencyBeforeCuts",
      headerName: "Unweighting efficiency (before cuts)",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    {
      field: "unweightingEfficiencyAfterCuts",
      headerName: "Unweighting efficiency (after cuts)",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
  ];

  // what the health columns show only exists in newer MadGraph7 outputs, and
  // the target only once the survey has set it
  const { hasProgress, hasInvalidWeights } = useMemo(() => {
    const channels = runsData[selectedRun]?.channels || [];
    return {
      hasProgress: channels.some((channel) => channel.count_target > 0),
      hasInvalidWeights: channels.some(
        (channel) => channel.count_invalid_step_values > 0,
      ),
    };
  }, [selectedRun, runsData]);
  // columns the user showed or hid in the column menu keep that choice; all
  // others follow the data of the run shown
  const [visibilityOverrides, setVisibilityOverrides] = useState({});
  const columnVisibility = useMemo(
    () => ({
      ...HIDDEN_COLUMNS,
      progress: hasProgress,
      invalidWeights: hasInvalidWeights,
      ...visibilityOverrides,
    }),
    [hasProgress, hasInvalidWeights, visibilityOverrides],
  );
  // the grid hands over its whole model: keep only what the user changed in
  // it, or the defaults computed from this run would stick to every other run
  const handleVisibilityChange = (model) => {
    const fields = new Set([
      ...Object.keys(model),
      ...Object.keys(columnVisibility),
    ]);
    const changed = {};
    fields.forEach((field) => {
      const visible = model[field] ?? true;
      if (visible !== (columnVisibility[field] ?? true)) {
        changed[field] = visible;
      }
    });
    if (Object.keys(changed).length > 0) {
      setVisibilityOverrides((previous) => ({ ...previous, ...changed }));
    }
  };
  subprocessesColumns.push(...HEALTH_COLUMNS);

  const channelsColumns = [
    {
      field: "subprocess",
      headerName: "Subprocess",
      flex: 1,
      minWidth: 100,
      sortable: true,
    },
    ...subprocessesColumns,
  ];

  if (!runsData[selectedRun]) {
    return <CircularProgress />;
  }

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 3 }}>
      {/* What this run is and how it came out */}
      <Card>
        <CardContent>
          <Stack
            direction="row"
            alignItems="center"
            spacing={1.5}
            sx={{ mb: 2 }}
          >
            <Typography variant="h5">{selectedRun}</Typography>
            <Chip
              label={summary.status}
              size="small"
              color={statusColor(summary.status)}
            />
            <Typography variant="body2" color="text.secondary">
              {selectedProcess}
            </Typography>
          </Stack>
          <Box
            sx={{ display: "flex", flexWrap: "wrap", columnGap: 5, rowGap: 2 }}
          >
            <SummaryItem
              label="Cross section (pb)"
              value={summary.crossSection}
            />
            <SummaryItem
              label="Unweighted events"
              value={summary.unweightedEvents}
            />
            <SummaryItem label="Samples" value={summary.samples} />
            <SummaryItem
              label="Relative standard deviation"
              value={summary.relStdDev}
            />
            {summary.runTime && (
              <SummaryItem label="Run time" value={summary.runTime} />
            )}
            {summary.seeds.length === 1 && (
              <SummaryItem label="Seed" value={summary.seeds[0]} />
            )}
            {summary.seeds.length > 1 && (
              // a run combined from cluster jobs has one seed per job
              <Tooltip title={summary.seeds.join(", ")}>
                <Box>
                  <SummaryItem
                    label="Seeds"
                    value={`${summary.seeds.length} jobs`}
                  />
                </Box>
              </Tooltip>
            )}
          </Box>
          {summary.status !== "done" && summary.countTarget > 0 && (
            <Box sx={{ mt: 2 }}>
              <ProgressRow
                label="Unweighted events"
                value={summary.countUnweighted || 0}
                total={summary.countTarget}
                detail={`${formatSIPrefix(
                  summary.countUnweighted || 0,
                )} / ${formatSIPrefix(summary.countTarget)}`}
              />
            </Box>
          )}
          {summary.invalidWeights > 0 && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              {formatSIPrefix(summary.invalidWeights)} events were given the
              weight 0 because a weighting step had no finite matrix element
              ratio
            </Alert>
          )}
        </CardContent>
      </Card>

      {runsData[selectedRun].systematics && (
        <SystematicsCard systematics={runsData[selectedRun].systematics} />
      )}

      <RunTimesCard
        runTimes={runsData[selectedRun].run_times}
        jobCount={runsData[selectedRun].job_count}
      />

      {runsData[selectedRun].cluster && (
        <ClusterProgress
          cluster={runsData[selectedRun].cluster}
          runName={selectedRun}
        />
      )}

      {/* a cluster run only has channels once its jobs are combined */}
      {(channelsRows.length > 0 || !runsData[selectedRun].cluster) && (
        <>
          <Box>
            <Typography variant="h6" sx={{ mb: 2 }}>
              Subprocesses
            </Typography>
            <DataGrid
              rows={subprocessesRows}
              columns={withHeaderTooltips(subprocessesColumns)}
              autoHeight
              columnHeaderHeight={HEADER_HEIGHT}
              sx={COMPACT_GRID_SX}
              columnVisibilityModel={columnVisibility}
              onColumnVisibilityModelChange={handleVisibilityChange}
            />
          </Box>
          <Box>
            <Typography variant="h6" sx={{ mb: 2 }}>
              Channels
            </Typography>
            <DataGrid
              rows={channelsRows}
              columns={withHeaderTooltips(channelsColumns)}
              autoHeight
              columnHeaderHeight={HEADER_HEIGHT}
              sx={COMPACT_GRID_SX}
              columnVisibilityModel={columnVisibility}
              onColumnVisibilityModelChange={handleVisibilityChange}
            />
          </Box>
        </>
      )}
    </Box>
  );
}

export default RunTab;
