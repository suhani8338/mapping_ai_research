import pyarrow.parquet as pq
import pytest

import src.export.parquet_builder as parquet_builder
from src.export.parquet_builder import build_parquet


def _write_inputs(tmp_path, *, gender="unknown", country="IN"):
    authors_path = tmp_path / "authors.csv"
    papers_path = tmp_path / "papers.csv"
    authors_path.write_text(
        "paper_id,subfield,macro_cluster,author_order,full_name,inferred_gender,"
        "confidence,country,academic_age,academic_cohort\n"
        f"0012.34000,nlp,applied_socio_technical,sole,Ada Lovelace,{gender},"
        f"0.95,{country},4,mid\n",
        encoding="utf-8",
    )
    papers_path.write_text(
        "paper_id,subfield,macro_cluster,published,title,authors\n"
        '0012.34000,nlp,applied_socio_technical,2025-03-04T12:00:00Z,,'
        '"Ada Lovelace"\n',
        encoding="utf-8",
    )
    return authors_path, papers_path


def test_build_parquet_normalizes_and_preserves_output_schema(tmp_path, capsys):
    authors, papers = _write_inputs(tmp_path, country="")
    output = tmp_path / "frontend" / "public" / "data"

    author_path, paper_path = build_parquet(
        tmp_path, authors_csv=authors, papers_csv=papers, output_dir=output
    )

    author_table = pq.read_table(author_path)
    paper_table = pq.read_table(paper_path)
    author = author_table.to_pylist()[0]
    paper = paper_table.to_pylist()[0]
    assert author_table.schema.field("publication_year").type == "int32"
    assert author_table.schema.field("academic_age").type == "int16"
    assert str(author_table.schema.field("subfield").type).startswith("dictionary")
    assert str(author_table.schema.field("country_code").type).startswith("dictionary")
    assert str(paper_table.schema.field("subfield").type).startswith("dictionary")
    assert author["paper_id"] == "0012.34000"
    assert author["gender"] == "unknown"
    assert author["country_code"] == "UNKNOWN"
    assert author["publication_year"] == 2025
    assert paper["title"] == "Unknown"
    assert paper["primary_category"] == "UNKNOWN"
    assert paper["publication_date"] == "2025-03-04"
    assert paper["arxiv_url"] == "https://arxiv.org/abs/0012.34000"
    assert paper["total_authors"] == 1
    assert pq.ParquetFile(author_path).metadata.row_group(0).column(0).compression == "SNAPPY"
    assert "nlp: 100.0%" in capsys.readouterr().out


def test_build_parquet_appends_new_rows_and_replaces_overlapping_records(tmp_path):
    authors, papers = _write_inputs(tmp_path)
    output = tmp_path / "out"
    build_parquet(tmp_path, authors_csv=authors, papers_csv=papers, output_dir=output)

    with authors.open("a", encoding="utf-8") as file:
        file.write(
            "0012.34001,nlp,applied_socio_technical,sole,Grace Hopper,female,"
            "0.95,US,5,senior\n"
        )
    with papers.open("a", encoding="utf-8") as file:
        file.write(
            '0012.34001,nlp,applied_socio_technical,2025-03-05T12:00:00Z,New paper,'
            '"Grace Hopper"\n'
        )

    author_path, paper_path = build_parquet(
        tmp_path, authors_csv=authors, papers_csv=papers, output_dir=output, append=True
    )

    assert len(pq.read_table(author_path).to_pylist()) == 2
    assert len(pq.read_table(paper_path).to_pylist()) == 2


def test_build_parquet_rejects_gender_outside_allowed_labels(tmp_path):
    authors, papers = _write_inputs(tmp_path, gender="possibly_female")

    with pytest.raises(ValueError, match="Invalid inferred_gender"):
        build_parquet(
            tmp_path,
            authors_csv=authors,
            papers_csv=papers,
            output_dir=tmp_path / "out",
        )


def test_build_parquet_rejects_author_dataset_at_size_limit(tmp_path, monkeypatch):
    authors, papers = _write_inputs(tmp_path)
    monkeypatch.setattr(parquet_builder, "MAX_AUTHORS_PARQUET_BYTES", 1)

    with pytest.raises(ValueError, match="must be below"):
        build_parquet(
            tmp_path,
            authors_csv=authors,
            papers_csv=papers,
            output_dir=tmp_path / "out",
        )


def test_build_parquet_joins_repeated_paper_ids_by_subfield(tmp_path):
    authors_path = tmp_path / "authors.csv"
    papers_path = tmp_path / "papers.csv"
    authors_path.write_text(
        "paper_id,subfield,macro_cluster,author_order,full_name,inferred_gender\n"
        "0012.34000,nlp,applied_socio_technical,sole,Ada,unknown\n"
        "0012.34000,vision,core_infrastructure,sole,Grace,female\n",
        encoding="utf-8",
    )
    papers_path.write_text(
        "paper_id,subfield,macro_cluster,published,title,authors\n"
        '0012.34000,nlp,applied_socio_technical,2025-03-04,Paper A,Ada\n'
        '0012.34000,vision,core_infrastructure,2024-06-07,Paper B,Grace\n',
        encoding="utf-8",
    )

    author_path, _ = build_parquet(
        tmp_path,
        authors_csv=authors_path,
        papers_csv=papers_path,
        output_dir=tmp_path / "out",
    )

    rows = pq.read_table(author_path).to_pylist()
    assert [(row["subfield"], row["publication_year"]) for row in rows] == [
        ("nlp", 2025),
        ("vision", 2024),
    ]


def test_build_parquet_normalizes_legacy_subfields_and_tracks_ror(tmp_path):
    authors_path = tmp_path / "authors.csv"
    papers_path = tmp_path / "papers.csv"
    authors_path.write_text(
        "paper_id,subfield,macro_cluster,author_order,full_name,inferred_gender,confidence,country,ror_id\n"
        "2501.00001,multilingual_low_resource_nlp,applied_socio_technical,first,Ada,female,0.98,GB,https://ror.org/01\n"
        "2501.00002,robotics_kinematics_embodied_control,core_infrastructure,last,Alan,male,0.97,US,UNKNOWN\n",
        encoding="utf-8",
    )
    papers_path.write_text(
        "paper_id,subfield,macro_cluster,published,title,authors\n"
        "2501.00001,multilingual_low_resource_nlp,applied_socio_technical,2025-01-10,Paper 1,Ada\n"
        "2501.00002,robotics_kinematics_embodied_control,core_infrastructure,2025-01-11,Paper 2,Alan\n",
        encoding="utf-8",
    )

    author_path, paper_path = build_parquet(
        tmp_path,
        authors_csv=authors_path,
        papers_csv=papers_path,
        output_dir=tmp_path / "out",
    )

    author_rows = pq.read_table(author_path).to_pylist()
    paper_rows = pq.read_table(paper_path).to_pylist()
    assert [(r["subfield"], r["has_ror"]) for r in author_rows] == [
        ("multilingual_nlp", True),
        ("robotics_kinematics", False),
    ]
    assert [r["subfield"] for r in paper_rows] == [
        "multilingual_nlp",
        "robotics_kinematics",
    ]
