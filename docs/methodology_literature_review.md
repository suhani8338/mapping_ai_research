# Classification Methodology Literature Review

This document synthesizes peer-reviewed scientometric and bibliometric literature (2012–2026) governing the three author-level classification axes in this project—**author gender inference**, **country and institutional attribution**, and **academic age / career stage**—alongside empirical diagnostics on the repository's arXiv corpus.

> **Ethical & methodological scope:** Automated name-based gender labels are *inferred perceived gender (binary proxy)* estimates for aggregate statistical analysis only—not claims about any individual's gender identity. Non-binary labels are assigned exclusively from caller-verified explicit pronoun evidence, `unknown` is preserved whenever evidence is insufficient, and individual labels must not be used for individual-level decisions.

---

## 1. Author Gender Inference

### 1.1 Benchmark Studies & State of the Art

| Study | Venue & Dataset | Key Methodological Takeaways |
|---|---|---|
| **Karimi et al. (2016)**, *Inferring Gender from Names on the Web* | WWW '16 Companion, pp. 53–54 (`10.1145/2872518.2889385`) | Evaluated 1,416 labelled academics. Name-based accuracy degraded sharply for non-Western regions. |
| **Santamaría & Mihaljević (2018)**, *Comparison and benchmark of name-to-gender inference services* | *PeerJ Computer Science* 4:e156 (`10.7717/peerj-cs.156`) | Benchmarked Gender API, Genderize.io, NameAPI, NamSor, and `gender-guesser` on 7,076 labelled scholars. Established the four standard audit metrics (`errorCoded`, `errorCodedWithoutNA`, `naCoded`, `errorGenderBias`). `gender-guesser` had the lowest misclassification (`errorCodedWithoutNA = 0.026`) but left 20% unclassified (`errorCoded = 0.222`). |
| **Holman, Stuart-Fox & Hauser (2018)** | *PLOS Biology* 16:e2004956 | Applied a $P \ge 0.95$ threshold across PubMed and arXiv authors; handled initials-only first tokens by falling back to the second given name when present. |
| **Mihaljević et al. (2019)**, *Reflections on Gender Analyses of Bibliographic Corpora* | *Frontiers in Big Data* 2:29 (`10.3389/fdata.2019.00029`) | Methodological and ethical critique of binary reduction, misgendering, and facial-analysis bias (see also Keyes 2018, *CSCW*, `10.1145/3274357`). |
| **Sebo (2021)** & **Sebo, Shamsi & Wang (2026)** | *JMLA* 109 (`10.5195/jmla.2021.1185`); *Intern. Emerg. Med.* 21(5) (`10.1007/s11739-026-04334-w`) | Validated tools on 11,999 self-reported participants across 137 countries (avoiding proxy circularity). Asian `errorCoded` (0.128–0.186; mainland China 0.233–0.278) is an order of magnitude worse than Europe (0.004–0.024). Western validation samples substantially underestimate global error. |
| **Kozlowski et al. (2022)** | *PNAS* 119 (`10.1073/pnas.2113067119`) | Demonstrated that hard thresholding underestimates minority shares when names overlap; recommends probabilistic fractional weighting as a sensitivity check alongside thresholded estimates. |
| **Lockhart, King & Munsch (2023)** | *Nature Human Behaviour* 7:1084–1095 (`10.1038/s41562-023-01587-9`) | Compared four gender tools against 19,924 self-identified scholars: 100% of non-binary scholars and 57% of trans scholars were misgendered, with disproportionate error for Asian scholars. |
| **Van Buskirk, Clauset & Larremore (2023)**, *An Open-Source Cultural Consensus Approach to Name-Based Gender Classification* | *ICWSM* 17(1):866–877 (`10.1609/icwsm.v17i1.22195`; `nomquamgender`) | Cultural Consensus Theory ensemble across 36 name-gender sources spanning 150+ countries. Classifies 97.0% of names at 95.4% correspondence (outperforming NamSor's 93.8%) while exposing calibrated consensus probabilities $p(gf)$ and source/sample counts. |
| **VanHelene et al. (2024)** | *PLOS Digital Health* 3:e0000456 (`10.1371/journal.pdig.0000456`) | Evaluated 32,968 clinical authors; accuracy fell below 82% for East/Southeast Asian cohorts, and stripping diacritics degraded Genderize.io from >96% to 71.7%. |
| **Pescatore & Iapalucci (2026)** (`gender-predict`, preprint) & **Espín-Noboa et al. (2026)** (preprint) | arXiv:2612.07866; arXiv:2610.23734 | Character-level full-name modeling confirms surname helps identify linguistic origin (except Japan) and explains romanization ambiguity: a single pinyin syllable (e.g. *xi*) maps to up to 101 hanzi with divergent gender priors. |

### 1.2 Key Decisions for This Pipeline
1. **Primary offline engine**: Upgrade from `gender-guesser`-only to **`nomquamgender`** (Van Buskirk et al. 2023, 36-source ensemble) with `gender-guesser` fallback for uncovered names and optional `Genderize.io` API fallback when `GENDERIZE_API_KEY` is provided.
2. **Preserve continuous probabilities**: Record `female_prob` ($p(gf) \in [0, 1]$) on every author row so downstream robustness tables compute $P \ge 0.90$, $P \ge 0.95$, and probabilistic fractional weighting (Kozlowski et al. 2022) without re-running inference.
3. **Remove hard country gating from gender classification**: Soft country conditioning yields <1 pp gain in VanHelene (2024), Sebo (2026), and Van Buskirk (2023) while increasing unknowns; hard country gating has no empirical support and systematically discards internationally mobile or unattributed scholars. Country is retained for **country-stratified `unknown` and audit error reporting**, not as a hard gate on gender.
4. **Standardized audit metrics**: Compute all four Santamaría & Mihaljević (2018) / Wais (2016) metrics—`errorCoded`, `errorCodedWithoutNA`, `naCoded`, and `errorGenderBias`—with 95% Wilson confidence intervals on reviewed rows in `manual_audit_ground_truth.csv`.

---

## 2. Country & Institutional Attribution

### 2.1 Why arXiv Preprints Frequently Have `UNKNOWN` Country in OpenAlex
- **Missing upstream metadata**: arXiv does not deposit author affiliations in DataCite DOIs (`10.48550/arxiv.*`), and the Atom API `<arxiv:affiliation>` element is optional and populated in only ~1% of recent `cs.LG` submissions.
- **OpenAlex PDF extraction limits**: OpenAlex parses open-access PDFs using GROBID (`ourresearch/openalex-pdf-parser`). Live API sampling (2018–2025) shows 16–25% of arXiv-primary works in OpenAlex lack country codes, and ~90% of those have zero `raw_affiliation_strings`. In COMET's February 2026 arXiv benchmark (2,000+ annotated papers; Buttrick 2026, Zenodo `10.5281/zenodo.18663775`), GROBID achieved ~80% precision and ~50% recall on arXiv affiliations (frequently capturing superscript markers such as `"a, c"`).
- **Version/DOI lookup gaps**: OpenAlex merges arXiv preprints with published venue DOIs; filtering solely by `locations.landing_page_url:https://arxiv.org/abs/<id>` misses records indexed under `doi:10.48550/arxiv.<id>` or the published DOI.
- **Local corpus root-cause audit**: Probing 15 `UNKNOWN`-country papers in our current dataset (`89.7%` unknown in Parquet) revealed that ~60% already had complete OpenAlex institutions (never queried because enrichment was disabled and `stratified_enricher.py` capped at 60–150 papers/subfield), ~13% resolved via `doi:10.48550/arxiv.<id>`, and ~20% had zero OpenAlex affiliations while `https://arxiv.org/html/<id>` (`<div class="ltx_authors">`) listed universities and institutional emails directly.

### 2.2 State-of-the-Art Extraction, ROR Matching, Counting & Mobility Safeguards
- **Point-in-time attribution only**: Always read paper-level `authorships[].institutions`, `authorships[].countries`, and `authorships[].raw_affiliation_strings`. Never fall back to author-level `last_known_institutions` for historical papers: **Mitchell, Johnson & Porter (2026)** (*Scientometrics* 131, `10.1007/s11192-026-05689-9`) audited 2020 NeurIPS authors and found OpenAlex career timelines have ~0.75 country accuracy and ~0.29 institution-move PPV.
- **ROR v2 Affiliation Matching**: Match unmatched `raw_affiliation_strings` and arXiv HTML affiliation strings against `https://api.ror.org/v2/organizations?affiliation=...`, strictly honoring `chosen: true` rather than arbitrary numeric score thresholds per official ROR guidance (see also OpenAlex matcher v3.0, `ourresearch/openalex-affiliation-matcher`, 89.4% exact match; and `allenai/S2AFF`, precision@1 ≈ 0.965).
- **arXiv HTML + institutional email fallback**: When OpenAlex has no affiliation text, parse arXiv's LaTeXML HTML (`https://arxiv.org/html/<id>`, `<div class="ltx_authors">`) to extract affiliation blocks and emails. Match institutional emails via country-code academic TLDs (`.ac.uk`, `.ac.nz`, `.ac.lk`, `.ac.jp`, `.ac.kr`, `.ac.in`, `.edu.cn`, `.de`, `.fr`, `.ch`, etc.) and curated academic domains. Explicitly exclude multinational corporate `.com` domains (`google.com`, `deepmind.com`, `meta.com`, `microsoft.com`, `nvidia.com`, `amazon.com`, `openai.com`, `anthropic.com`, `ibm.com`, `apple.com`) from domain-only country inference, and tag `.edu` with distinct provenance (`email_edu_us`) noting pre-2001 Educause non-US grandfathered exceptions.
- **Whole and fractional counting**: **Waltman & van Eck (2015)** (*J. Informetrics* 9(4):872–894, `10.1016/j.joi.2015.08.001`), **Aksnes, Schneider & Gunnarsson (2012)** (*J. Informetrics* 6(1):36–43), and **Perianes-Rodríguez, Waltman & van Eck (2016)** (*J. Informetrics* 10(4):1178–1195) show full counting distorts country-level comparisons. Retain **all** affiliations listed for each author on a paper (`all_countries`, `all_ror_ids`), compute author-level fractional weights (`1 / len(all_countries)`), report both whole and fractional country tables, and record `country_source` provenance on every record.

---

## 3. Academic Age & Career Stage

### 3.1 Operationalization & Disambiguation Pitfalls
- **Measurement error of `first_publication_year`**: **Nane, Larivière & Costas (2017)** (*J. Informetrics* 11(3):713–729, `10.1016/j.joi.2017.05.002`) established `first_publication_year` as the best single linear bibliometric predictor of researcher birth year (±3.7 years) and PhD year (±3.9 years). **Kwiek & Roszka (2022)** (*Scientometrics* 127(6):3543–3575) show validity is higher in STEMM than HSS and warn of delayed indexing in scientifically developing systems. **Milojević (2012)** (*PLOS ONE* 7(11):e49176) highlights an inflation of one-off "transient authors" in the youngest age bin.
- **OpenAlex Author Name Disambiguation (AND) hazards**:
  - Live OpenAlex `/authors/<id>` objects do **not** expose `summary_stats.first_publication_year` or top-level `first_publication_year`; `counts_by_year` is the active historical field.
  - OpenAlex mixes legacy V3 clusters (prone to **homonym merging**, particularly on common East Asian names; cf. Kim, Kim & Owen-Smith 2021 *JASIST* 72(8):979–994; Shi et al. 2024 ChinaXiv) with its post-Nov-2025 nightly matcher (which favors **synonym splitting** over merging, yielding artificially young ages).
  - Live probing confirmed OpenAlex `counts_by_year` contains `1900` sentinel years and pre-1960 humanities papers merged onto active AI researchers.
- **Mitigations implemented**:
  1. Filter sentinel (`<= 1900`) and implausible (`< 1960` without ORCID) years in `counts_by_year`.
  2. Flag career spans `> 50` years without ORCID (`implausible_homonym_suspect`) and negative ages (`pub_year < first_year`, `negative_age_and_error`) rather than silently dropping anomalies.
  3. Record `first_year_min2` (earliest plausible year with $\ge 2$ works) alongside `first_publication_year` to quantify stray early misassignments, and record `orcid` + `age_source` (`openalex_orcid`, `openalex_counts_by_year`, `arxiv_fallback`, `unknown`).

### 3.2 Career-Stage Cohorts & Alphabetical Authorship Contamination
- **Multi-scheme cohort robustness**: Because `first_publication_year` carries ~3.9-year error (Nane et al. 2017), narrow 3–4 year bins (`[0–3, 4–7, 8+]`) sit at or below proxy resolution. Report continuous academic age distributions (median, IQR) alongside three cohort schemes:
  - Legacy project cohorts: `junior` (`0–3`), `mid` (`4–7`), `senior` (`8+`)
  - Standard 5-year scientometric cohorts: `0-4`, `5-9`, `10-14`, `15+`
  - **Robinson-Garcia et al. (2020)** (*eLife* 9:e60586, `10.7554/eLife.60586`): `junior` (`<5`), `early_career` (`5–14`), `mid_career` (`15–29`), `late_career` (`>=30`).
- **Alphabetical ordering check**: **Milojević (2012)** and **Fernandes & Cortez (2020)** (*Scientometrics* 125(3):2773–2792, `10.1007/s11192-020-03686-0`) show that first/last authorship proxies fail in alphabetically ordered disciplines (mathematics, theoretical CS), contaminating ~40% of lead-author attributions. Because `core_theory_statistical_optimization` blends ML-theory venues with alphabetical customs and non-alphabetical ML papers, every multi-author paper is tested for surname alphabetical order (handling surname particles `van`, `de`, `von`, `la`, `del`), compared against the $1/n!$ chance expectation per subfield, and seniority drop-off is reported **both with and without alphabetically ordered papers**.

---

## 4. Peer-Review Reporting Checklist

Every full pipeline run emits companion CSV artifacts in `data/processed/` covering:
1. `gender_sensitivity_analysis.csv` — subfield and macro-cluster representation under $P \ge 0.90$, $P \ge 0.95$, and probabilistic fractional weighting, plus country-stratified `unknown` rates.
2. `country_representation_summary.csv` — whole vs. author-level fractional country counts and per-method attribution provenance (`openalex_ror`, `openalex_raw_country`, `arxiv_html_ror`, `email_domain`/`email_cctld`/`email_edu_us`).
3. `academic_age_robustness.csv` — continuous age summaries, all three cohort schemes, AND-plausibility flag counts, and ORCID-anchored subset checks.
4. `alphabetical_order_sensitivity.csv` — per-subfield observed vs. $1/n!$ expected alphabetical ordering rates and first/last-author drop-off excluding alphabetical papers.
5. `audit_evaluation_metrics.csv` — Santamaría & Mihaljević (`errorCoded`, `errorCodedWithoutNA`, `naCoded`, `errorGenderBias`) with 95% Wilson CIs on human-reviewed audit records.
