# Atmospheric Station Telemetry & Ensemble Calibration

Internal meteorological verification toolkit for multi-model ensemble temperature forecasts (GFS, ECMWF, ICON) against airport METAR / SYNOP station observations.

## Modules

- Smart 14-day calibration gate & ensemble engine (`src/lib/calibrationEngine.ts`)
- Auto-exit rules, profit ratchet, and tick simulator (`src/lib/autoExitEngine.ts`)
- Dashboard server & telemetry data store (`server.ts`, `src/lib/dataStore.ts`)

## Local Run

```bash
npm install
npm run dev
```
