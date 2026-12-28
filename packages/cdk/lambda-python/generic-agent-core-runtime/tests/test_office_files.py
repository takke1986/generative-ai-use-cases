"""The text of the user's SharePoint and OneDrive files, read by the runtime."""

import io
import json

import pytest

from src import office_files
from src.office_files import DOWNLOAD_URL, FILE_INFO_TOOL, FileNotReadable, download, extract_text, read_file, with_file_reader

URL = "https://example.sharepoint.com/download?tempauth=secret"


def saved(document):
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def docx_file():
    from docx import Document

    document = Document()
    document.add_paragraph("公開日は4月1日")
    table = document.add_table(rows=1, cols=2)
    table.cell(0, 0).text, table.cell(0, 1).text = "基本", "1,000円"
    document.add_paragraph("以上")
    return saved(document)


def pdf_file(text):
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    return out + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF" % xref


def test_word_keeps_the_order_of_paragraphs_and_tables():
    assert extract_text("plan.docx", docx_file()).split("\n") == ["公開日は4月1日", "基本 | 1,000円", "以上"]


def test_powerpoint_has_slides_and_notes():
    from pptx import Presentation

    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[0])
    slide.shapes.title.text = "新サービス"
    slide.notes_slide.notes_text_frame.text = "ここで料金の話"
    text = extract_text("plan.pptx", saved(presentation))
    assert "## Slide 1\n新サービス" in text and "Notes: ここで料金の話" in text


def test_excel_has_sheets_and_rows():
    from openpyxl import Workbook

    workbook = Workbook()
    workbook.active.title = "料金"
    workbook.active.append(["基本", 1000, None])
    assert extract_text("price.xlsx", saved(workbook)) == "## Sheet 料金\n基本 | 1000"


def test_pdf_and_text_files():
    assert "Launch on April 1" in extract_text("plan.pdf", pdf_file("Launch on April 1"))
    assert extract_text("memo.txt", "議事録".encode("cp932")) == "議事録"


def test_other_and_broken_files_are_explained():
    with pytest.raises(FileNotReadable, match="cannot be read"):
        extract_text("movie.mp4", b"x")
    # A protected Office file is not a zip archive
    with pytest.raises(FileNotReadable, match="protected"):
        extract_text("secret.docx", b"\xd0\xcf\x11\xe0")


def test_a_file_that_unpacks_to_too_much_is_not_read(monkeypatch):
    monkeypatch.setattr(office_files, "MAX_UNPACKED_BYTES", 100)
    with pytest.raises(FileNotReadable, match="too large"):
        extract_text("plan.docx", docx_file())


def test_downloads_only_from_sharepoint():
    for url in ("http://example.sharepoint.com/x", "https://example.com/x", "https://sharepoint.com.example.com/x", "https://169.254.169.254/x"):
        with pytest.raises(FileNotReadable):
            download(url)


class FakeGateway:
    def __init__(self, info, status="success"):
        self.result = {"status": status, "content": [{"text": info if isinstance(info, str) else json.dumps(info)}]}
        self.calls = []

    def call_tool_sync(self, tool_use_id, name, arguments):
        self.calls.append((name, arguments))
        return self.result


def test_a_long_file_comes_in_parts_and_the_link_is_not_shown(monkeypatch):
    monkeypatch.setattr(office_files, "download", lambda url: b"a" * 20_000 + b"b" * 5)
    gateway = FakeGateway({"name": "long.txt", "size": 20_005, DOWNLOAD_URL: URL})
    first = read_file(gateway, "d1", "i1")
    assert gateway.calls == [(FILE_INFO_TOOL, {"driveId": "d1", "itemId": "i1"})]
    assert "start=20000" in first and "b" * 5 not in first and "tempauth" not in first
    assert read_file(gateway, "d1", "i1", 20_000).endswith("bbbbb")


def test_the_request_to_connect_reaches_the_model():
    assert "MCP Elicitation required" in read_file(FakeGateway("MCP Elicitation required: ...", status="error"), "d1", "i1")


def test_folders_and_large_files_are_not_downloaded(monkeypatch):
    monkeypatch.setattr(office_files, "download", lambda url: pytest.fail("downloaded"))
    assert "folder" in read_file(FakeGateway({"name": "docs"}), "d1", "i1")
    assert "too large" in read_file(FakeGateway({"name": "big.pdf", "size": 10**9, DOWNLOAD_URL: URL}), "d1", "i1")


def test_the_agent_gets_the_reader_and_not_the_download_link_tool():
    tools = with_file_reader(FakeGateway({}), ["microsoft365files___searchFiles", FILE_INFO_TOOL])
    assert tools[0] == "microsoft365files___searchFiles"
    assert [t.tool_name for t in tools[1:]] == ["microsoft365_read_file"]
    assert with_file_reader(FakeGateway({}), ["github___get_me"]) == ["github___get_me"]
