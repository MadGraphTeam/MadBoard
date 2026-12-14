import React, { useMemo } from "react";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Card,
  CardContent,
  Typography,
} from "@mui/material";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import { DataGrid } from "@mui/x-data-grid";
import { formatNumber, formatSIPrefix } from "../utils/formatting";
import {
  COMPACT_GRID_SX,
  HEADER_HEIGHT,
  withHeaderTooltips,
} from "../utils/dataGrid";

/** A shift relative to the nominal cross section, as a signed percentage */
function formatPercent(value, nominal) {
  const percent = ((value - nominal) / nominal) * 100;
  const sign = percent >= 0 ? "+" : "−";
  return `${sign}${Math.abs(percent).toFixed(1)}%`;
}

/** One uncertainty source: its name and the band it spans */
function UncertaintyItem({ label, detail, up, down }) {
  return (
    <Box sx={{ minWidth: 160 }}>
      <Typography variant="caption" color="text.secondary">
        {label}
      </Typography>
      <Typography variant="h6">
        {up}{" "}
        <Typography component="span" variant="h6" color="text.secondary">
          /
        </Typography>{" "}
        {down}
      </Typography>
      {detail && (
        <Typography variant="caption" color="text.secondary">
          {detail}
        </Typography>
      )}
    </Box>
  );
}

// "dyn" -1 and "alps" 1 are the nominal choices: a variation only shows what
// it changes
function describeScale(value) {
  return value === 1 || value === undefined ? "1" : String(value);
}

const VARIATION_COLUMNS = [
  { field: "id", headerName: "Weight", flex: 1, minWidth: 90 },
  { field: "mur", headerName: "μR factor", flex: 0.7, minWidth: 80 },
  { field: "muf", headerName: "μF factor", flex: 0.7, minWidth: 80 },
  { field: "dyn", headerName: "Dynamical scale", flex: 0.7, minWidth: 80 },
  {
    field: "alps",
    headerName: "Emission scale factor",
    flex: 0.7,
    minWidth: 80,
  },
  { field: "pdf", headerName: "PDF set", flex: 1.5, minWidth: 160 },
  {
    field: "crossSection",
    headerName: "Cross section (pb)",
    flex: 1,
    minWidth: 120,
    type: "number",
    valueFormatter: (value) => formatNumber(value),
  },
  {
    field: "ratio",
    headerName: "Ratio to nominal",
    flex: 1,
    minWidth: 100,
    type: "number",
    valueFormatter: (value) => (value == null ? "—" : Number(value).toFixed(4)),
  },
];

/**
 * The theory uncertainty of the total cross section, from the systematics
 * summary MadGraph7 writes into info.json: the envelopes of the scale and
 * emission scale variations, the uncertainty of each PDF set, and every
 * variation weight on its own.
 */
function SystematicsCard({ systematics }) {
  const nominal = systematics?.nominal?.cross_section;

  const rows = useMemo(
    () =>
      (systematics?.variations || []).map((variation, index) => ({
        id: variation.id ?? index,
        mur: describeScale(variation.mur),
        muf: describeScale(variation.muf),
        dyn: variation.dyn === -1 ? "—" : String(variation.dyn),
        alps: describeScale(variation.alps),
        pdf: `${variation.pdf_set} (${variation.pdf_member})`,
        crossSection: variation.cross_section,
        ratio:
          typeof variation.cross_section === "number" && nominal
            ? variation.cross_section / nominal
            : null,
      })),
    [systematics, nominal],
  );

  // nothing to say before the first events are in
  if (typeof nominal !== "number" || nominal === 0) return null;

  const { scale, emission } = systematics;
  const pdfSets = systematics.pdf || [];
  const warnings = systematics.warnings || [];

  return (
    <Card>
      <CardContent>
        <Typography variant="h6">Theory uncertainties</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Nominal cross section {formatNumber(nominal)} pb with{" "}
          {systematics.nominal.pdf_set}, from{" "}
          {formatSIPrefix(systematics.event_count)} events
        </Typography>
        <Box
          sx={{ display: "flex", flexWrap: "wrap", columnGap: 5, rowGap: 2 }}
        >
          {scale && (
            <UncertaintyItem
              label="Scale variation"
              detail={`envelope of ${scale.weight_ids.length} variations`}
              up={formatPercent(scale.max, nominal)}
              down={formatPercent(scale.min, nominal)}
            />
          )}
          {emission && (
            <UncertaintyItem
              label="Emission scale variation"
              detail={`envelope of ${emission.weight_ids.length} variations`}
              up={formatPercent(emission.max, nominal)}
              down={formatPercent(emission.min, nominal)}
            />
          )}
          {pdfSets
            .filter((set) => typeof set.uncertainty_up === "number")
            .map((set) => {
              const central =
                typeof set.central === "number" ? set.central : nominal;
              return (
                <UncertaintyItem
                  key={set.pdf_lhaid}
                  label={`PDF ${set.pdf_set}`}
                  detail={`${set.error_type}, central ${formatNumber(
                    central,
                  )} pb`}
                  up={formatPercent(central + set.uncertainty_up, central)}
                  down={formatPercent(central - set.uncertainty_down, central)}
                />
              );
            })}
        </Box>
        {warnings.length > 0 && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {warnings.map((warning, index) => (
              <div key={index}>{String(warning)}</div>
            ))}
          </Alert>
        )}
        {rows.length > 0 && (
          <Accordion
            disableGutters
            elevation={0}
            sx={{
              mt: 2,
              backgroundColor: "transparent",
              "&:before": { display: "none" },
            }}
          >
            <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ px: 0 }}>
              <Typography variant="body2">
                All {rows.length} variation weights
              </Typography>
            </AccordionSummary>
            <AccordionDetails sx={{ px: 0 }}>
              <DataGrid
                rows={rows}
                columns={withHeaderTooltips(VARIATION_COLUMNS)}
                autoHeight
                columnHeaderHeight={HEADER_HEIGHT}
                sx={COMPACT_GRID_SX}
                initialState={{
                  pagination: { paginationModel: { pageSize: 10 } },
                }}
                pageSizeOptions={[10, 25, 100]}
              />
            </AccordionDetails>
          </Accordion>
        )}
      </CardContent>
    </Card>
  );
}

export default SystematicsCard;
