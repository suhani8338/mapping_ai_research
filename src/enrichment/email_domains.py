"""Deterministic institutional email-domain and academic ccTLD country resolution.

Follows scientometric caveats:
- Multinational corporate domains (google.com, meta.com, microsoft.com, etc.) and
  webmail providers are explicitly excluded from domain-only country attribution.
- Academic second-level ccTLDs (.ac.uk, .ac.nz, .edu.cn, .ac.in, etc.) and curated
  university domains carry higher precision than generic ccTLDs.
- .edu is tagged separately as 'email_edu_us' (noting Educause pre-2001 non-US
  grandfathered exceptions, explicitly excluded where known).
"""

from __future__ import annotations

import re

from src.enrichment.countries import is_iso_country_code

_EMAIL_DOMAIN_RE = re.compile(
    r"(?<![\w.+-])[\w.+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![\w.-])"
)
_BRACE_EMAIL_DOMAIN_RE = re.compile(
    r"\{[^}]+\}@([A-Za-z0-9.-]+\.[A-Za-z]{2,})"
)

MULTINATIONAL_AND_WEBMAIL_DOMAINS: frozenset[str] = frozenset(
    {
        "gmail.com",
        "googlemail.com",
        "yahoo.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "icloud.com",
        "me.com",
        "protonmail.com",
        "proton.me",
        "aol.com",
        "qq.com",
        "163.com",
        "126.com",
        "foxmail.com",
        "sina.com",
        "yandex.com",
        "google.com",
        "deepmind.com",
        "meta.com",
        "fb.com",
        "facebook.com",
        "microsoft.com",
        "nvidia.com",
        "amazon.com",
        "aws.com",
        "openai.com",
        "anthropic.com",
        "ibm.com",
        "apple.com",
        "adobe.com",
        "salesforce.com",
        "bytedance.com",
        "tencent.com",
        "alibaba-inc.com",
        "baidu.com",
        "huawei.com",
        "samsung.com",
        "sony.com",
        "bosch.com",
        "siemens.com",
        "intel.com",
        "amd.com",
        "qualcomm.com",
        "uber.com",
        "spotify.com",
        "netflix.com",
        "snap.com",
        "x.ai",
        "mistral.ai",
        "cohere.com",
        "huggingface.co",
    }
)

# Grandfathered non-US .edu domains (Educause pre-2001 exceptions)
NON_US_EDU_DOMAINS: dict[str, str] = {
    "aub.edu": "LB",
    "lau.edu": "LB",
    "aus.edu": "AE",
    "kfupm.edu": "SA",
    "auckland.edu": "NZ",
    "polytechnique.edu": "FR",
    "epfl.edu": "CH",
    "ethz.edu": "CH",
    "mcgill.edu": "CA",
    "utoronto.edu": "CA",
    "technion.edu": "IL",
}

# Academic second-level ccTLD suffixes -> ISO-2 country code
ACADEMIC_SECOND_LEVEL_TLDS: dict[str, str] = {
    "ac.uk": "GB",
    "ac.nz": "NZ",
    "ac.lk": "LK",
    "ac.jp": "JP",
    "ac.kr": "KR",
    "ac.in": "IN",
    "ac.il": "IL",
    "ac.at": "AT",
    "ac.za": "ZA",
    "ac.be": "BE",
    "ac.cn": "CN",
    "ac.ir": "IR",
    "ac.th": "TH",
    "ac.id": "ID",
    "ac.cy": "CY",
    "ac.ke": "KE",
    "ac.rs": "RS",
    "ac.cr": "CR",
    "ac.ma": "MA",
    "ac.ug": "UG",
    "edu.cn": "CN",
    "edu.au": "AU",
    "edu.sg": "SG",
    "edu.hk": "HK",
    "edu.tw": "TW",
    "edu.tr": "TR",
    "edu.br": "BR",
    "edu.in": "IN",
    "edu.my": "MY",
    "edu.pk": "PK",
    "edu.pl": "PL",
    "edu.es": "ES",
    "edu.mx": "MX",
    "edu.co": "CO",
    "edu.sa": "SA",
    "edu.eg": "EG",
    "edu.gr": "GR",
    "edu.ar": "AR",
    "edu.pe": "PE",
    "edu.vn": "VN",
    "edu.ph": "PH",
    "edu.qa": "QA",
    "edu.kw": "KW",
    "edu.jo": "JO",
    "edu.lb": "LB",
    "edu.ng": "NG",
    "edu.ua": "UA",
    "edu.kz": "KZ",
    "edu.ee": "EE",
    "edu.it": "IT",
    "edu.mo": "MO",
    "edu.uy": "UY",
    "edu.cl": "CL",
    "edu.ec": "EC",
    "edu.bd": "BD",
    "edu.om": "OM",
    "edu.np": "NP",
    "edu.gh": "GH",
    "edu.et": "ET",
    "res.in": "IN",
    "ernet.in": "IN",
    "uni.de": "DE",
}

