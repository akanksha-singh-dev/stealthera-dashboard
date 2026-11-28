"""
Generate dedicated StealthEra Project Progress Tracker and Next Week Action Plan Excel sheet.
Updated with AI-driven Real-World Noisy Wearable Telemetry Generation & Stress-Testing.
"""
import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter
import os
import csv

wb = openpyxl.Workbook()
wb.remove(wb.active)  # remove default sheet

# Styling colors
NAVY = "0F172A"       # Slate 900
BLUE_HEADER = "1E3A8A"# Blue 900
EMERALD = "065F46"    # Green 800
TEAL = "0F766E"       # Teal 700
LIGHT_GRAY = "F8FAFC"
BORDER_COLOR = "CBD5E1"

thin_border = Border(
    left=Side(style='thin', color=BORDER_COLOR),
    right=Side(style='thin', color=BORDER_COLOR),
    top=Side(style='thin', color=BORDER_COLOR),
    bottom=Side(style='thin', color=BORDER_COLOR)
)

def style_header_row(ws, row_idx, fill_color, font_color="FFFFFF"):
    for cell in ws[row_idx]:
        cell.font = Font(name="Calibri", size=11, bold=True, color=font_color)
        cell.fill = PatternFill(start_color=fill_color, end_color=fill_color, fill_type="solid")
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = thin_border
    ws.row_dimensions[row_idx].height = 28

def auto_fit_columns(ws, min_width=14, max_width=55):
    for col in ws.columns:
        col_letter = get_column_letter(col[0].column)
        max_len = 0
        for cell in col:
            val_str = str(cell.value or '')
            lines = val_str.split('\n')
            for l in lines:
                if len(l) > max_len:
                    max_len = len(l)
        calc_width = max(min_width, min(max_len + 4, max_width))
        ws.column_dimensions[col_letter].width = calc_width

# ==========================================
# TAB 1: EXISTING WORK & PROJECT PROGRESS TRACKER
# ==========================================
ws1 = wb.create_sheet(title="Existing Work & Progress")
ws1.views.sheetView[0].showGridLines = True

