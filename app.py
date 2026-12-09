"""Streamlit entry point for DataCleaner."""

from pathlib import Path

import pandas as pd
import streamlit as st

from datacleaner.cleaning import CleaningOptions, clean_data, summarize
from datacleaner.tabular_io import DataFileError, export_csv, export_excel, open_excel, read_csv, read_worksheet


PREVIEW_LIMIT = 100
ENCODINGS = {"Auto (UTF-8, then Windows-1250)": None, "UTF-8": "utf-8-sig", "Windows-1250": "cp1250"}
DELIMITERS = {"Auto": None, "Comma (,)": ",", "Semicolon (;)": ";", "Tab": "\t"}


def render_header() -> None:
    st.html(
        """
        <style>
            .block-container {
                max-width: 72rem;
                padding-top: 3.5rem;
                padding-bottom: 4rem;
            }
            .dc-intro {
                background: linear-gradient(115deg, #16363B 0%, #142537 68%, #142231 100%);
                border: 1px solid #33565D;
                border-radius: 1rem;
                padding: clamp(1.3rem, 3.8vw, 2.4rem);
                margin-bottom: 0.75rem;
            }
            .dc-intro h1 {
                font-size: clamp(2.2rem, 5vw, 3.25rem);
                line-height: 1.08;
                letter-spacing: -0.055em;
                color: #F1F9F8;
                padding: 0;
                margin: 0 0 0.55rem;
            }
            .dc-intro p {
                color: #BDCFD6;
                margin: 0;
            }
            [data-testid="stFileUploaderDropzone"] {
                border: 1px dashed #527681;
                border-radius: 0.75rem;
            }
            [data-testid="stMetricValue"] > div {
                font-size: clamp(1.15rem, 3vw, 1.8rem);
                font-variant-numeric: tabular-nums;
            }
        </style>
        <header class="dc-intro">
            <h1>DataCleaner</h1>
            <p>Clean, compare, and export CSV or Excel files on your computer.</p>
        </header>
        """
    )


def load_upload(name: str, content: bytes) -> pd.DataFrame:
    suffix = Path(name).suffix.lower()
    if suffix == ".csv":
        with st.expander("CSV import settings"):
            encoding_column, delimiter_column = st.columns(2)
            encoding = encoding_column.selectbox("Encoding", list(ENCODINGS))
            delimiter = delimiter_column.selectbox("Delimiter", list(DELIMITERS))
        return read_csv(content, encoding=ENCODINGS[encoding], delimiter=DELIMITERS[delimiter])

    if suffix == ".xlsx":
        with open_excel(content) as workbook:
            if not workbook.sheet_names:
                raise DataFileError("The Excel workbook has no worksheets with tabular data.")
            sheet = st.selectbox("Worksheet", workbook.sheet_names)
            return read_worksheet(workbook, sheet)

    raise DataFileError("Choose a CSV or .xlsx file.")


def render_preview(data: pd.DataFrame) -> None:
    preview = data.head(PREVIEW_LIMIT).astype("string").fillna("")
    labels = {f"column_{position}": label or f"Column {position}" for position, label in enumerate(data.columns, start=1)}
    preview.columns = list(labels)
    st.caption(f"{len(data):,} rows · {data.shape[1]:,} columns")
    st.dataframe(preview, column_config=labels, hide_index=True)
    if len(data) > PREVIEW_LIMIT:
        st.caption(f"Showing the first {PREVIEW_LIMIT} rows.")


def render_cleaning_options() -> CleaningOptions:
    st.subheader("Cleaning options")
    trim, blanks, duplicates, headers = st.columns(4)
    return CleaningOptions(
        trim_spaces=trim.checkbox("Trim spaces", value=True, key="trim_spaces"),
        remove_empty_rows=blanks.checkbox("Remove empty rows", value=True, key="remove_empty_rows"),
        remove_duplicates=duplicates.checkbox("Remove duplicates", value=True, key="remove_duplicates"),
        standardize_columns=headers.checkbox("Standardize headers", value=True, key="standardize_columns"),
    )


def render_statistics(original: pd.DataFrame, cleaned: pd.DataFrame) -> None:
    before = summarize(original)
    after = summarize(cleaned)
    st.subheader("Before and after")
    rows, empty, duplicates = st.columns(3)
    rows.metric("Rows", f"{before.rows:,} → {after.rows:,}", border=True)
    empty.metric("Empty rows", f"{before.empty_rows:,} → {after.empty_rows:,}", border=True)
    duplicates.metric("Duplicate rows", f"{before.duplicate_rows:,} → {after.duplicate_rows:,}", border=True)


def render_download(data: pd.DataFrame, original_name: str) -> None:
    st.subheader("Export")
    original_file = Path(original_name)
    format_choice = st.radio(
        "File format", ["CSV", "Excel (.xlsx)"], index=int(original_file.suffix.lower() == ".xlsx"), horizontal=True
    )
    try:
        if format_choice == "CSV":
            payload = export_csv(data)
            suffix, mime = ".csv", "text/csv"
        else:
            payload = export_excel(data)
            suffix, mime = ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    except DataFileError as error:
        st.error(str(error))
        return

    st.download_button(
        "Download cleaned data",
        payload,
        file_name=f"{original_file.stem}_cleaned{suffix}",
        mime=mime,
        type="primary",
        on_click="ignore",
    )


def main() -> None:
    st.set_page_config(page_title="DataCleaner", layout="wide")
    render_header()

    uploaded_file = st.file_uploader("Upload a CSV or Excel (.xlsx) file", type=["csv", "xlsx"])
    if uploaded_file is None:
        return

    try:
        original = load_upload(uploaded_file.name, uploaded_file.getvalue())
    except DataFileError as error:
        st.error(str(error))
        return

    options = render_cleaning_options()
    cleaned = clean_data(original, options)
    render_statistics(original, cleaned)

    st.subheader("Preview")
    cleaned_tab, original_tab = st.tabs(["Cleaned", "Original"])
    with cleaned_tab:
        render_preview(cleaned)
    with original_tab:
        render_preview(original)

    render_download(cleaned, uploaded_file.name)


if __name__ == "__main__":
    main()
