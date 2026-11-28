"""
Generate 5 authentic, non-idealized longitudinal wearable telemetry datasets
filled with realistic real-world sensor noises:
- Optical PPG motion artifact spikes
- Off-wrist / charging dropouts (with ambient room temp drop & null HR)
- Circadian diurnal sinusoidal day/night rhythms
- Realistic sensor packet jitter and dropouts
- Integrated STRESS_SCORE and FATIGUE_SCORE metrics
- Real clinical trajectories (Infection, CHF, Frailty, COPD, Active Recovery)
"""

import datetime
import random
import math
import csv
import os
import json

output_dir = r"c:\stealthera\real-datasets\noisy-wearable-cohort"
os.makedirs(output_dir, exist_ok=True)

start_time = datetime.datetime(2026, 10, 10, 0, 0, 0, tzinfo=datetime.timezone.utc)

cohort_specs = [
    {
        "id": "PT-01-ORTHO",
        "name": "Martha Jenkins",
        "file": "patient_01_orthopedic_rehab_infection.csv",
        "days": 14,
        "clinical_scenario": "Post-Op Knee Replacement (TKA) with Day 9 Occult Infection",
        "base": {"hr": 64.0, "temp": 36.6, "hrv": 38.0, "spo2": 97.5, "stress": 24.0, "fatigue": 28.0, "steps": 700},
        "trajectory": "infection_day9"
    },
    {
        "id": "PT-02-CARDIAC",
        "name": "Robert Chen",
        "file": "patient_02_cardiac_chf_decompensation.csv",
        "days": 21,
        "clinical_scenario": "Congestive Heart Failure with Day 13 Fluid Overload Decompensation",
        "base": {"hr": 60.0, "temp": 36.5, "hrv": 28.0, "spo2": 95.5, "stress": 36.0, "fatigue": 42.0, "steps": 1200},
        "trajectory": "chf_day13"
    },
    {
        "id": "PT-03-FRAILTY",
        "name": "Evelyn Vance",
        "file": "patient_03_geriatric_frailty_fall_risk.csv",
        "days": 14,
        "clinical_scenario": "Senior Telecare Resident with Severe Frailty, High Fatigue & Fall Risk",
        "base": {"hr": 72.0, "temp": 36.4, "hrv": 22.0, "spo2": 94.2, "stress": 38.0, "fatigue": 55.0, "steps": 1500},
        "trajectory": "frailty_progression"
    },
    {
        "id": "PT-04-COPD",
        "name": "Arthur Kowalski",
        "file": "patient_04_copd_respiratory_distress.csv",
        "days": 14,
        "clinical_scenario": "COPD Stage III with Day 7 Acute Respiratory Exacerbation",
        "base": {"hr": 78.0, "temp": 36.6, "hrv": 25.0, "spo2": 93.0, "stress": 42.0, "fatigue": 50.0, "steps": 900},
        "trajectory": "copd_day7"
    },
    {
        "id": "PT-05-ACTIVE",
        "name": "David Miller",
        "file": "patient_05_healthy_active_recovery.csv",
        "days": 14,
        "clinical_scenario": "Athletic Knee Meniscectomy with Optimal Physiological Adaptation",
        "base": {"hr": 68.0, "temp": 36.6, "hrv": 38.0, "spo2": 98.0, "stress": 22.0, "fatigue": 24.0, "steps": 3500},
        "trajectory": "active_healthy"
    }
]

manifest = []

