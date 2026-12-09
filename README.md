# DataCleaner

[![Open the Streamlit portfolio demo](https://static.streamlit.io/badges/streamlit_badge_black_white.svg)](https://datacleanerhiksmoij.streamlit.app/)
[![CI](https://github.com/hiksmoij/DataCleaner/actions/workflows/ci.yml/badge.svg)](https://github.com/hiksmoij/DataCleaner/actions/workflows/ci.yml)

DataCleaner cleans CSV and XLSX files and exports a separate copy.

- The [public browser edition](https://hiksmoij.github.io/DataCleaner/) includes one free file per browser profile without sign-in. It processes files on the device and works offline after opening the page. [Browser edition source and tests](browser/README.md)
- The [customer portal](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/) lets customers with an active license clean additional files. The server verifies access when a new file is opened. File contents stay on the device. [Customer portal source and tests](clients/README.md)
- [Invoice Extractor](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/invoice/) reads PDF invoices and scans locally. An active DataCleaner license includes access.
- The [Streamlit portfolio demo](https://datacleanerhiksmoij.streamlit.app/) demonstrates the Python version. Its hosted version sends uploads to that server.

[Portfolio case study](CASE_STUDY.md) · [Sample input](examples/beats.csv) · [Sample export](examples/beats_cleaned.csv)

## Streamlit portfolio demo

![DataCleaner showing the sample beat catalog, before-and-after metrics, and cleaned preview](docs/screenshots/demo.png)

## Try the demo

1. Select **Try sample data** to open the fictional beat catalog.
2. Leave the default cleaning rules on. The table goes from **6 rows to 4**. One empty row and one duplicate revealed by trimming are removed.
3. Switch between **Cleaned** and **Original**, then download the result as CSV or Excel.

The sample retains two different versions of Beton, a missing BPM, and the Polish title Szkło. The duplicate metric counts exact repeats in each version of the table. The removal count also includes rows that become identical after trimming.

## Run locally

Use Python 3.12 to match the hosting configuration. Open PowerShell in the repository folder.

```powershell
python -m venv .venv
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt
& .\.venv\Scripts\python.exe -m streamlit run app.py --server.address=127.0.0.1
```

On macOS or Linux, use `python3` to create the virtual environment and replace `& .\.venv\Scripts\python.exe` with `.venv/bin/python` in the last two lines. Open [DataCleaner on your computer](http://127.0.0.1:8501) and press **Ctrl+C** in the terminal when you finish.

## File formats and limits

- **CSV import** reads values as text to preserve identifiers such as `0007`. It detects UTF-8 or Windows-1250 and comma, semicolon, or tab separators. Use **CSV import settings** to override detection.
- **XLSX import** reads one worksheet at a time and uses stored cell values, including cached formula results. The first row supplies the headers for either file format.
- **Cleaning** trims leading and trailing spaces, removes wholly empty rows, keeps the first occurrence of each duplicate, and converts headers to unique lowercase names separated by underscores. Each rule is optional and Polish letters are preserved.
- **Preview** shows the first 100 rows and shortens long displayed values. Exports include all cleaned rows and complete values. XLSX results use a new worksheet with the cleaned values.
- **Formula handling** escapes formula-like CSV text with a leading apostrophe, including headers. CSV uses comma separators, quoted fields, and UTF-8 with a BOM. XLSX stores text cells literally and preserves numeric cell types.
- **Processing limits** allow one file up to 5 MB, 50,000 data rows, 200 columns, and 250,000 cells including headers. XLSX imports also check archive expansion and the amount of worksheet text. At most two files are processed at once per server process.

## Data handling

On a hosted copy, uploaded files are sent to the server for processing in memory. Use only synthetic or non-sensitive data in the public demo. The local launch command binds the server to your computer.

## Deploy on Streamlit Community Cloud

1. Sign in at [Streamlit Community Cloud](https://share.streamlit.io/) with GitHub and connect access to public repositories if prompted.
2. Choose **Create app**, then **Deploy from repo**. Select `hiksmoij/DataCleaner` as the repository, `main` as the branch, and `app.py` as the main file. The **Paste GitHub URL** option takes the [link to the app entry point](https://github.com/hiksmoij/DataCleaner/blob/main/app.py).
3. Choose Python **3.12** in **Advanced settings**. The app uses the project's `requirements.txt` and `.streamlit/config.toml`. Leave the secrets field empty and choose **Deploy**.
4. Open the resulting `streamlit.app` URL in a private window. Load the sample and verify the **6 → 4** row count and a working download before sharing the URL.

Community Cloud offers free public deployment and can pause apps after inactivity. [Deployment guide](https://docs.streamlit.io/deploy/streamlit-community-cloud/deploy-your-app/deploy) · [Community Cloud limits](https://docs.streamlit.io/deploy/streamlit-community-cloud/manage-your-app)

## Tests and source

```powershell
& .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
& .\.venv\Scripts\python.exe -m pytest -q
```

GitHub Actions runs the tests and checks that the web server starts with Python 3.12 on Linux. Tests cover imports, cleaning, source preservation, limits, formula handling, and both export formats.

- [Streamlit interface](app.py)
- [CSV and Excel import and export](datacleaner/tabular_io.py)
- [Cleaning rules and statistics](datacleaner/cleaning.py)