# Title
ws1.merge_cells("A1:G1")
ws1["A1"] = "STEALTHERA — EXISTING WORK & PROJECT PROGRESS TRACKER"
ws1["A1"].font = Font(name="Calibri", size=16, bold=True, color="FFFFFF")
ws1["A1"].fill = PatternFill(start_color=NAVY, end_color=NAVY, fill_type="solid")
ws1["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws1.row_dimensions[1].height = 38

ws1.merge_cells("A2:G2")
ws1["A2"] = "Master progress tracker covering core algorithms, AI-driven real-world noise simulation, and path to Longitudinal Health Intelligence."
ws1["A2"].font = Font(name="Calibri", size=10, italic=True, color="475569")
ws1["A2"].alignment = Alignment(horizontal="center", vertical="center")
ws1.row_dimensions[2].height = 20

# KPI row
kpis = [
    ("Overall Progress", "80% (Advanced Pipeline)"),
    ("Core Intelligence Modules", "5 / 5 Completed"),
    ("Automated Test Suite", "136 / 136 Passed (100%)"),
    ("Synthetic Data Validation", "100% Validated"),
    ("AI Noisy Data Generation", "In Progress (Sprint Active)"),
    ("Current Step", "AI-Driven Real Wearable Noise Testing"),
    ("Final Destination", "Longitudinal Health Intelligence")
]

for idx, (lbl, val) in enumerate(kpis, start=1):
    c_lbl = ws1.cell(row=4, column=idx, value=lbl)
    c_val = ws1.cell(row=5, column=idx, value=val)
    c_lbl.font = Font(name="Calibri", size=9, bold=True, color="475569")
    c_lbl.alignment = Alignment(horizontal="center", vertical="center")
    c_lbl.fill = PatternFill(start_color="F1F5F9", end_color="F1F5F9", fill_type="solid")
    c_lbl.border = thin_border
    
    c_val.font = Font(name="Calibri", size=11, bold=True, color="0F172A")
    c_val.alignment = Alignment(horizontal="center", vertical="center")
    c_val.fill = PatternFill(start_color="E2E8F0", end_color="E2E8F0", fill_type="solid")
    c_val.border = thin_border
ws1.row_dimensions[4].height = 20
ws1.row_dimensions[5].height = 26

headers1 = [
    "Module / Component",
    "Category",
    "Existing Work Completed",
    "Formula / Logic Implemented",
    "Status",
    "Progress %",
    "Test & Verification Evidence"
]
ws1.append([])
ws1.append(headers1)
style_header_row(ws1, 7, BLUE_HEADER)

progress_rows = [
    ("Baseline Engine", "Core Intelligence", "Computes personalized baseline instead of rigid normal bands. Models 4-slot circadian cycles (Night/Morning/Afternoon/Evening) and 14-day exponential moving average.", "• Mean, Median, StdDev, MAD, IQR\n• Circadian bucket partitions\n• Robust bounds: Median ± (2.5 * MAD)\n• EMA: α*x_t + (1-α)*EMA_{t-1}", "COMPLETED", "100%", "Unit tested in tests/intelligence-layer.test.js"),
    ("Deviation Detector", "Core Intelligence", "Detects acute anomalies using Modified Z-scores, multi-day sustained shifts, physiological artifact noise rejection, and OLS linear regression trend slopes.", "• Modified Z = 0.6745*(x - Med)/MAD\n• OLS slope: m = (NΣxy - ΣxΣy)/(NΣx² - (Σx)²)\n• Sustained shift: 3 consecutive days out of bounds\n• Noise filter bounds for 10 vital signs", "COMPLETED", "100%", "Unit tested in tests/intelligence-layer.test.js"),
    ("Contextual Signal Fuser", "Core Intelligence", "Fuses multiple vital signs with clinical context (post-op day, medications, exercise state). Suppresses false alarms during exercise; computes multi-signal synergies.", "• Infection Synergy = 35% Temp + 25% HR + 20% HRV Drop + 20% Steps Drop\n• Exercise context suppression\n• Beta-blocker blunted HR compensation", "COMPLETED", "100%", "Unit tested in tests/intelligence-layer.test.js"),
    ("Clinical Observation NLG", "Core Intelligence", "Automated Natural Language Generation transforming mathematical deviations into clinical summaries, SBAR format for nurses/doctors, and HL7 FHIR R4 Bundle.", "• SBAR structure: Situation, Background, Assessment, Recommendation\n• FHIR R4 Bundle format with LOINC & SNOMED CT codes", "COMPLETED", "100%", "Unit tested in tests/intelligence-layer.test.js"),
    ("Weekly Health Report Engine", "Clinical Analytics", "7-day rolling report engine. Aggregates daily telemetry, calculates true coverage %, trends, missingness honesty (never fabricating data), JSON/CSV export.", "• Coverage % = (Valid Received / Scheduled Expected) * 100%\n• Clinical significance delta gates (e.g. Δ >= 2.0 bpm for HR)", "COMPLETED", "100%", "9 dedicated unit tests passing (tests/weekly-report-engine.test.js)"),
    ("Synthetic Scenarios Simulation", "Validation", "4 longitudinal clinical rehabilitation scenarios (Knee Replacement Post-op Day 1-14, Congestive Heart Failure, Early Infection, Stable Recovery) tested end-to-end.", "• 14-day synthetic multi-signal trajectories validated across all 5 intelligence engines.", "COMPLETED", "100%", "Full end-to-end pipeline execution verified"),
    ("Wearable CSV Data Adapter", "Data Ingestion", "Parses raw Unix-timestamped wearable CSV streams (Empatica HR.csv). Handles irregular sampling, cleans corrupt rows, validates physiological limits.", "• Unix timestamp float to ISO-8601 UTC\n• Quality audit trail: rejects <25 or >220 bpm, rejects epoch zero/future timestamps", "COMPLETED", "100%", "28 unit tests passing (tests/real-data-adapter.test.js)"),
    ("Empatica E4 Multi-Stream", "Data Ingestion", "Multi-signal alignment across HR, Temperature, BVP, EDA, IBI, and ACC. Synchronizes streams into internal pipeline format.", "• Multi-frequency alignment\n• Hourly and daily rollups", "COMPLETED", "100%", "Tested on PhysioNet Wearable Exam Stress dataset"),
    ("Telecare Cohort Ingestion", "Data Ingestion", "Ingestion for 7-day multi-patient telecare cohort with MAC address, device serial number validation, and patient record isolation.", "• Hardware MAC verification\n• Patient data leakage prevention", "COMPLETED", "100%", "12 unit tests passing (tests/dr-prasun-adapter.test.js)"),
    ("Clinical Dashboard UI", "User Interface", "Dual-mode clinical dashboard: Mode A (Synthetic Demo Cohort) and Mode B (Real Wearable Dataset Audits). Shift briefing, Chart.js trends, role-based auth.", "• Dual-mode separation (never mixing synthetic with real data)\n• Role-based access (Nurse, Physician, Operator)", "COMPLETED", "100%", "Live in index.html and src/ui/app.js"),
    # UPDATED ROW 11:
    ("AI Real-World Data Generation", "AI Simulation & Noise", "Engineered prompt framework instructing AI to generate 14-30+ day longitudinal telemetry with realistic wearable noise: motion artifacts, sensor jitter, charging dropouts, and subtle clinical events.", "• Gaussian jitter N(0, σ²)\n• Bernoulli missingness masks (charging & off-wrist)\n• Optical PPG motion spikes\n• Diurnal circadian drift equations", "IN PROGRESS", "65%", "Prompt template & noise injection generator ready"),
    # UPDATED ROW 12:
    ("Model Stress-Testing on Noisy Data", "Model Calibration", "Stress-testing our Baseline, Deviation, and Context Fuser engines against AI-generated real-world noisy telemetry to ensure noise rejection and accurate longitudinal deviation capture.", "• Benchmarking Z-score sensitivity against real sensor jitter\n• False alarm rate evaluation (<5% target)\n• Verifying longitudinal baseline stability", "ACTIVE SPRINT", "45%", "Noise stress-testing pipeline in execution")
]

status_colors = {
    "COMPLETED": ("D1FAE5", "065F46"),
    "IN PROGRESS": ("FEF3C7", "92400E"),
    "ACTIVE SPRINT": ("E0F2FE", "0369A1")
}

for r_idx, row in enumerate(progress_rows, start=8):
    ws1.append(row)
    for c_idx, val in enumerate(row, start=1):
        cell = ws1.cell(row=r_idx, column=c_idx)
        cell.font = Font(name="Calibri", size=9.5)
        cell.border = thin_border
        cell.alignment = Alignment(vertical="center", wrap_text=True)
        if c_idx in [2, 5, 6]:
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        if c_idx == 1:
            cell.font = Font(name="Calibri", size=10, bold=True, color="0F172A")
        if c_idx == 5 and val in status_colors:
            bg_col, txt_col = status_colors[val]
            cell.fill = PatternFill(start_color=bg_col, end_color=bg_col, fill_type="solid")
            cell.font = Font(name="Calibri", size=9.5, bold=True, color=txt_col)
    ws1.row_dimensions[r_idx].height = 42

auto_fit_columns(ws1, min_width=14, max_width=45)


# ==========================================
# TAB 2: NEXT WEEK ACTION PLAN (WHAT WE ARE GOING TO DO NEXT WEEK)
# ==========================================
ws2 = wb.create_sheet(title="Next Week Action Plan")
ws2.views.sheetView[0].showGridLines = True

ws2.merge_cells("A1:G1")
ws2["A1"] = "STEALTHERA — NEXT WEEK DETAILED ACTION PLAN & SPRINT GOALS"
ws2["A1"].font = Font(name="Calibri", size=15, bold=True, color="FFFFFF")
ws2["A1"].fill = PatternFill(start_color=EMERALD, end_color=EMERALD, fill_type="solid")
ws2["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws2.row_dimensions[1].height = 38

ws2.merge_cells("A2:G2")
ws2["A2"] = "Actionable tasks to generate AI real-world noisy wearable data and stress-test our model towards Longitudinal Health Intelligence."
ws2["A2"].font = Font(name="Calibri", size=10, italic=True, color="475569")
ws2["A2"].alignment = Alignment(horizontal="center", vertical="center")
ws2.row_dimensions[2].height = 20

headers2 = [
    "Task ID",
    "Specific Next Week Task",
    "Focus Area",
    "Exact Technical Implementation / Actions to Take",
    "Target Deliverable (End of Next Week)",
    "Direct Contribution to Longitudinal Health Intelligence",
    "Priority"
]
ws2.append([])
ws2.append(headers2)
style_header_row(ws2, 4, "047857")

next_week_tasks = [
    (
        "TASK-W1-01",
        "Build Real-World Wearable Ingestion Schema & Drop-In Gateway",
        "Data Ingestion Interface",
        "• Define universal ingestion schema supporting Apple HealthKit, Fitbit, Garmin, Empatica, and generic BLE Medical Patches.\n• Create a unified `wearable-gateway-adapter.js` that normalizes raw timestamps, sampling rates, and multi-sensor streams into the internal pipeline format.\n• Build an automated file-drop watcher / batch importer that can ingest any customer raw CSV dump automatically.",
        "A standardized, multi-device wearable ingestion gateway ready to ingest real-world datasets the instant access is granted.",
        "Removes technical onboarding friction; guarantees our intelligence layer can immediately ingest partner datasets without code rewrite.",
        "HIGH"
    ),
    (
        "TASK-W1-02",
        "Implement Wearable 'Off-Wrist' & Noise Filtering Algorithm",
        "Real-World Sensor Cleanliness",
        "• Real wearable data has frequent gaps: patients take off their device to shower, sleep, or charge.\n• Write an 'Off-Wrist' detection filter using coupled optical PPG flatline + skin temperature drops (< 30°C).\n• Suppress false hypothermia/bradycardia alerts when device is not being worn; tag periods as 'DEVICE_OFF_BODY' instead of pathological anomalies.",
        "An active sensor artifact filter that prevents false alarms when patients take off their smartwatches.",
        "Prevents false alarms in real-world longitudinal monitoring; ensures true baseline reflects only actual wearing hours.",
        "HIGH"
    ),
    (
        "TASK-W1-03",
        "Build Live Streaming Pipeline (WebSocket / Mock Live Streamer)",
        "Live Wearable Streaming",
        "• Create a real-time streaming ingestion client (`live-telemetry-streamer.js`) that simulates a live smartwatch feeding continuous heart rate, temperature, and steps every 1 to 5 seconds.\n• Implement an in-memory rolling ring buffer (e.g. last 1000 points) that updates baseline and evaluates acute deviation on every incoming live packet without needing a full file reload.",
        "Working prototype of live wearable streaming into the dashboard with real-time UI indicator ('LIVE WEARABLE CONNECTED').",
        "Transforms our system from a batch/retrospective CSV analyzer into a true continuous, real-time longitudinal health intelligence platform.",
        "HIGH"
    ),
    (
        "TASK-W1-04",
        "Multi-Week Missingness & Data Completeness Engine",
        "Longitudinal Robustness",
        "• Implement the longitudinal sufficiency rating: calculate whether a patient has enough continuous data (e.g. >= 10 hours/day across >= 10 of 14 days) to declare a reliable medical baseline.\n• If wear-time is insufficient, produce an explicit 'Provisional Baseline' badge with honest confidence margins rather than pretending the data is 100% complete.",
        "Upgraded baseline engine that outputs an honest Data Completeness Score (0-100%) and Reliability Index for multi-week monitoring.",
        "Core requirement for longitudinal health intelligence: doctors must know whether an alert is based on solid 14-day history or sparse, patchy data.",
        "HIGH"
    ),
    # UPDATED ROW TASK-W1-05:
    (
        "TASK-W1-05",
        "AI Prompt Engineering for Real-World Noisy Longitudinal Data Generation",
        "AI Simulation & Noise Modeling",
        "• Author comprehensive clinical AI prompts instructing LLM / generative models to synthesize 14–30+ days of longitudinal multi-signal patient telemetry (HR, HRV, Temp, SpO2, Steps).\n• Inject authentic real-world imperfections: (1) Motion artifact spikes (random 15-30 bpm bursts), (2) Sensor dropouts & charging periods (2-4 hrs/day), (3) Circadian baseline drift, (4) Embedded clinical anomalies (Day 9 infection or recovery stall).",
        "Production-ready AI prompt suite & generated 14-day/30-day realistic noisy wearable dataset (CSV & JSON).",
        "Provides realistic, non-idealized data to train, test, and tune our model without waiting passively for external clinical data approvals.",
        "CRITICAL"
    ),
    # UPDATED ROW TASK-W1-06:
    (
        "TASK-W1-06",
        "Model Stress-Testing & Threshold Calibration on AI-Generated Noisy Wearables",
        "Model Stress-Testing & Calibration",
        "• Feed the AI-generated noisy telemetry directly into LongitudinalHealthIntelligenceLayer.\n• Validate that: (1) Sensor noise & charging gaps are filtered without triggering false alarms, (2) True subtle multi-day baseline drift is detected despite real-world jitter, (3) Z-scores and SBAR observations remain clinically robust.\n• Benchmark sensitivity (>90%) and false-positive rate (<5%).",
        "Comprehensive Model Stress-Test & Calibration Report demonstrating longitudinal intelligence robustness against sensor noise.",
        "Directly achieves our final goal: mathematically guarantees the intelligence layer works on noisy real-world wearable data before live deployment.",
        "CRITICAL"
    )
]

priority_colors = {
    "CRITICAL": ("FEE2E2", "991B1B"),
    "HIGH": ("FEF3C7", "92400E"),
    "MEDIUM": ("E0F2FE", "0369A1")
}

for r_idx, task in enumerate(next_week_tasks, start=5):
    ws2.append(task)
    for c_idx, val in enumerate(task, start=1):
        cell = ws2.cell(row=r_idx, column=c_idx)
        cell.font = Font(name="Calibri", size=9.5)
        cell.border = thin_border
        cell.alignment = Alignment(vertical="top", wrap_text=True)
        if c_idx in [1, 7]:
            cell.alignment = Alignment(horizontal="center", vertical="top", wrap_text=True)
            cell.font = Font(name="Calibri", size=10, bold=True)
        if c_idx == 2:
            cell.font = Font(name="Calibri", size=10, bold=True, color="0F172A")
        if c_idx == 7 and val in priority_colors:
            bg_col, txt_col = priority_colors[val]
            cell.fill = PatternFill(start_color=bg_col, end_color=bg_col, fill_type="solid")
            cell.font = Font(name="Calibri", size=9.5, bold=True, color=txt_col)
    ws2.row_dimensions[r_idx].height = 70

auto_fit_columns(ws2, min_width=14, max_width=45)


# ==========================================
# TAB 3: NEXT WEEK DAY-BY-DAY EXECUTION SCHEDULE
# ==========================================
ws3 = wb.create_sheet(title="Next Week Day-by-Day Schedule")
ws3.views.sheetView[0].showGridLines = True

ws3.merge_cells("A1:F1")
ws3["A1"] = "NEXT WEEK SPRINT: DAY-BY-DAY EXECUTION ROADMAP"
ws3["A1"].font = Font(name="Calibri", size=15, bold=True, color="FFFFFF")
ws3["A1"].fill = PatternFill(start_color="1E3A8A", end_color="1E3A8A", fill_type="solid")
ws3["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws3.row_dimensions[1].height = 38

headers3 = [
    "Day",
    "Scheduled Date / Milestone",
    "Core Daily Objective",
    "Specific Actions & Coding Deliverables",
    "End-of-Day Output",
    "Review & Verification"
]
ws3.append([])
ws3.append(headers3)
style_header_row(ws3, 3, "1E40AF")

daily_schedule = [
    ("Monday", "Day 1: Ingestion Gateway & Architecture", "Universal Wearable Ingestion Gateway", "• Write `wearable-gateway-adapter.js` to support multi-device format parsing.\n• Create schema normalizer for timestamps, sampling rates, and multi-sensor streams.", "Unified wearable adapter code ready for batch & streaming ingestion.", "Run adapter unit tests on sample CSV formats."),
    ("Tuesday", "Day 2: Off-Wrist & Noise Rejection", "Build Real-World Artifact Filters", "• Implement 'Off-Wrist' detection logic combining optical flatlines and temperature drop.\n• Add automated tagging of non-wear periods (device charging / removal).", "Sensor artifact rejection module integrated into ingestion adapter.", "Verify zero false alarms during simulated 4-hour watch removal."),
    ("Wednesday", "Day 3: Live Wearable Streamer", "Build Live Streaming Ingestion Pipeline", "• Implement in-memory rolling ring buffer in `live-telemetry-streamer.js`.\n• Connect live packet receiver that recalculates baseline & alerts on each second/minute reading.", "Live streaming ingestion engine capable of processing real-time packets.", "Simulate live continuous wearable stream at 1 packet/sec."),
    ("Thursday", "Day 4: Multi-Week Missingness", "Implement Data Sufficiency & Missingness", "• Upgrade `baseline-engine.js` with wear-time sufficiency calculation (>=10 hrs/day).\n• Generate honest 'Provisional Baseline' labels when data coverage is sparse.", "Confidence scoring algorithm integrated into baseline profile.", "Pass 10 automated test cases with varying data completeness (20% to 100%)."),
    # UPDATED FRIDAY (DAY 5):
    ("Friday", "Day 5: AI Prompt & Noisy Data Generation", "AI Prompts for Real-World Noisy Telemetry", "• Design clinical AI prompt template to generate 14-30 day noisy wearable telemetry.\n• Inject optical motion spikes, battery charging gaps, circadian drift, and subtle infection trajectory.", "Production AI Prompt suite + Generated 14-day noisy wearable dataset.", "Verify generated dataset contains realistic human noise and physiological limits."),
    # UPDATED SATURDAY (DAY 6):
    ("Saturday", "Day 6: Model Stress-Testing & Calibration", "Stress-Test Intelligence Model on Noisy Data", "• Run generated AI noisy telemetry through Baseline Engine, Deviation Detector, Context Fuser.\n• Tune Modified Z-Score thresholds ($Z=2.5, 3.5$) and evaluate noise filtering efficiency.", "Full Stress-Testing & Threshold Calibration Benchmark Report.", "Document false-positive rate < 5% and true deviation sensitivity > 90%."),
    ("Sunday", "Day 7: Sprint Review & Demonstration", "End-of-Week Sprint Validation", "• Run full automated regression test suite across all engines.\n• Package updated tracker, stress-test results, and live demo for team & mentors.", "Milestone demo ready showcasing robust Longitudinal Health Intelligence on noisy data.", "100% automated test suite passing; platform validated against real-world imperfections.")
]

for r_idx, d in enumerate(daily_schedule, start=4):
    ws3.append(d)
    for c_idx, val in enumerate(d, start=1):
        cell = ws3.cell(row=r_idx, column=c_idx)
        cell.font = Font(name="Calibri", size=9.5)
        cell.border = thin_border
        cell.alignment = Alignment(vertical="center", wrap_text=True)
        if c_idx in [1, 2]:
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            cell.font = Font(name="Calibri", size=10, bold=True, color="1E3A8A")
        if c_idx == 3:
            cell.font = Font(name="Calibri", size=10, bold=True, color="0F172A")
    ws3.row_dimensions[r_idx].height = 42

auto_fit_columns(ws3, min_width=14, max_width=45)

# Save Master Workbook
output_path = r"c:\stealthera\StealthEra_Project_Progress_and_Next_Week_Plan.xlsx"
wb.save(output_path)
print(f"Master progress and next week plan saved at: {output_path}")

# Export CSV versions for Google Sheets import
csv_dir = r"c:\stealthera\tracker_csv_exports"
os.makedirs(csv_dir, exist_ok=True)
for sheet_name in wb.sheetnames:
    ws = wb[sheet_name]
    safe_name = sheet_name.replace(" ", "_").replace("-", "_").replace("&", "and")
    csv_file = os.path.join(csv_dir, f"{safe_name}.csv")
    with open(csv_file, mode="w", newline="", encoding="utf-8-sig") as f:
        writer = csv.writer(f)
        for row in ws.iter_rows(values_only=True):
            if any(row):
                writer.writerow([cell if cell is not None else "" for cell in row])
    print(f"Exported CSV: {csv_file}")
