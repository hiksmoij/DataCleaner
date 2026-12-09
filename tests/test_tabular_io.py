from codecs import BOM_UTF8
from datetime import datetime
from io import BytesIO

from openpyxl import Workbook, load_workbook
import pandas as pd
import pytest

import datacleaner.tabular_io as tabular_io
from datacleaner.cleaning import clean_data
from datacleaner.tabular_io import DataFileError, export_csv, export_excel, open_excel, read_csv, read_worksheet


@pytest.mark.parametrize(("encoding", "delimiter"), [("utf-8-sig", ","), ("cp1250", ";"), ("utf-8", "\t")])
def test_read_csv_detects_encoding_and_separator(encoding, delimiter):
    header = delimiter.join(["Miasto", "Kod", "Uwagi"])
    row = delimiter.join(["Łódź", "0007", "NA"])
    table = read_csv(f"{header}\n{row}\n".encode(encoding))

    assert table.columns.tolist() == ["Miasto", "Kod", "Uwagi"]
    assert table.values.tolist() == [["Łódź", "0007", "NA"]]


def test_read_csv_keeps_duplicate_headers_and_empty_or_short_rows():
    table = read_csv(b'City;City;Code\n"A; B";"C\nD";007\n\nE;F\n', delimiter=";")

    assert table.columns.tolist() == ["City", "City", "Code"]
    assert table.values.tolist() == [["A; B", "C\nD", "007"], ["", "", ""], ["E", "F", ""]]


@pytest.mark.parametrize(
    ("payload", "message"),
    [(b"\n", "CSV is empty"), (b'City,Code\n"unclosed', "could not be read"), (b"City,Code\nA,B,C\n", "more fields")],
)
def test_read_csv_reports_unusable_files(payload, message):
    with pytest.raises(DataFileError, match=message):
        read_csv(payload)


def test_read_csv_rejects_an_incompatible_explicit_encoding():
    with pytest.raises(DataFileError, match="encoding could not be read"):
        read_csv("City\nŁódź\n".encode("cp1250"), encoding="utf-8-sig")


def test_excel_reads_selected_sheet_and_preserves_cell_types(workbook_bytes):
    with open_excel(workbook_bytes) as workbook:
        assert workbook.sheet_names == ["Sales", "Inventory", "Empty"]
        sales = read_worksheet(workbook, "Sales")
        inventory = read_worksheet(workbook, "Inventory")

    assert sales.values.tolist() == [["Łódź", 7]]
    assert inventory.values.tolist() == [[" Gdańsk ", "0007"]]


def test_excel_reports_empty_worksheet(workbook_bytes):
    with open_excel(workbook_bytes) as workbook, pytest.raises(DataFileError, match="worksheet is empty"):
        read_worksheet(workbook, "Empty")


def test_excel_reports_corrupt_workbook():
    with pytest.raises(DataFileError, match="workbook could not be opened"):
        open_excel(b"not a workbook")


def test_export_csv_can_be_reopened_with_polish_text_and_leading_zeroes():
    cleaned = clean_data(read_csv(" Miasto ; Kod\n Łódź ;0007\nŁódź;0007\n\n".encode("cp1250")))
    exported = export_csv(cleaned)

    assert exported.startswith(BOM_UTF8)
    pd.testing.assert_frame_equal(read_csv(exported), cleaned)


def test_export_excel_preserves_text_numbers_and_dates():
    day = datetime(2026, 12, 2)
    data = pd.DataFrame([["Żółć", "0007", 7, day, "=1+1"]], columns=["city", "code", "count", "day", "text"])
    with BytesIO(export_excel(data)) as output:
        workbook = load_workbook(output)
        sheet = workbook["Cleaned data"]
        assert [cell.value for cell in sheet[2]] == ["Żółć", "0007", 7, day, "=1+1"]
        assert sheet["E2"].data_type == "s"
        workbook.close()


