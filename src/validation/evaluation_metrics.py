"""Classification evaluation metrics including Santamaria & Mihaljevic (2018) audit rates."""

from __future__ import annotations

import math
from collections.abc import Iterable
from typing import TypeVar

T = TypeVar("T")


def binary_metrics(
    truth: Iterable[T], predicted: Iterable[T], *, positive_label: T
) -> dict[str, float | int]:
    """Compute precision, recall, and false-positive rate; undefined rates are zero."""
    truth_values = list(truth)
    predicted_values = list(predicted)
    if len(truth_values) != len(predicted_values):
        raise ValueError("truth and predicted must have equal lengths")
    tp = fp = tn = fn = 0
    for actual, prediction in zip(truth_values, predicted_values):
        actual_positive = actual == positive_label
        predicted_positive = prediction == positive_label
        if actual_positive and predicted_positive:
            tp += 1
        elif predicted_positive:
            fp += 1
        elif actual_positive:
            fn += 1
        else:
            tn += 1
    return {
        "true_positive": tp,
        "false_positive": fp,
        "true_negative": tn,
        "false_negative": fn,
        "precision": tp / (tp + fp) if tp + fp else 0.0,
        "recall": tp / (tp + fn) if tp + fn else 0.0,
        "false_positive_rate": fp / (fp + tn) if fp + tn else 0.0,
    }


def _wilson_ci(successes: int, total: int, z: float = 1.959963984540054) -> tuple[float, float]:
    if total <= 0:
        return math.nan, math.nan
    p = successes / total
    denom = 1.0 + (z * z) / total
    center = (p + (z * z) / (2.0 * total)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + (z * z) / (4.0 * total)) / total)) / denom
    return max(0.0, center - half), min(1.0, center + half)


def santamaria_audit_metrics(
    truth: Iterable[str],
    predicted: Iterable[str],
) -> dict[str, float | int]:
    """Compute Santamaria & Mihaljevic (2018) / Wais (2016) gender audit metrics.

    Only ground-truth binary ('female', 'male') items enter the denominator,
    matching the benchmark specification where 'unknown' is excluded from ground truth.
    """
    truth_values = [str(v).strip().lower() for v in truth]
    predicted_values = [str(v).strip().lower() for v in predicted]
    if len(truth_values) != len(predicted_values):
        raise ValueError("truth and predicted must have equal lengths")

    ff = fm = mf = mm = fu = mu = 0
    for actual, pred in zip(truth_values, predicted_values):
        if actual not in {"female", "male"}:
            continue
        if pred not in {"female", "male"}:
            if actual == "female":
                fu += 1
            else:
                mu += 1
        elif actual == "female" and pred == "female":
            ff += 1
        elif actual == "female" and pred == "male":
            fm += 1
        elif actual == "male" and pred == "female":
            mf += 1
        else:
            mm += 1

    total = ff + fm + mf + mm + fu + mu
    classified = ff + fm + mf + mm
    misclassified = fm + mf
    unclassified = fu + mu

    error_coded = (misclassified + unclassified) / total if total else math.nan
    error_coded_without_na = misclassified / classified if classified else math.nan
    na_coded = unclassified / total if total else math.nan
    error_gender_bias = (mf - fm) / classified if classified else math.nan

    ec_low, ec_high = _wilson_ci(misclassified + unclassified, total)
    ec_nona_low, ec_nona_high = _wilson_ci(misclassified, classified)
    na_low, na_high = _wilson_ci(unclassified, total)

    return {
        "n_total": total,
        "n_classified": classified,
        "ff": ff,
        "fm": fm,
        "mf": mf,
        "mm": mm,
        "fu": fu,
        "mu": mu,
        "error_coded": error_coded,
        "error_coded_ci_low": ec_low,
        "error_coded_ci_high": ec_high,
        "error_coded_without_na": error_coded_without_na,
        "error_coded_without_na_ci_low": ec_nona_low,
        "error_coded_without_na_ci_high": ec_nona_high,
        "na_coded": na_coded,
        "na_coded_ci_low": na_low,
        "na_coded_ci_high": na_high,
        "error_gender_bias": error_gender_bias,
    }
