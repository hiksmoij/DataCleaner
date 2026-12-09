"""Streamlit entry point for DataCleaner."""

from pathlib import Path
import re
from threading import BoundedSemaphore

import pandas as pd
import streamlit as st

from datacleaner.cleaning import CleaningOptions, CleaningResult, clean_with_report, summarize
from datacleaner.tabular_io import (
    MAX_UPLOAD_MIB,
    DataFileError,
    export_csv,
    export_excel,
    open_excel,
    read_csv,
    read_worksheet,
    validate_upload_size,
)


DEMO_FILE = Path(__file__).resolve().parent / "examples" / "beats.csv"
PREVIEW_LIMIT = 100
PREVIEW_TEXT_LIMIT = 160
ENCODINGS = {"Auto (UTF-8, then Windows-1250)": None, "UTF-8": "utf-8-sig", "Windows-1250": "cp1250"}
DELIMITERS = {"Auto": None, "Comma (,)": ",", "Semicolon (;)": ";", "Tab": "\t"}


@st.cache_resource(show_spinner=False)
def processing_slots() -> BoundedSemaphore:
    """Share the processing limit across sessions without sharing any data."""
    return BoundedSemaphore(2)


def render_header() -> None:
    st.html(
        """
        <style>
            .block-container {
                max-width: 76rem;
                padding-top: clamp(2.4rem, 4vw, 3.2rem);
                padding-bottom: 3rem;
            }
            .dc-intro {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                flex-wrap: wrap;
                gap: 1rem 2rem;
                background: radial-gradient(ellipse at 2% 12%, #194441, #142634 62%, #101C2A);
                border: 1px solid #365B60;
                border-radius: 1.15rem;
                padding: clamp(1.25rem, 3vw, 1.9rem);
            }
            .dc-intro h1 {
                font-size: clamp(2.35rem, 5vw, 3.65rem);
                line-height: 1.05;
                letter-spacing: -0.06em;
                color: #F1F9F8;
                padding: 0;
                margin: 0 0 0.65rem;
            }
            .dc-intro p {
                max-width: 36rem;
                color: #D1E2E5;
                margin: 0;
            }
            .dc-intro a {
                color: #B5F8DC;
                font-size: 0.9rem;
                text-underline-offset: 0.2em;
                white-space: nowrap;
            }
            [data-testid="stFileUploaderDropzone"] {
                border: 1px dashed #5A7E86;
                border-radius: 0.75rem;
            }
            .block-container button[data-testid="stBaseButton-primary"] {
                color: #0A201C;
            }
            [data-testid="stMetricValue"] > div {
                font-size: clamp(1.25rem, 2.45vw, 1.9rem);
                font-variant-numeric: tabular-nums;
            }
        </style>
        <header class="dc-intro">
            <div>
                <h1>DataCleaner</h1>
                <p>Clean CSV and Excel files, compare the changes, and download a separate copy.</p>
            </div>
            <a href="https://github.com/hiksmoij/DataCleaner" target="_blank" rel="noopener noreferrer">
                View on GitHub
            </a>
        </header>
        """
    )


def set_sample(active: bool) -> None:
    st.session_state["sample_active"] = active


def choose_source() -> tuple[str, bytes] | None:
    with st.container(border=True):
        st.subheader("Choose your data", anchor=False)
        st.caption(
            "On a hosted copy, uploads go to the server for processing in memory. "
            "Use only synthetic or non-sensitive data in the public demo."
        )
        upload, sample = st.columns([1.65, 1], gap="small")
        with upload:
            uploaded = st.file_uploader(
                "Upload a CSV or Excel (.xlsx) file",
                type=["csv", "xlsx"],
                max_upload_size=MAX_UPLOAD_MIB,
                key="upload",
                on_change=set_sample,
                args=(False,),
            )
        sample_active = st.session_state.get("sample_active", False)
        with sample:
            st.markdown("**Sample beat catalog**")
            st.caption("Six fictional records with duplicates, a blank row, and Polish text.")
            if sample_active:
                st.button("Clear sample", on_click=set_sample, args=(False,))
            else:
                st.button(
                    "Try sample data",
                    type="primary",
                    on_click=set_sample,
                    args=(True,),
                    disabled=uploaded is not None,
                    help="Clear your upload to try the sample." if uploaded is not None else None,
                )

    if uploaded is not None:
        validate_upload_size(uploaded.size)
        return uploaded.name, uploaded.getvalue()
    if sample_active:
        try:
            return DEMO_FILE.name, DEMO_FILE.read_bytes()
        except OSError as error:
            raise DataFileError("The sample is unavailable. Upload a CSV or .xlsx file to continue.") from error
    return None


