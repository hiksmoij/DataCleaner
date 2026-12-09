# DataCleaner portfolio case study

## Problem
Small businesses often receive inconsistent spreadsheet exports that require repetitive manual cleanup.

## Solution
DataCleaner gives users one workflow for importing CSV or XLSX, choosing cleaning rules, comparing the original and cleaned tables, and downloading a separate file. It reports the effect of each enabled removal rule. The app uses Python, pandas, Streamlit, and openpyxl.

## Demonstration
The [fictional beat catalog](examples/beats.csv) has six rows. Default cleaning reduces it to [four rows](examples/beats_cleaned.csv), a 33.3% reduction. It removes one empty row and one duplicate that becomes apparent after trimming. Distinct versions of a beat, a missing tempo, and Polish characters remain in the result.

## Verification
39 automated tests passed on Windows with Python 3.15.2. Browser checks exercised the built-in sample, before-and-after preview, Windows-1250 import, Excel worksheet selection, download contents, and layouts at 320 and 390 pixels. [Run and verify the app](README.md) · [GitHub Actions](https://github.com/hiksmoij/DataCleaner/actions/workflows/ci.yml)

## Limitations
Cleaning targets empty rows and exact duplicates after the selected transformations. Missing values are preserved. An Excel export contains the cleaned values of one sheet. Public hosting is intended for synthetic or non-sensitive data and processes uploads on the server.

## Development approach
Developed with Codex and ChatGPT, using synthetic data for verification. [Application screenshot](docs/screenshots/demo.png) · [Source repository](https://github.com/hiksmoij/DataCleaner)
