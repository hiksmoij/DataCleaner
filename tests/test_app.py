import json
from pathlib import Path

from streamlit.testing.v1 import AppTest


APP_PATH = Path(__file__).resolve().parents[1] / "app.py"
EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def test_app_cleans_uploaded_csv_and_preserves_the_original_file(tmp_path):
    source = tmp_path / "cities.csv"
    content = " Miasto ; Kod\n Łódź ;0007\nŁódź;0007\nŁódź;0007\n\n".encode("cp1250")
    source.write_bytes(content)

    app = AppTest.from_file(str(APP_PATH)).run()
    assert len(app.file_uploader) == 1
    app.file_uploader[0].set_value((source.name, source.read_bytes(), "text/csv")).run()

    assert not app.exception and not app.error
    assert [metric.value for metric in app.metric] == ["4 → 1", "1 → 0", "1 → 0"]
    assert app.dataframe[0].value.values.tolist() == [["Łódź", "0007"]]
    preview_columns = json.loads(app.dataframe[0].proto.columns)
    assert [preview_columns[name]["label"] for name in app.dataframe[0].value.columns] == ["miasto", "kod"]
    assert app.dataframe[1].value.iloc[0, 0] == " Łódź "
    assert len(app.get("download_button")) == 1

    app.checkbox(key="remove_duplicates").uncheck().run()
    assert app.metric[0].value == "4 → 3"
    app.radio[0].set_value("Excel (.xlsx)").run()
    assert not app.exception and not app.error
    assert len(app.get("download_button")) == 1
    assert source.read_bytes() == content


def test_app_can_switch_excel_sheets_and_report_an_empty_sheet(workbook_bytes):
    app = AppTest.from_file(str(APP_PATH)).run()
    app.file_uploader[0].set_value(("sample.xlsx", workbook_bytes, EXCEL_MIME)).run()
    assert not app.exception and not app.error
    assert app.dataframe[0].value.values.tolist() == [["Łódź", "7"]]

    app.selectbox[0].select("Empty").run()
    assert not app.exception
    assert "worksheet is empty" in app.error[0].value
    assert not app.get("download_button")

    app.selectbox[0].select("Inventory").run()
    assert not app.exception and not app.error
    assert app.dataframe[0].value.values.tolist() == [["Gdańsk", "0007"]]


def test_app_lets_the_user_correct_csv_delimiter():
    app = AppTest.from_file(str(APP_PATH)).run()
    payload = ("City\nŁódź, Poland\n").encode("utf-8")
    app.file_uploader[0].set_value(("one_column.csv", payload, "text/csv")).run()

    assert not app.exception
    assert "more fields than the header" in app.error[0].value
    app.selectbox[1].select("Semicolon (;)").run()

    assert not app.exception and not app.error
    assert app.dataframe[0].value.values.tolist() == [["Łódź, Poland"]]