# Curated major non-.edu or ambiguous-TLD research institutions
CURATED_INSTITUTION_DOMAINS: dict[str, str] = {
    "mila.quebec": "CA",
    "vectorinstitute.ai": "CA",
    "inria.fr": "FR",
    "cnrs.fr": "FR",
    "ethz.ch": "CH",
    "epfl.ch": "CH",
    "mpg.de": "DE",
    "cispa.de": "DE",
    "dfki.de": "DE",
    "fraunhofer.de": "DE",
    "helmholtz-munich.de": "DE",
    "turing.ac.uk": "GB",
    "allenai.org": "US",
    "sri.com": "US",
    "isi.edu": "US",
    "riken.jp": "JP",
    "aist.go.jp": "JP",
    "nii.ac.jp": "JP",
    "csiro.au": "AU",
    "fbk.eu": "IT",
    "iit.it": "IT",
    "cwi.nl": "NL",
    "kth.se": "SE",
    "chalmers.se": "SE",
    "aalto.fi": "FI",
    "dtu.dk": "DK",
    "ku.dk": "DK",
    "uio.no": "NO",
    "ntnu.no": "NO",
    "kuleuven.be": "BE",
    "ugent.be": "BE",
    "tudelft.nl": "NL",
    "uva.nl": "NL",
    "uu.nl": "NL",
    "utoronto.ca": "CA",
    "mcgill.ca": "CA",
    "ubc.ca": "CA",
    "uwaterloo.ca": "CA",
    "ualberta.ca": "CA",
    "umontreal.ca": "CA",
    "sfu.ca": "CA",
    "mbzuai.ac.ae": "AE",
    "kaust.edu.sa": "SA",
    "weizmann.ac.il": "IL",
    "technion.ac.il": "IL",
    "huji.ac.il": "IL",
    "tau.ac.il": "IL",
}

# Commercial / heavily abused ccTLDs that do NOT indicate geographic affiliation
NON_GEOGRAPHIC_CCTLDS: frozenset[str] = frozenset(
    {
        "AI",
        "IO",
        "CO",
        "ME",
        "TV",
        "CC",
        "GG",
        "TO",
        "LY",
        "SH",
        "FM",
        "WS",
        "SO",
        "MS",
        "VC",
        "AG",
        "BZ",
        "SC",
        "LA",
        "IM",
        "NU",
        "CX",
        "GD",
        "ST",
        "ML",
        "GA",
        "CF",
        "GQ",
        "TK",
        "PW",
        "NU",
        "MD",
        "GL",
        "DJ",
        "AM",
    }
)


def extract_email_domains(text: str) -> list[str]:
    if not isinstance(text, str) or not text:
        return []
    domains: list[str] = []
    for regex in (_EMAIL_DOMAIN_RE, _BRACE_EMAIL_DOMAIN_RE):
        for match in regex.findall(text):
            cleaned = match.strip(".").lower()
            if cleaned and cleaned not in domains:
                domains.append(cleaned)
    return domains


def _registrable_suffixes(domain: str) -> list[str]:
    parts = domain.strip(".").lower().split(".")
    return [".".join(parts[i:]) for i in range(len(parts) - 1)]


def resolve_country_from_domain(domain: str) -> tuple[str, str]:
    """Return (ISO-2 country code, provenance) or ('UNKNOWN', 'unknown')."""
    cleaned = domain.strip(".").lower()
    if not cleaned or "." not in cleaned:
        return "UNKNOWN", "unknown"

    suffixes = _registrable_suffixes(cleaned)
    for suffix in suffixes:
        if suffix in MULTINATIONAL_AND_WEBMAIL_DOMAINS:
            return "UNKNOWN", "unknown"

    for suffix in suffixes:
        if suffix in CURATED_INSTITUTION_DOMAINS:
            return CURATED_INSTITUTION_DOMAINS[suffix], "email_domain"

    for suffix in suffixes:
        if suffix in NON_US_EDU_DOMAINS:
            return NON_US_EDU_DOMAINS[suffix], "email_domain"

    for suffix in suffixes:
        if suffix in ACADEMIC_SECOND_LEVEL_TLDS:
            return ACADEMIC_SECOND_LEVEL_TLDS[suffix], "email_academic_cctld"

    tld = cleaned.rsplit(".", 1)[-1]
    if tld == "edu":
        return "US", "email_edu_us"

    iso_candidate = {"uk": "GB"}.get(tld, tld.upper())
    if (
        len(iso_candidate) == 2
        and iso_candidate not in NON_GEOGRAPHIC_CCTLDS
        and is_iso_country_code(iso_candidate)
    ):
        return iso_candidate, "email_cctld"

    return "UNKNOWN", "unknown"


def resolve_country_from_email(email_or_text: object) -> tuple[str, str]:
    """Resolve the first valid institutional email domain found in text."""
    if not isinstance(email_or_text, str) or not email_or_text.strip():
        return "UNKNOWN", "unknown"
    for domain in extract_email_domains(email_or_text):
        country, source = resolve_country_from_domain(domain)
        if country != "UNKNOWN":
            return country, source
    return "UNKNOWN", "unknown"