def test_export_excel_reports_values_that_would_be_truncated():
    with pytest.raises(DataFileError, match="Excel’s text limit"):
        export_excel(pd.DataFrame({"long text": ["a" * 32_768]}))


def test_export_works_for_a_table_with_only_headers():
    cleaned = clean_data(read_csv(b"City,Code\n,\n"))
    csv_copy = read_csv(export_csv(cleaned))
    with open_excel(export_excel(cleaned)) as workbook:
        excel_copy = read_worksheet(workbook, "Cleaned data")

    assert csv_copy.empty and excel_copy.empty
    assert csv_copy.columns.tolist() == excel_copy.columns.tolist() == ["city", "code"]


@pytest.mark.parametrize(
    ("limit", "maximum", "message"),
    [("MAX_ROWS", 2, "2 data rows"), ("MAX_COLUMNS", 1, "1 columns"), ("MAX_CELLS", 7, "7 cells")],
)
def test_csv_rejects_tables_over_processing_limits(monkeypatch, limit, maximum, message):
    monkeypatch.setattr(tabular_io, limit, maximum)
    with pytest.raises(DataFileError, match=message):
        read_csv(b"City,Code\nA,01\nB,02\nC,03\n")


def test_excel_checks_the_workbook_expansion_before_parsing(workbook_bytes, monkeypatch):
    monkeypatch.setattr(tabular_io, "MAX_XLSX_EXPANDED_BYTES", len(workbook_bytes))
    with pytest.raises(DataFileError, match="expands beyond processing limits"):
        open_excel(workbook_bytes)


def test_excel_checks_actual_worksheet_width(workbook_bytes, monkeypatch):
    monkeypatch.setattr(tabular_io, "MAX_COLUMNS", 1)
    with open_excel(workbook_bytes) as workbook, pytest.raises(DataFileError, match="1 columns"):
        read_worksheet(workbook, "Inventory")


def test_excel_bounds_the_amount_of_text_in_a_worksheet(workbook_bytes, monkeypatch):
    monkeypatch.setattr(tabular_io, "MAX_XLSX_TEXT_CHARACTERS", 10)
    with open_excel(workbook_bytes) as workbook, pytest.raises(DataFileError, match="too much text"):
        read_worksheet(workbook, "Inventory")


def test_excel_preserves_blank_rows_and_duplicate_headers():
    workbook = Workbook()
    sheet = workbook.active
    sheet.append(["Code", "Code"])
    sheet.append(["0007"])
    sheet.append([])
    sheet.append(["0012", -3])
    output = BytesIO()
    workbook.save(output)
    with open_excel(output.getvalue()) as upload:
        table = read_worksheet(upload, "Sheet")

    assert table.columns.tolist() == ["Code", "Code"]
    assert table.values.tolist() == [["0007", ""], ["", ""], ["0012", -3]]


def test_csv_export_escapes_formula_like_headers_and_cells_without_changing_the_table():
    data = pd.DataFrame(
        [["=1+1", " =2+2", "\ttext", "＋1", "-3", "@sample", "note\rnext", "001", -7]],
        columns=["=Header", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"],
    )
    original = data.copy(deep=True)
    exported = read_csv(export_csv(data))

    assert exported.columns[0] == "'=Header"
    assert exported.values.tolist() == [
        ["'=1+1", "' =2+2", "'\ttext", "'＋1", "'-3", "'@sample", "note\rnext", "001", "-7"]
    ]
    pd.testing.assert_frame_equal(data, original)


def test_excel_export_stores_formula_like_headers_and_values_as_literal_text():
    data = pd.DataFrame([["=2+2"]], columns=["=Header"])
    workbook = load_workbook(BytesIO(export_excel(data)))
    try:
        sheet = workbook["Cleaned data"]
        assert [(sheet[cell].value, sheet[cell].data_type) for cell in ("A1", "A2")] == [
            ("=Header", "s"), ("=2+2", "s")
        ]
    finally:
        workbook.close()
