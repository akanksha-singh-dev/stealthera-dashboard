# Wearable Longitudinal POC Dataset — Technical Test Package

DATA PROVENANCE: simulated test data, not real patient records or clinical evidence. This disclosure must remain attached when shared.

## Coverage
10 fictional participant profiles; 90 consecutive days each; 1-minute timestamped stream with Asia/Kolkata and UTC timestamps. Event logs include occurred, detected and ingested timestamps. Daily summaries are derived from the minute-level stream. Rolling baselines use prior observations only.

## Core files
- wearable_minute_stream.csv.gz — primary time-series stream: HR, HRV, SpO2, respiratory rate, wrist skin temperature, activity, signal quality, missingness, battery/network state, threshold flags and event flags.
- event_log.csv — fall/near-fall, SOS and geofence exit/re-entry event workflow records.
- threshold_alert_episodes.csv — contiguous threshold episodes derived from minute-level flags.
- daily_summary_and_longitudinal_features.csv — daily aggregates and past-only 7/28-day baselines/deviations.
- threshold_configuration.csv — example configurable thresholds; not clinical recommendations.
- BP, sleep, location, questionnaire and onboarding tables.
- ecg_integration_placeholder.csv — interface placeholder only; no raw ECG payload supplied.

## Important limitations
1-minute observations are not a true live device stream; event timestamps simulate detection and ingestion latency. Fall labels are workflow test cases, not validated fall-detection performance. Thresholds require clinical/programme approval. Wrist temperature is not core temperature. BP device estimates and cuff-style reference readings are separate. Stress/fatigue are proxies. Sleep stages are not PSG-confirmed. Location coordinates are fictional. Raw ECG is not included because no OEM raw ECG export/schema was supplied; do not infer ECG from PPG.

## Suggested POC
Ingest minute stream and patient context; validate units, timestamps, gaps and quality; establish individual baselines; detect persistent deviations; ingest event and threshold streams; return structured outputs with baseline, deviation, persistence, confidence, data completeness, reason and human-review status.
