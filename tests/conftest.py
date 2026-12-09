from io import BytesIO

from openpyxl import Workbook
import pytest


@pytest.fixture
def workbook_bytes():
    workbook = Workbook()
    workbook.active.title = "Sales"
    workbook.active.append(["City", "Amount"])
    workbook.active.append(["Łódź", 7])
    inventory = workbook.create_sheet("Inventory")
    inventory.append(["City", "Product Code"])
    inventory.append([" Gdańsk ", "0007"])
    workbook.create_sheet("Empty")

    output = BytesIO()
    workbook.save(output)
    return output.getvalue()
