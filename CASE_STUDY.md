# DataCleaner — Portfolio case study

## Problem
Small businesses often receive inconsistent spreadsheet exports that require repetitive manual cleanup.

## Solution
A local Streamlit app imports CSV and XLSX, previews the source, applies configurable cleaning rules and exports a separate cleaned copy. The original remains intact.

## Demonstration
The synthetic beat catalog in examples/beats.csv contains six rows. Default cleaning yields four rows, as shown in examples/beats_cleaned.csv. Distinct beat versions, missing BPM and Polish characters remain intact.

## Verification
27 automated tests passed on Windows on December 9, 2026. See README.md for setup and reproduction.

## Limitations
Supports CSV and XLSX; cleans exact duplicate rows after selected transformations. It does not infer missing values, perform fuzzy entity matching or preserve complete Excel workbook formatting. No commercial deployment or customer impact is claimed.

## Development approach
AI-assisted development with Codex and ChatGPT; local processing and synthetic demonstration data.