def load_source(name: str, content: bytes) -> pd.DataFrame:
    suffix = Path(name).suffix.lower()
    if suffix == ".csv":
        if st.session_state.get("sample_active", False):
            return read_csv(content, encoding="utf-8-sig", delimiter=",")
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


def preview_text(value: str) -> str:
    return value if len(value) <= PREVIEW_TEXT_LIMIT else f"{value[:PREVIEW_TEXT_LIMIT - 1]}…"


def render_preview(data: pd.DataFrame) -> None:
    preview = data.head(PREVIEW_LIMIT).astype("string").fillna("").map(preview_text)
    labels = {
        f"column_{position}": preview_text(label or f"Column {position}")
        for position, label in enumerate(data.columns, start=1)
    }
    preview.columns = list(labels)
    st.caption(f"{len(data):,} rows · {data.shape[1]:,} columns")
    st.dataframe(preview, column_config=labels, hide_index=True)
    if len(data) > PREVIEW_LIMIT:
        st.caption(f"Showing the first {PREVIEW_LIMIT} rows.")


def render_cleaning_options() -> CleaningOptions:
    st.subheader("Cleaning options", anchor=False)
    with st.container(horizontal=True, gap="medium"):
        return CleaningOptions(
            trim_spaces=st.checkbox("Trim spaces", value=True, key="trim_spaces"),
            remove_empty_rows=st.checkbox("Remove empty rows", value=True, key="remove_empty_rows"),
            remove_duplicates=st.checkbox("Remove duplicates", value=True, key="remove_duplicates"),
            standardize_columns=st.checkbox("Standardize headers", value=True, key="standardize_columns"),
        )


def render_statistics(original: pd.DataFrame, result: CleaningResult) -> None:
    before = summarize(original)
    after = summarize(result.data)
    removed = before.rows - after.rows
    removal_rate = removed / before.rows if before.rows else 0
    st.subheader("Before and after", anchor=False)
    rows, empty, duplicates = st.columns(3, gap="small")
    rows.metric(
        "Rows", f"{before.rows:,} → {after.rows:,}", f"{removed:,} removed ({removal_rate:.1%})",
        delta_color="off", delta_arrow="off", border=True,
    )
    empty.metric(
        "Empty rows", f"{before.empty_rows:,} → {after.empty_rows:,}", f"{result.empty_rows_removed:,} removed",
        delta_color="off", delta_arrow="off", border=True,
    )
    duplicates.metric(
        "Duplicate rows",
        f"{before.duplicate_rows:,} → {after.duplicate_rows:,}",
        f"{result.duplicate_rows_removed:,} removed",
        help="Each count uses the values at that stage. Trimming can reveal additional duplicates.",
        delta_color="off", delta_arrow="off", border=True,
    )


def render_download(data: pd.DataFrame, original_name: str) -> None:
    st.subheader("Export", anchor=False)
    original_file = Path(original_name.replace("\\", "/"))
    stem = re.sub(r"[^\w .-]", "_", original_file.stem)[:80].strip(" .") or "data"
    format_choice = st.radio(
        "File format", ["CSV", "Excel (.xlsx)"], index=int(original_file.suffix.lower() == ".xlsx"), horizontal=True
    )
    if format_choice == "CSV":
        st.caption("CSV adds an apostrophe to formula-like text for safer opening in spreadsheet apps.")
        payload = export_csv(data)
        suffix, mime = ".csv", "text/csv"
    else:
        st.caption("Excel stores text as literal text and exports the cleaned values in one worksheet.")
        payload = export_excel(data)
        suffix, mime = ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

    st.download_button(
        "Download cleaned data",
        payload,
        file_name=f"{stem}_cleaned{suffix}",
        mime=mime,
        type="primary",
        on_click="ignore",
    )


def process_source(name: str, content: bytes) -> None:
    slots = processing_slots()
    if not slots.acquire(blocking=False):
        st.warning("DataCleaner is busy. Wait a moment and retry.")
        st.button("Retry")
        return
    try:
        original = load_source(name, content)
        options = render_cleaning_options()
        result = clean_with_report(original, options)
        render_statistics(original, result)

        st.subheader("Preview", anchor=False)
        if result.data.empty:
            st.info("The cleaned table has headers only. You can change the cleaning options or export the headers.")
        cleaned_tab, original_tab = st.tabs(["Cleaned", "Original"])
        with cleaned_tab:
            render_preview(result.data)
        with original_tab:
            render_preview(original)
        render_download(result.data, name)
    finally:
        slots.release()


def main() -> None:
    st.set_page_config(page_title="DataCleaner", layout="wide")
    render_header()

    try:
        source = choose_source()
        if source is not None:
            process_source(*source)
    except DataFileError as error:
        st.error(str(error))


if __name__ == "__main__":
    main()
