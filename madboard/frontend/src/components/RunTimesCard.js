import React from "react";
import {
  Box,
  Card,
  CardContent,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from "@mui/material";
import { RUN_COLORS } from "../utils/formatting";

// The steps of a run in the order MadGraph7 goes through them; a step not
// listed here goes after them
const STEP_ORDER = ["survey", "training", "generate", "combine"];

const STEP_LABELS = {
  survey: "Survey",
  training: "MadNIS training",
  generate: "Generation",
  combine: "Combination",
};

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${Math.round(seconds % 60)} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A fraction as a percentage with two significant digits: 38%, 3.7% */
function formatShare(fraction) {
  const percent = fraction * 100;
  return `${percent >= 10 ? percent.toFixed(0) : percent.toPrecision(2)}%`;
}

function stepLabel(step) {
  return STEP_LABELS[step] || step.charAt(0).toUpperCase() + step.slice(1);
}

/**
 * Where the time of a run went: the wall and CPU time of each step, and the
 * CPU time per wall time as how many cores the step kept busy on average.
 */
function RunTimesCard({ runTimes, jobCount }) {
  const steps = Object.entries(runTimes || {})
    .filter(([, times]) => times && Number.isFinite(times.wall_time_sec))
    .sort(([a], [b]) => {
      const indexA = STEP_ORDER.indexOf(a);
      const indexB = STEP_ORDER.indexOf(b);
      return (
        (indexA === -1 ? STEP_ORDER.length : indexA) -
        (indexB === -1 ? STEP_ORDER.length : indexB)
      );
    });
  const totalWall = steps.reduce(
    (total, [, times]) => total + times.wall_time_sec,
    0,
  );
  const totalCpu = steps.reduce(
    (total, [, times]) => total + (times.cpu_time_sec || 0),
    0,
  );
  if (steps.length === 0 || totalWall <= 0) return null;

  const coresBusy = (cpu, wall) => (wall > 0 ? (cpu / wall).toFixed(1) : "—");

  return (
    <Card>
      <CardContent>
        <Typography variant="h6" sx={{ mb: jobCount > 1 ? 0 : 2 }}>
          Run time
        </Typography>
        {jobCount > 1 && (
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Summed over the {jobCount} generation jobs of the cluster run
          </Typography>
        )}
        <Box
          sx={{
            display: "flex",
            height: 12,
            borderRadius: 1,
            overflow: "hidden",
            mb: 2,
          }}
        >
          {steps.map(([step, times], index) => (
            <Tooltip
              key={step}
              title={`${stepLabel(step)}: ${formatDuration(
                times.wall_time_sec,
              )}`}
            >
              <Box
                sx={{
                  // shares, not seconds: a flex-grow summing to less than 1
                  // leaves part of the bar empty
                  flexGrow: times.wall_time_sec / totalWall,
                  flexBasis: 0,
                  minWidth: 2,
                  backgroundColor: RUN_COLORS[index % RUN_COLORS.length],
                }}
              />
            </Tooltip>
          ))}
        </Box>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Step</TableCell>
              <TableCell align="right">Wall time</TableCell>
              <TableCell align="right">Share</TableCell>
              <TableCell align="right">CPU time</TableCell>
              <TableCell align="right">Cores busy</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {steps.map(([step, times], index) => (
              <TableRow key={step}>
                <TableCell>
                  <Box
                    component="span"
                    sx={{
                      display: "inline-block",
                      width: 10,
                      height: 10,
                      borderRadius: "50%",
                      mr: 1,
                      backgroundColor: RUN_COLORS[index % RUN_COLORS.length],
                    }}
                  />
                  {stepLabel(step)}
                </TableCell>
                <TableCell align="right">
                  {formatDuration(times.wall_time_sec)}
                </TableCell>
                <TableCell align="right">
                  {formatShare(times.wall_time_sec / totalWall)}
                </TableCell>
                <TableCell align="right">
                  {formatDuration(times.cpu_time_sec || 0)}
                </TableCell>
                <TableCell align="right">
                  {coresBusy(times.cpu_time_sec || 0, times.wall_time_sec)}
                </TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell sx={{ fontWeight: 500 }}>Total</TableCell>
              <TableCell align="right" sx={{ fontWeight: 500 }}>
                {formatDuration(totalWall)}
              </TableCell>
              <TableCell align="right" />
              <TableCell align="right" sx={{ fontWeight: 500 }}>
                {formatDuration(totalCpu)}
              </TableCell>
              <TableCell align="right" sx={{ fontWeight: 500 }}>
                {coresBusy(totalCpu, totalWall)}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export default RunTimesCard;
