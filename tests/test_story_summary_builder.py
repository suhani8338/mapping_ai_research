import pandas as pd

from src.export.story_summary_builder import build_country_summary


def test_country_subfields_aggregate_observed_pairs_and_rank_by_papers():
    authors = pd.DataFrame(
        {
            "country_code": pd.Categorical(
                ["US"] * 11 + ["CN"] * 2 + ["UNKNOWN", None, " "],
                categories=["US", "CN", "UNKNOWN", "DE", " "],
            ),
            "subfield": pd.Categorical(
                [
                    "field_a",
                    "field_a",
                    "field_a",
                    "field_b",
                    "field_b",
                    "field_b",
                    "field_b",
                    "field_c",
                    "field_c",
                    "field_d",
                    "field_d",
                    "field_cn",
                    "field_cn",
                    "invalid_country",
                    "invalid_country",
                    "invalid_country",
                ],
                categories=[
                    "field_a",
                    "field_b",
                    "field_c",
                    "field_d",
                    "field_cn",
                    "invalid_country",
                    "unused_category",
                ],
            ),
            "paper_id": [
                "a1",
                "a1",
                "a2",
                "b1",
                "b1",
                "b1",
                "b1",
                "c1",
                "c2",
                "d1",
                "d1",
                "cn1",
                "cn2",
                "bad1",
                "bad2",
                "bad3",
            ],
        }
    )

    summary = build_country_summary(authors)

    assert set(summary) == {"US", "CN"}
    assert summary["US"]["top_subfields"] == [
        {
            "subfield": "field_a",
            "label": "field a",
            "paper_count": 2,
            "share_pct": 33.3,
        },
        {
            "subfield": "field_c",
            "label": "field c",
            "paper_count": 2,
            "share_pct": 33.3,
        },
        {
            "subfield": "field_b",
            "label": "field b",
            "paper_count": 1,
            "share_pct": 16.7,
        },
        {
            "subfield": "field_d",
            "label": "field d",
            "paper_count": 1,
            "share_pct": 16.7,
        },
    ]
    assert summary["CN"]["top_subfields"] == [
        {
            "subfield": "field_cn",
            "label": "field cn",
            "paper_count": 2,
            "share_pct": 100.0,
        }
    ]
