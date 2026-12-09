"""Read tabular values from uploaded files and write cleaned copies."""

import csv
from io import BytesIO, StringIO
from itertools import chain
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile

import pandas as pd
from openpyxl import Workbook
from openpyxl.cell import Cell
from openpyxl.utils.exceptions import IllegalCharacterError, InvalidFileException
from openpyxl.worksheet.worksheet import Worksheet


CSV_ENCODINGS = ("utf-8-sig", "cp1250")
CSV_DELIMITERS = ",;\t"
EXCEL_READ_ERRORS = (
    OSError, ValueError, TypeError, KeyError, IndexError, BadZipFile, InvalidFileException, ParseError
)


class DataFileError(ValueError):
    """An input or output problem that can be shown to the user."""


def _decode_csv(content: bytes, encoding: str | None) -> str:
    for candidate in (encoding,) if encoding else CSV_ENCODINGS:
        try:
            text = content.decode(candidate)
        except UnicodeDecodeError:
            continue
        if "\x00" in text:
            raise DataFileError("Save this file as UTF-8 CSV and upload it again.")
        return text

    raise DataFileError("The CSV encoding could not be read. Choose an encoding in CSV import settings.")


def _detect_csv_delimiter(text: str) -> str:
    sample = text.lstrip("\r\n")[:8192]
    header = sample.partition("\n")[0]
    for fragment in (sample, header):
        try:
            return csv.Sniffer().sniff(fragment, delimiters=CSV_DELIMITERS).delimiter
        except csv.Error:
            continue
    return ","


def read_csv(content: bytes, *, encoding: str | None = None, delimiter: str | None = None) -> pd.DataFrame:
    """Treat every CSV field as text and retain empty rows for cleaning."""
    text = _decode_csv(content, encoding)
    if not text.strip():
        raise DataFileError("The CSV is empty. Upload a file with a header row.")

    reader = csv.reader(StringIO(text, newline=""), delimiter=delimiter or _detect_csv_delimiter(text), strict=True)
    try:
        header = next(row for row in reader if row)
        records = []
        for row in reader:
            missing_fields = len(header) - len(row)
            if missing_fields < 0:
                raise DataFileError(
                    f"CSV line {reader.line_num} has more fields than the header. Check the delimiter in CSV import settings."
                )
            records.append(row + [""] * missing_fields)
    except csv.Error as error:
        raise DataFileError(
            f"The CSV could not be read around line {reader.line_num}. Check its delimiter and quoting."
        ) from error

    return pd.DataFrame(records, columns=header)


def open_excel(content: bytes) -> pd.ExcelFile:
    """Open an .xlsx workbook in memory. The caller closes the workbook."""
    try:
        return pd.ExcelFile(BytesIO(content), engine="openpyxl")
    except EXCEL_READ_ERRORS as error:
        raise DataFileError("The Excel workbook could not be opened. Upload a valid, unencrypted .xlsx file.") from error


def read_worksheet(workbook: pd.ExcelFile, sheet_name: str) -> pd.DataFrame:
    """Use the first worksheet row as the header, retaining duplicate names."""
    try:
        rows = pd.read_excel(workbook, sheet_name=sheet_name, header=None, dtype=object, keep_default_na=False)
    except EXCEL_READ_ERRORS as error:
        raise DataFileError("The selected worksheet could not be read. Try another sheet or save a fresh .xlsx copy.") from error

    if rows.empty:
        raise DataFileError("The selected worksheet is empty. Select a sheet with a header row.")

    data = rows.iloc[1:].reset_index(drop=True)
    data.columns = [str(value) for value in rows.iloc[0]]
    return data


def export_csv(data: pd.DataFrame) -> bytes:
    """Encode a comma-separated copy with a UTF-8 signature for Excel."""
    return data.to_csv(index=False, lineterminator="\n").encode("utf-8-sig")


def _xlsx_value(sheet: Worksheet, value: object) -> object:
    if pd.isna(value):
        return None
    if isinstance(value, str):
        if len(value) > 32_767:
            raise DataFileError("A cell exceeds Excel’s text limit. Choose CSV to export the full value.")
        cell = Cell(sheet, value=value)
        cell.data_type = "s"
        return cell
    return value


def export_excel(data: pd.DataFrame) -> bytes:
    """Write a single worksheet with text cells and the cleaned tabular values."""
    if len(data) + 1 > 1_048_576 or data.shape[1] > 16_384:
        raise DataFileError("The result exceeds Excel’s worksheet size. Choose CSV to export the full table.")

    output = BytesIO()
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Cleaned data"

    try:
        rows = chain((data.columns,), data.itertuples(index=False, name=None))
        for row in rows:
            sheet.append([_xlsx_value(sheet, value) for value in row])
        workbook.save(output)
    except (IllegalCharacterError, TypeError) as error:
        raise DataFileError("Some values could not be saved to Excel. Choose CSV to export the full table.") from error

    return output.getvalue()
