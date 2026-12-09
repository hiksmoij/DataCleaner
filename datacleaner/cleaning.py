"""Clean a copy of the input and calculate comparable row statistics."""

from dataclasses import dataclass
import re
import unicodedata

import pandas as pd


@dataclass(frozen=True)
class CleaningOptions:
    trim_spaces: bool = True
    remove_empty_rows: bool = True
    remove_duplicates: bool = True
    standardize_columns: bool = True


@dataclass(frozen=True)
class DataStats:
    rows: int
    empty_rows: int
    duplicate_rows: int


@dataclass(frozen=True)
class CleaningResult:
    data: pd.DataFrame
    empty_rows_removed: int
    duplicate_rows_removed: int


def _is_empty(value: object) -> bool:
    if isinstance(value, str):
        return not value.strip()
    return bool(pd.isna(value))


def _empty_rows(data: pd.DataFrame) -> pd.Series:
    return data.map(_is_empty).all(axis="columns")


def summarize(data: pd.DataFrame) -> DataStats:
    """Count wholly empty rows and occurrences after the first exact duplicate."""
    return DataStats(len(data), int(_empty_rows(data).sum()), int(data.duplicated().sum()))


def standardize_column_names(columns: pd.Index) -> list[str]:
    names = []
    used = set()
    for position, label in enumerate(columns, start=1):
        text = "" if pd.isna(label) else unicodedata.normalize("NFC", str(label)).lower()
        base = re.sub(r"[\W_]+", "_", text).strip("_") or f"column_{position}"
        name = base
        suffix = 2
        while name in used:
            name = f"{base}_{suffix}"
            suffix += 1
        used.add(name)
        names.append(name)
    return names


def clean_data(original: pd.DataFrame, options: CleaningOptions = CleaningOptions()) -> pd.DataFrame:
    """Apply enabled operations while keeping the original data available."""
    return clean_with_report(original, options).data


def clean_with_report(original: pd.DataFrame, options: CleaningOptions) -> CleaningResult:
    """Count the actual removals in the same order used to clean the data."""
    cleaned = original.copy(deep=True)
    if options.trim_spaces:
        cleaned = cleaned.map(lambda value: value.strip() if isinstance(value, str) else value)
    if options.remove_empty_rows:
        cleaned = cleaned.loc[~_empty_rows(cleaned)]
    empty_rows_removed = len(original) - len(cleaned)
    rows_before_deduplication = len(cleaned)
    if options.remove_duplicates:
        cleaned = cleaned.drop_duplicates()
    if options.standardize_columns:
        cleaned.columns = standardize_column_names(cleaned.columns)
    return CleaningResult(
        cleaned.reset_index(drop=True), empty_rows_removed, rows_before_deduplication - len(cleaned)
    )
