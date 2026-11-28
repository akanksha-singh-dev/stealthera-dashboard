"""
Export all sheets of StealthEra_Longitudinal_Health_Intelligence_Tracker.xlsx into CSV files
for quick 1-click import into Google Sheets.
"""
import openpyxl
import csv
import os

wb_path = r"c:\stealthera\StealthEra_Longitudinal_Health_Intelligence_Tracker.xlsx"
export_dir = r"c:\stealthera\tracker_csv_exports"
os.makedirs(export_dir, exist_ok=True)

wb = openpyxl.load_workbook(wb_path, data_only=True)

for sheet_name in wb.sheetnames:
    ws = wb[sheet_name]
    safe_name = sheet_name.replace(" ", "_").replace("&", "and")
    csv_file = os.path.join(export_dir, f"{safe_name}.csv")
    
    with open(csv_file, mode="w", newline="", encoding="utf-8-sig") as f:
        writer = csv.writer(f)
        for row in ws.iter_rows(values_only=True):
            # Skip completely empty rows
            if any(row):
                writer.writerow([cell if cell is not None else "" for cell in row])
                
    print(f"Exported: {csv_file}")
