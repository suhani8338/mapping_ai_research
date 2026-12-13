"""Statistical helpers for count data."""

from __future__ import annotations

from collections.abc import Sequence


def chi_square_2x2(table: Sequence[Sequence[int]]) -> tuple[float, float]:
    """Return Pearson's chi-square statistic and p-value for a 2x2 table."""
    if len(table) != 2 or any(len(row) != 2 for row in table):
        raise ValueError("table must be 2x2")
    if any(value < 0 for row in table for value in row):
        raise ValueError("cell counts must be non-negative")
    total = sum(sum(row) for row in table)
    if total == 0:
        raise ValueError("table must contain at least one observation")
    row_totals = [sum(row) for row in table]
    col_totals = [table[0][column] + table[1][column] for column in range(2)]
    if 0 in row_totals or 0 in col_totals:
        return 0.0, 1.0
    statistic = 0.0
    for row in range(2):
        for column in range(2):
            expected = row_totals[row] * col_totals[column] / total
            observed = table[row][column]
            statistic += (observed - expected) ** 2 / expected
    # For one degree of freedom, the chi-square survival function has this form.
    p_value = 1.0 - _erf_approx((statistic / 2) ** 0.5)
    return statistic, max(0.0, min(1.0, p_value))


def _erf_approx(value: float) -> float:
    """Numerical approximation to erf, sufficient for the 1-df chi-square tail."""
    sign = 1 if value >= 0 else -1
    x = abs(value)
    t = 1.0 / (1.0 + 0.3275911 * x)
    polynomial = (
        (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t)
        - 0.284496736)
        * t
        + 0.254829592
    ) * t
    return sign * (1.0 - polynomial * __import__("math").exp(-(x * x)))


def fisher_exact_2x2(table: Sequence[Sequence[int]]) -> tuple[float, float]:
    """Return odds ratio and two-sided Fisher exact p-value for a 2x2 table."""
    if len(table) != 2 or any(len(row) != 2 for row in table):
        raise ValueError("table must be 2x2")
    if any(not isinstance(value, int) or value < 0 for row in table for value in row):
        raise ValueError("cell counts must be non-negative integers")
    a, b = table[0]
    c, d = table[1]
    odds_ratio = (a * d / (b * c)) if b * c else float("inf") if a * d else 0.0
    row_one = a + b
    row_two = c + d
    col_one = a + c
    total = row_one + row_two
    if total == 0:
        raise ValueError("table must contain at least one observation")
    lower = max(0, col_one - row_two)
    upper = min(row_one, col_one)
    observed_probability = _hypergeometric_probability(a, row_one, col_one, total)
    p_value = sum(
        _hypergeometric_probability(x, row_one, col_one, total)
        for x in range(lower, upper + 1)
        if _hypergeometric_probability(x, row_one, col_one, total)
        <= observed_probability + 1e-12
    )
    return odds_ratio, min(1.0, p_value)


def _hypergeometric_probability(x: int, row_one: int, col_one: int, total: int) -> float:
    from math import comb

    return comb(col_one, x) * comb(total - col_one, row_one - x) / comb(total, row_one)


_SURNAME_PARTICLES = frozenset(
    {"van", "von", "de", "del", "della", "der", "den", "la", "le", "da", "di", "du", "dos", "das", "st", "saint"}
)


def _surname_sort_key(full_name: str) -> str:
    """Extract normalized surname key ignoring common aristocratic/locative particles."""
    import re
    import unicodedata

    decomposed = unicodedata.normalize("NFKD", str(full_name))
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    tokens = [
        tok
        for tok in re.sub(r"[^a-zA-Z\s\-]", " ", ascii_only).lower().split()
        if tok not in {"jr", "sr", "ii", "iii", "iv"}
    ]
    if not tokens:
        return ""
    if len(tokens) == 1:
        return tokens[0]
    # Walk backwards to include leading particles only if desired; compare on final surname token
    surname = tokens[-1]
    if len(tokens) >= 3 and tokens[-2] in _SURNAME_PARTICLES:
        return f"{tokens[-2]} {surname}"
    return surname


def is_alphabetical_authors(authors: Sequence[str]) -> bool:
    """Return True if a multi-author list (>=2 authors) is in non-decreasing surname order.

    Follows Milojevic (2012) and Fernandes & Cortez (2020) for detecting alphabetical
    authorship regimes (e.g. theoretical computer science / mathematics).
    """
    cleaned = [str(a).strip() for a in authors if isinstance(a, str) and str(a).strip()]
    if len(cleaned) < 2:
        return False
    # Check both particle-stripped and particle-included surname orderings
    keys_with_particles = [_surname_sort_key(name) for name in cleaned]
    keys_last_token = [k.split()[-1] if k else "" for k in keys_with_particles]
    if any(not k for k in keys_last_token):
        return False
    return (
        keys_with_particles == sorted(keys_with_particles)
        or keys_last_token == sorted(keys_last_token)
    )


def expected_random_alphabetical_prob(author_count: int) -> float:
    """Expected probability (1/n!) of alphabetical ordering by chance for n >= 2 authors."""
    from math import factorial

    if author_count < 2:
        return 0.0
    if author_count > 12:
        return 0.0
    return 1.0 / factorial(author_count)
