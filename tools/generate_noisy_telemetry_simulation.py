"""
Generate realistic 14-day longitudinal wearable telemetry with real-world noise:
1. Motion artifacts (sudden PPG spikes)
2. Off-wrist battery charging gaps (2-3 hours/day with temp drop and missing HR)
3. Circadian diurnal rhythm (sinusoidal night dip)
4. Insidious Post-Op Day 9 Infection Drift (HR up, Temp up, HRV down, Steps down)
"""
import datetime
import random
import math
import csv
import os

output_path = r"c:\stealthera\real-datasets\simulated_noisy_wearable_14day.csv"
os.makedirs(os.path.dirname(output_path), exist_ok=True)

start_time = datetime.datetime(2026, 10, 15, 0, 0, 0, tzinfo=datetime.timezone.utc)
total_days = 14
records = []

# Baseline parameters for 68-yo post-op knee replacement female
base_hr = 64.0
base_temp = 36.6
base_hrv = 38.0
base_spo2 = 97.2

for day in range(1, total_days + 1):
    # Step count progressive recovery vs stall
    if day < 9:
        expected_steps = int(600 + (3200 - 600) * (1 - math.exp(-0.25 * (day - 1))))
    else:
        # Infection stall starting Day 9
        expected_steps = max(800, int(3000 - (day - 8) * 550))
    
    # 24 hours per day, 1 reading per hour
    for hour in range(24):
        current_time = start_time + datetime.timedelta(days=(day - 1), hours=hour)
        iso_str = current_time.strftime("%Y-%m-%dT%H:%M:%SZ")
        
        # Circadian phase: night dip between 00:00 and 06:00
        circadian_dip = math.sin((hour - 6) * math.pi / 12) # peaks around 12:00, dips around 00:00
        
        # Check for daily charging / off-wrist window (19:00 - 21:00)
        is_charging = (hour in [19, 20])
        
        if is_charging:
            # Device off body: HR/HRV/SpO2 null, Temp ambient room temp (~24 C)
            rec = {
                "timestamp": iso_str,
                "patient_id": "PT-REAL-NOISY-09",
                "post_op_day": day,
                "resting_hr": "",
                "temperature": round(23.5 + random.uniform(-0.5, 0.8), 2),
                "hrv": "",
                "spo2": "",
                "daily_steps": expected_steps,
                "wearing_state": "DEVICE_OFF_BODY_CHARGING",
                "notes": "Daily device recharge window. Ambient room temperature."
            }
            records.append(rec)
            continue
            
        # Clinical pathology trajectory: infection begins day 9
        infection_severity = 0.0
        if day >= 9:
            infection_severity = (day - 8) * 0.25 # 0.25 on Day 9, up to 1.5 on Day 14
            
        # Physiological values with circadian rhythm & random human variance
        hr_val = base_hr + (circadian_dip * 5.0) + (infection_severity * 8.5) + random.gauss(0, 1.8)
        temp_val = base_temp + (circadian_dip * 0.2) + (infection_severity * 0.75) + random.gauss(0, 0.08)
        hrv_val = base_hrv - (circadian_dip * 4.0) - (infection_severity * 9.0) + random.gauss(0, 2.2)
        spo2_val = base_spo2 - (infection_severity * 1.2) + random.gauss(0, 0.4)
        
        wearing_state = "ON_WRIST_NORMAL"
        note = "Physiological reading within normal diurnal rhythm."
        
        # Motion artifact injection (approx 1 out of 10 daytime readings)
        if 8 <= hour <= 18 and random.random() < 0.12:
            motion_spike = random.uniform(22.0, 38.0)
            hr_val += motion_spike
            wearing_state = "MOTION_ARTIFACT_SPIKE"
            note = f"Transient optical PPG motion spike (+{round(motion_spike, 1)} bpm) during wrist movement."
            
        if day >= 9 and not "MOTION" in wearing_state:
            note = f"Post-op Day {day}: Progressive systemic inflammatory drift (elevated HR & Temp, depressed HRV)."
            
        rec = {
            "timestamp": iso_str,
            "patient_id": "PT-REAL-NOISY-09",
            "post_op_day": day,
            "resting_hr": round(max(40, min(180, hr_val)), 1),
            "temperature": round(max(34.0, min(41.0, temp_val)), 2),
            "hrv": round(max(5, min(120, hrv_val)), 1),
            "spo2": round(max(85, min(100, spo2_val)), 1),
            "daily_steps": expected_steps,
            "wearing_state": wearing_state,
            "notes": note
        }
        records.append(rec)

# Write to CSV
fieldnames = ["timestamp", "patient_id", "post_op_day", "resting_hr", "temperature", "hrv", "spo2", "daily_steps", "wearing_state", "notes"]
with open(output_path, mode="w", newline="", encoding="utf-8") as f:
    writer = csv.DictWriter(f, fieldnames=fieldnames)
    writer.writeheader()
    writer.writerows(records)

print(f"Generated {len(records)} realistic noisy longitudinal records at: {output_path}")
