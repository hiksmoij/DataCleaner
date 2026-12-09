# DataCleaner

DataCleaner is a local Streamlit app for cleaning CSV and Excel files. Upload a file, choose the cleaning operations, compare the results with the original, and download a cleaned copy.

## Set up on Windows

Open PowerShell in the `DataCleaner` folder. This setup uses Python 3.15, verified with Python 3.15.2 on Windows.

```powershell
python --version
python -m venv .venv
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

The `.venv` directory holds Python packages for this project. Recreate it from `requirements.txt` if you move the project to a new folder or computer.

## Run DataCleaner

```powershell
& .\.venv\Scripts\python.exe -m streamlit run app.py
```

Open `http://127.0.0.1:8501` in your browser. Press **Ctrl+C** in PowerShell to stop the app. It listens on the local computer and Streamlit usage statistics are disabled.

## File formats and cleaning

- The first row supplies the headers. CSV import reads values as text to preserve identifiers such as `0007`. It detects UTF-8 or Windows-1250 and comma, semicolon, or tab separators. Use **CSV import settings** to override detection.
- Excel import supports `.xlsx` and lets you choose a worksheet. It reads stored cell values, including cached formula results.
- Cleaning can trim leading and trailing spaces, remove wholly empty rows, keep the first occurrence of duplicate rows, and standardize headers as unique lowercase names separated by underscores. Polish letters are preserved.
- The original file stays intact. The preview shows up to 100 rows per table and exports include all cleaned rows. CSV uses comma separators and UTF-8 with a BOM. Excel exports a new single-sheet `.xlsx` with cleaned values.

## Quick demo: a beat catalog

[Open the synthetic input CSV](examples/beats.csv) or [compare the actual cleaned export](examples/beats_cleaned.csv).

1. Run the app and upload `examples/beats.csv`.
2. Leave the default cleaning options selected. The preview goes from **6 rows to 4**.
3. Choose CSV or Excel under **Export** and download the cleaned copy.

| What was in the source | What the app did |
| --- | --- |
| The same B001 row twice, with spaces around one title | Trimmed the title and kept one copy of the full row |
| One fully empty row | Removed it |
| Two beats titled Beton with different IDs and tempos | Kept both versions |
| A blank BPM and a title containing Polish characters | Preserved both as entered |

The duplicate metric compares exact rows at each stage. The two B001 rows become identical only after trimming, so the raw duplicate count can be zero even though a repeat is removed. The original upload is unchanged.

## Tests and source files

```powershell
& .\.venv\Scripts\python.exe -m pytest -q
```

- `app.py` builds the Streamlit interface and connects it to import, cleaning, and export.
- `datacleaner/tabular_io.py` reads and writes CSV and Excel files.
- `datacleaner/cleaning.py` applies the cleaning options and calculates statistics.
- `PROGRESS.md` records verified work and the next stage.
