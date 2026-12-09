"""Verify the documented beat catalog through the Streamlit entry point."""
from pathlib import Path

import pytest
import streamlit as st
from streamlit.testing.v1 import AppTest

from datacleaner.tabular_io import export_excel, open_excel, read_csv, read_worksheet

ROOT = Path(__file__).resolve().parents[1]
EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@pytest.mark.parametrize("extension", ["csv", "xlsx"])
def test_portfolio_demo_upload_preview_and_export(extension, tmp_path, monkeypatch):
    example = (ROOT / "examples" / "beats.csv").read_bytes()
    source = tmp_path / f"beats.{extension}"
    payload = example if extension == "csv" else export_excel(read_csv(example))
    source.write_bytes(payload)
    mime = "text/csv" if extension == "csv" else EXCEL_MIME
    downloads = {}
    original_download = st.download_button

    def capture_download(label, data, **kwargs):
        downloads[kwargs["file_name"]] = data
        return original_download(label, data, **kwargs)

    monkeypatch.setattr(st, "download_button", capture_download)
    app = AppTest.from_file(str(ROOT / "app.py")).run()
    app.file_uploader[0].set_value((source.name, source.read_bytes(), mime)).run()

    assert not app.exception and not app.error
    assert [metric.value for metric in app.metric][:2] == ["6 \u2192 4", "1 \u2192 0"]
    expected = [
        ["B001", "Beton", "142", "draft"],
        ["B002", "Beton", "136", "ready"],
        ["B003", "Nocny peron", "", "draft"],
        ["B004", "Szk\u0142o", "154", "ready"],
    ]
    assert app.dataframe[0].value.values.tolist() == expected
    assert app.dataframe[1].value.iloc[0, 1] == " Beton "
    if extension == "csv":
        result = read_csv(downloads["beats_cleaned.csv"])
    else:
        with open_excel(downloads["beats_cleaned.xlsx"]) as file:
            result = read_worksheet(file, "Cleaned data")
    assert result.values.tolist() == expected
    assert source.read_bytes() == payload
