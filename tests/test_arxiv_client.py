from datetime import datetime, timedelta, timezone
from email.utils import format_datetime

import pytest
import requests

from src.ingestion.arxiv_client import ArxivClient, DEFAULT_USER_AGENT


ATOM_FEED = """\
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>https://arxiv.org/abs/2501.00001v1</id>
    <title>Example paper</title>
    <published>2025-01-01T00:00:00Z</published>
    <author><name>First Author</name></author>
    <author><name>Middle Author</name></author>
    <author><name>Last Author</name></author>
    <category term="cs.CL" />
    <arxiv:primary_category term="cs.CL" />
  </entry>
</feed>
"""


class FakeResponse:
    def __init__(self, status_code, text="", headers=None):
        self.status_code = status_code
        self.text = text
        self.headers = headers or {}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class FakeSession:
    def __init__(self):
        self.responses = [FakeResponse(503), FakeResponse(200, ATOM_FEED)]
        self.calls = 0
        self.urls = []

    def get(self, url, *, timeout):
        self.calls += 1
        self.urls.append(url)
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


@pytest.mark.parametrize(
    "error_type",
    [
        requests.exceptions.ReadTimeout,
        requests.exceptions.ConnectTimeout,
        requests.exceptions.ConnectionError,
    ],
)
def test_retries_transport_failure_with_same_page(monkeypatch, caplog, error_type):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    session = FakeSession()
    session.responses = [error_type("temporary failure"), FakeResponse(200, ATOM_FEED)]
    client = ArxivClient(session=session, delay_seconds=0)

    entries = client.query("cat:cs.CL", start=100, max_results=25)

    assert entries[0]["paper_id"] == "2501.00001"
    assert session.calls == 2
    assert session.urls[0] == session.urls[1]
    assert "start=100" in session.urls[1]
    assert "max_results=25" in session.urls[1]
    assert sleeps == [5]
    assert "temporary failure" in caplog.text


def test_transport_retries_share_http_attempt_budget(monkeypatch):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    error = requests.exceptions.ReadTimeout("still unavailable")
    session = FakeSession()
    session.responses = [FakeResponse(503)] + [error] * (ArxivClient.MAX_ATTEMPTS - 1)
    client = ArxivClient(session=session, delay_seconds=0)

    with pytest.raises(requests.exceptions.ReadTimeout) as caught:
        client.query("cat:cs.CL")

    assert caught.value is error
    assert session.calls == ArxivClient.MAX_ATTEMPTS
    assert sleeps == [1, 10, 20, 40, 80, 120, 120]


def test_failed_request_still_observes_rate_limit(monkeypatch):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    monkeypatch.setattr("src.ingestion.arxiv_client.time.monotonic", lambda: 10.0)
    session = FakeSession()
    session.responses = [
        requests.exceptions.ReadTimeout("temporary failure"),
        FakeResponse(200, ATOM_FEED),
    ]
    client = ArxivClient(session=session, delay_seconds=3)

    client.query("cat:cs.CL")

    assert sleeps == [5, 3]


def test_does_not_retry_permanent_http_error(monkeypatch):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    session = FakeSession()
    session.responses = [FakeResponse(400)]
    client = ArxivClient(session=session, delay_seconds=0)

    with pytest.raises(RuntimeError, match="HTTP 400"):
        client.query("cat:cs.CL")

    assert session.calls == 1
    assert sleeps == []


def test_retries_arxiv_rate_limit_with_retry_after(monkeypatch, caplog):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    session = FakeSession()
    session.responses = [
        FakeResponse(429, headers={"Retry-After": "7"}),
        FakeResponse(429),
        FakeResponse(200, ATOM_FEED),
    ]
    client = ArxivClient(session=session, delay_seconds=0)

    entries = client.query("cat:cs.CL")

    assert session.calls == 3
    assert sleeps == [7, 10]
    assert "HTTP 429" in caplog.text
    assert entries[0]["paper_id"] == "2501.00001"


def test_retries_arxiv_rate_limit_with_http_date_retry_after(monkeypatch):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    retry_at = datetime.now(timezone.utc) + timedelta(seconds=15)
    session = FakeSession()
    session.responses = [
        FakeResponse(429, headers={"Retry-After": format_datetime(retry_at, usegmt=True)}),
        FakeResponse(200, ATOM_FEED),
    ]
    client = ArxivClient(session=session, delay_seconds=0)

    entries = client.query("cat:cs.CL")

    assert session.calls == 2
    assert len(sleeps) == 1
    assert 10.0 <= sleeps[0] <= 16.0
    assert entries[0]["paper_id"] == "2501.00001"


def test_default_client_sets_user_agent_and_validates_timeout():
    client = ArxivClient()

    assert client._session.headers["User-Agent"] == DEFAULT_USER_AGENT
    assert client._timeout_seconds == 60.0

    with pytest.raises(ValueError, match="timeout_seconds must be positive"):
        ArxivClient(timeout_seconds=0)


def test_retries_arxiv_service_unavailable(monkeypatch):
    sleeps = []
    monkeypatch.setattr("src.ingestion.arxiv_client.time.sleep", sleeps.append)
    session = FakeSession()
    client = ArxivClient(session=session, delay_seconds=0)

    entries = client.query("cat:cs.CL")

    assert session.calls == 2
    assert sleeps == [1]
    assert entries[0]["paper_id"] == "2501.00001"
    assert entries[0]["published"] == "2025-01-01T00:00:00Z"
    assert entries[0]["primary_category"] == "cs.CL"
    assert entries[0]["authors"] == ["First Author", "Middle Author", "Last Author"]
    assert [author["author_order"] for author in entries[0]["author_records"]] == [
        "first",
        "middle",
        "last",
    ]
    assert "sortBy=relevance" in session.urls[-1]


def test_single_author_is_tagged_as_first():
    feed = ATOM_FEED.replace(
        "<author><name>Middle Author</name></author>\n"
        "    <author><name>Last Author</name></author>",
        "",
    )

    entry = ArxivClient._parse_feed(feed)[0]

    assert entry["author_records"] == [
        {"full_name": "First Author", "author_order": "first"}
    ]


def test_author_email_is_retained_when_present_in_atom_metadata():
    feed = ATOM_FEED.replace(
        "<author><name>First Author</name></author>",
        "<author><name>First Author</name>"
        "<arxiv:email>first@example.jp</arxiv:email></author>",
    )

    entry = ArxivClient._parse_feed(feed)[0]

    assert entry["author_records"][0]["email"] == "first@example.jp"


def test_paper_doi_is_retained_when_present_in_atom_metadata():
    feed = ATOM_FEED.replace(
        "<title>Example paper</title>",
        "<title>Example paper</title><arxiv:doi>10.1234/example</arxiv:doi>",
    )

    entry = ArxivClient._parse_feed(feed)[0]

    assert entry["doi"] == "10.1234/example"


def test_query_supports_ascending_submitted_date_order():
    session = FakeSession()
    session.responses = [FakeResponse(200, ATOM_FEED)]
    client = ArxivClient(session=session, delay_seconds=0)

    client.query(
        'au:"First Author"',
        max_results=100,
        sort_by="submittedDate",
        sort_order="ascending",
    )

    assert "sortBy=submittedDate" in session.urls[0]
    assert "sortOrder=ascending" in session.urls[0]
