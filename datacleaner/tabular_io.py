"""Read tabular values from uploaded files and write cleaned copies."""

import csv
from io import BytesIO, StringIO
from itertools import chain
import unicodedata
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile
from zlib import error as ZlibError

from defusedxml.common import DefusedXmlException
import pandas as pd
from openpyxl import Workbook
from openpyxl.cell import Cell
from openpyxl.utils.exceptions import IllegalCharacterError, InvalidFileException
from openpyxl.worksheet.worksheet import Worksheet


CSV_ENCODINGS = ("utf-8-sig", "cp1250")
CSV_DELIMITERS = ",;\t"
MAX_UPLOAD_MIB = 5
MAX_UPLOAD_BYTES = MAX_UPLOAD_MIB * 1024**2
MAX_ROWS = 50_000
MAX_COLUMNS = 200
MAX_CELLS = 250_000
MAX_XLSX_MEMBERS = 256
MAX_XLSX_EXPANDED_BYTES = 24 * 1024**2
MAX_XLSX_TEXT_CHARACTERS = 5_000_000
EXCEL_READ_ERRORS = (
    AttributeError, BadZipFile, DefusedXmlException, EOFError, IndexError, InvalidFileException,
    KeyError, NotImplementedError, OSError, OverflowError, ParseError, RuntimeError, TypeError,
    ValueError, ZlibError,
)


class DataFileError(ValueError):
    """An input or output problem that can be shown to the user."""


def validate_upload_size(size: int) -> None:
    if size > MAX_UPLOAD_BYTES:
        raise DataFileError(f"This file exceeds {MAX_UPLOAD_MIB} MB. Split it into smaller files and try again.")


def _validate_table_size(rows: int, columns: int) -> None:
    if rows > MAX_ROWS + 1:
        raise DataFileError(f"This table exceeds {MAX_ROWS:,} data rows. Split it into smaller files.")
    if columns > MAX_COLUMNS:
        raise DataFileError(f"This table exceeds {MAX_COLUMNS:,} columns. Remove unused columns and try again.")
    if rows * columns > MAX_CELLS:
        raise DataFileError(f"This table exceeds {MAX_CELLS:,} cells. Split it into smaller tables.")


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
    validate_upload_size(len(content))
    text = _decode_csv(content, encoding)
    if not text.strip():
        raise DataFileError("The CSV is empty. Upload a file with a header row.")

    reader = csv.reader(StringIO(text, newline=""), delimiter=delimiter or _detect_csv_delimiter(text), strict=True)
    try:
        header = next((row for row in reader if row), None)
        if header is None:
            raise DataFileError("The CSV is empty. Upload a file with a header row.")
        _validate_table_size(1, len(header))
        records = []
        for row_number, row in enumerate(reader, start=2):
            _validate_table_size(row_number, len(header))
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
    validate_upload_size(len(content))
    source = BytesIO(content)
    try:
        with ZipFile(source) as archive:
            members = archive.infolist()
            if len(members) > MAX_XLSX_MEMBERS or sum(member.file_size for member in members) > MAX_XLSX_EXPANDED_BYTES:
                raise DataFileError("This Excel workbook expands beyond processing limits. Save one sheet in a fresh file.")
        source.seek(0)
        return pd.ExcelFile(
            source, engine="openpyxl", engine_kwargs={"read_only": True, "data_only": True, "keep_links": False}
        )
    except DataFileError:
        raise
    except EXCEL_READ_ERRORS as error:
        raise DataFileError("The Excel workbook could not be opened. Upload a valid, unencrypted .xlsx file.") from error


def read_worksheet(workbook: pd.ExcelFile, sheet_name: str) -> pd.DataFrame:
    """Read stored values row by row and use the first row as the header."""
    records = []
    columns = 0
    text_characters = 0
    try:
        sheet = workbook.book[sheet_name]
        # Count actual cell positions instead of trusting the workbook's dimension hint.
        sheet.reset_dimensions()
        for row_number, row in enumerate(sheet.iter_rows(values_only=True), start=1):
            width = len(row)
            while width and row[width - 1] in (None, ""):
                width -= 1
            columns = max(columns, width)
            _validate_table_size(row_number, columns)
            values = ["" if value is None else value for value in row[:width]]
            text_characters += sum(len(value) for value in values if isinstance(value, str))
            if text_characters > MAX_XLSX_TEXT_CHARACTERS:
                raise DataFileError("The selected worksheet contains too much text. Split it into smaller sheets.")
            records.append(values)
    except DataFileError:
        raise
    except EXCEL_READ_ERRORS as error:
        raise DataFileError("The selected worksheet could not be read. Try another sheet or save a fresh .xlsx copy.") from error

    while records and not records[-1]:
        records.pop()
    if not records:
        raise DataFileError("The selected worksheet is empty. Select a sheet with a header row.")

    header = [str(value) for value in records[0]] + [""] * (columns - len(records[0]))
    return pd.DataFrame(
        (row + [""] * (columns - len(row)) for row in records[1:]), columns=header, dtype=object
    )


def _csv_value(value: object) -> object:
    if not isinstance(value, str):
        return "" if pd.isna(value) else value

    for character in value:
        if character in "\t\r\n":
            return f"'{value}"
        if character.isspace() or unicodedata.category(character) in {"Cc", "Cf"}:
            continue
        if unicodedata.normalize("NFKC", character) in {"=", "+", "-", "@"}:
            return f"'{value}"
        break
    return value


def export_csv(data: pd.DataFrame) -> bytes:
    """Quote fields and neutralize formula-like text in headers and cells."""
    output = StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    rows = chain((data.columns,), data.itertuples(index=False, name=None))
    for row in rows:
        writer.writerow(_csv_value(value) for value in row)
    return output.getvalue().encode("utf-8-sig")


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