for spec in cohort_specs:
    records = []
    total_days = spec["days"]
    p_id = spec["id"]
    p_name = spec["name"]
    base = spec["base"]
    traj = spec["trajectory"]
    csv_file_path = os.path.join(output_dir, spec["file"])
    
    for day in range(1, total_days + 1):
        # Daily step progression / degradation
        if traj == "infection_day9":
            daily_steps = int(base["steps"] + (3200 - base["steps"]) * (1 - math.exp(-0.25 * (day - 1)))) if day < 9 else max(750, int(3000 - (day - 8) * 520))
        elif traj == "chf_day13":
            daily_steps = int(base["steps"] + 600 * (1 - math.exp(-0.15 * day))) if day < 13 else max(400, int(1600 - (day - 12) * 200))
        elif traj == "frailty_progression":
            daily_steps = max(300, int(base["steps"] - (day - 1) * 95))
        elif traj == "copd_day7":
            daily_steps = base["steps"] if day < 7 else max(250, int(base["steps"] - (day - 6) * 110))
        elif traj == "active_healthy":
            daily_steps = int(base["steps"] + (7800 - base["steps"]) * (1 - math.exp(-0.18 * (day - 1))))
        else:
            daily_steps = base["steps"]
            
        for hour in range(24):
            # Timestamp with realistic sensor transmission jitter (±2 to 14 seconds)
            sec_jitter = random.randint(-12, 14)
            current_time = start_time + datetime.timedelta(days=(day - 1), hours=hour, seconds=sec_jitter)
            iso_str = current_time.strftime("%Y-%m-%dT%H:%M:%SZ")
            
            # 1. Circadian diurnal phase: night dip between 00:00 and 06:00
            circadian_dip = math.sin((hour - 6) * math.pi / 12) # peak ~12:00-14:00, trough ~00:00-04:00
            
            # 2. Daily Device Charging / Off-Wrist Window
            # Different patients have different charging habits:
            is_charging = False
            if p_id == "PT-01-ORTHO" and hour in [19, 20]:
                is_charging = True
            elif p_id == "PT-02-CARDIAC" and (hour in [21] or (day in [7, 14] and hour in [14, 15, 16])):
                is_charging = True # Forgets watch on bedside table
            elif p_id == "PT-03-FRAILTY" and (hour in [13, 14] or hour in [20, 21]):
                is_charging = True # Sporadic wear, takes off during naps and evening
            elif p_id == "PT-04-COPD" and hour in [18, 19]:
                is_charging = True
            elif p_id == "PT-05-ACTIVE" and hour in [22]:
                is_charging = True
                
            if is_charging:
                # Device off wrist: Temperature drops to ambient room temperature (~23.0 - 25.5°C), HR/SpO2/HRV null
                records.append({
                    "timestamp": iso_str,
                    "patient_id": p_id,
                    "patient_name": p_name,
                    "post_op_day": day,
                    "resting_hr": "",
                    "temperature": round(23.8 + random.uniform(-0.6, 0.8), 2),
                    "hrv": "",
                    "spo2": "",
                    "stress_score": "",
                    "fatigue_score": "",
                    "daily_steps": daily_steps,
                    "device_model": "BP100CH-PRO",
                    "wearing_state": "DEVICE_OFF_BODY_CHARGING",
                    "notes": "Device off-body. Charging dock detected. Ambient room temperature."
                })
                continue
                
            # Random sensor packet loss (1.5% probability)
            if random.random() < 0.015:
                # Missing telemetry epoch
                continue
                
            # 3. Clinical Trajectory Progression
            hr_shift = 0.0
            temp_shift = 0.0
            hrv_shift = 0.0
            spo2_shift = 0.0
            stress_shift = 0.0
            fatigue_shift = 0.0
            clinical_note = "Normal daily living."
            
            if traj == "infection_day9" and day >= 9:
                sev = (day - 8) * 0.28
                hr_shift = sev * 7.5
                temp_shift = sev * 0.70
                hrv_shift = -sev * 8.5
                spo2_shift = -sev * 0.6
                stress_shift = sev * 18.0
                fatigue_shift = sev * 22.0
                clinical_note = f"Post-Op Day {day}: Occult surgical site infection cascade (Temp climbing, HRV depressed, Fatigue spiking)."
            elif traj == "chf_day13" and day >= 13:
                sev = (day - 12) * 0.25
                hr_shift = sev * 6.0
                temp_shift = random.gauss(0, 0.05)
                hrv_shift = -sev * 6.0
                spo2_shift = -sev * 1.4
                stress_shift = sev * 15.0
                fatigue_shift = sev * 20.0
                clinical_note = f"Day {day}: Cardiopulmonary fluid overload decompensation (Fatigue {round(base['fatigue'] + fatigue_shift)}/100, SpO2 {round(base['spo2'] + spo2_shift)}%)."
            elif traj == "frailty_progression":
                sev = day * 0.12
                hr_shift = sev * 2.0
                fatigue_shift = sev * 25.0
                stress_shift = sev * 12.0
                spo2_shift = -sev * 0.3
                clinical_note = f"Day {day}: Progressive physical exhaustion & frailty. Ambulation severely limited."
            elif traj == "copd_day7" and day >= 7:
                sev = (day - 6) * 0.30
                spo2_shift = -sev * 2.2 # Drops to 87-89%
                hr_shift = sev * 8.0     # Compensatory tachycardia
                stress_shift = sev * 22.0
                fatigue_shift = sev * 19.0
                clinical_note = f"Day {day}: Acute COPD respiratory exacerbation (SpO2 {round(base['spo2'] + spo2_shift)}%, Dyspnea stress {round(base['stress'] + stress_shift)}/100)."
            elif traj == "active_healthy":
                sev = (day - 1) * 0.08
                hr_shift = -sev * 2.5 # Resting HR improves
                hrv_shift = sev * 4.0 # Autonomic resilience improves
                stress_shift = -sev * 4.0
                fatigue_shift = -sev * 3.5
                clinical_note = f"Day {day}: Progressive positive recovery adaptation. Cardiorespiratory endurance improving."
                
            # Base values with diurnal sinusoidal curve + natural random biological jitter
            hr_val = base["hr"] + (circadian_dip * 5.2) + hr_shift + random.gauss(0, 1.6)
            temp_val = base["temp"] + (circadian_dip * 0.22) + temp_shift + random.gauss(0, 0.07)
            hrv_val = base["hrv"] - (circadian_dip * 3.5) + hrv_shift + random.gauss(0, 2.0)
            spo2_val = base["spo2"] + spo2_shift + random.gauss(0, 0.35)
            stress_val = base["stress"] + (circadian_dip * 6.0) + stress_shift + random.gauss(0, 2.5)
            fatigue_val = base["fatigue"] + (circadian_dip * 4.0) + fatigue_shift + random.gauss(0, 2.0)
            
            wearing_state = "ON_WRIST_NORMAL"
            
            # 4. Optical PPG Motion Artifact Spikes (Random bursts during active daytime hours)
            if 8 <= hour <= 18 and random.random() < 0.10:
                motion_spike = random.uniform(20.0, 38.0)
                hr_val += motion_spike
                stress_val += 15.0 # Temporary motion stress
                wearing_state = "MOTION_ARTIFACT_SPIKE"
                clinical_note = f"Transient optical PPG motion spike (+{round(motion_spike, 1)} bpm) during daytime physical movement."
                
            # 5. Scheduled Active Workout for Healthy Patient (PT exercise session at 10:00 & 16:00)
            if p_id == "PT-05-ACTIVE" and hour in [10, 16]:
                hr_val = 125.0 + random.uniform(5, 18)
                stress_val = 55.0 + random.uniform(2, 10)
                wearing_state = "SCHEDULED_EXERCISE_SESSION"
                clinical_note = "Physiological cardiovascular response to scheduled rehabilitation workout."
                
            rec = {
                "timestamp": iso_str,
                "patient_id": p_id,
                "patient_name": p_name,
                "post_op_day": day,
                "resting_hr": round(max(35, min(195, hr_val)), 1),
                "temperature": round(max(32.0, min(42.0, temp_val)), 2),
                "hrv": round(max(5, min(140, hrv_val)), 1),
                "spo2": round(max(75, min(100, spo2_val)), 1),
                "stress_score": round(max(0, min(100, stress_val)), 1),
                "fatigue_score": round(max(0, min(100, fatigue_val)), 1),
                "daily_steps": daily_steps,
                "device_model": "BP100CH-PRO",
                "wearing_state": wearing_state,
                "notes": clinical_note
            }
            records.append(rec)
            
    # Write dataset to CSV
    fieldnames = [
        "timestamp", "patient_id", "patient_name", "post_op_day",
        "resting_hr", "temperature", "hrv", "spo2",
        "stress_score", "fatigue_score", "daily_steps",
        "device_model", "wearing_state", "notes"
    ]
    with open(csv_file_path, mode="w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(records)
        
    print(f"Generated {len(records)} records for {p_name} ({p_id}) -> {csv_file_path}")
    
    manifest.append({
        "patient_id": p_id,
        "patient_name": p_name,
        "filename": spec["file"],
        "records_count": len(records),
        "days": total_days,
        "clinical_scenario": spec["clinical_scenario"]
    })

# Save Manifest JSON
manifest_path = os.path.join(output_dir, "cohort_manifest.json")
with open(manifest_path, mode="w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)

print(f"\nCohort manifest successfully saved at: {manifest_path}")
