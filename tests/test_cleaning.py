import pandas as pd
import pytest

from datacleaner.cleaning import CleaningOptions, DataStats, clean_data, standardize_column_names, summarize


@pytest.fixture
def original():
    return pd.DataFrame(
        [[" Łódź  ", "001"], ["Łódź", "001"], ["\t ", None], ["Gdańsk", "002"]],
        columns=["  Miasto  ", "Kod Klienta"],
    )


def test_cleaning_preserves_the_original_and_reports_changes(original):
    snapshot = original.copy(deep=True)
    cleaned = clean_data(original)

    pd.testing.assert_frame_equal(original, snapshot)
    assert cleaned.columns.tolist() == ["miasto", "kod_klienta"]
    assert cleaned.values.tolist() == [["Łódź", "001"], ["Gdańsk", "002"]]
    assert summarize(original) == DataStats(rows=4, empty_rows=1, duplicate_rows=0)
    assert summarize(cleaned) == DataStats(rows=2, empty_rows=0, duplicate_rows=0)


def test_standardize_column_names_keeps_polish_letters_and_handles_collisions():
    columns = pd.Index([" Imię i Nazwisko ", " MIASTO ", "Miasto", "", "ŁÓDŹ--Región", None])

    assert standardize_column_names(columns) == ["imię_i_nazwisko", "miasto", "miasto_2", "column_4", "łódź_región", "column_6"]


@pytest.mark.parametrize(
    ("disabled_option", "expected_stats"),
    [
        ("trim_spaces", DataStats(3, 0, 0)),
        ("remove_empty_rows", DataStats(3, 1, 0)),
        ("remove_duplicates", DataStats(3, 0, 1)),
        ("standardize_columns", DataStats(2, 0, 0)),
    ],
)
def test_each_cleaning_option_can_be_disabled(original, disabled_option, expected_stats):
    cleaned = clean_data(original, CleaningOptions(**{disabled_option: False}))

    assert summarize(cleaned) == expected_stats
    if disabled_option == "trim_spaces":
        assert cleaned.iloc[0, 0] == " Łódź  "
    if disabled_option == "standardize_columns":
        assert cleaned.columns.tolist() == original.columns.tolist()


def test_empty_row_detection_keeps_zero_false_and_literal_na():
    data = pd.DataFrame([[None, "\t"], [0, ""], [False, "flag"], ["NA", ""]], dtype=object)

    cleaned = clean_data(data)

    assert cleaned["0"].tolist() == [0, False, "NA"]
    assert summarize(cleaned).empty_rows == 0
