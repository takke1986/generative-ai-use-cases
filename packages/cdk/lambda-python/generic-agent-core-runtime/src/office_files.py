"""Reads the text of the user's SharePoint and OneDrive files.

The gateway only passes JSON, so the model cannot get a file through it. The
runtime asks the gateway, as the user, for the file's details, which include
a short-lived download link, downloads the file itself and gives the model
its text. The link never reaches the model.
"""

import io
import json
import logging
import uuid
import zipfile
from typing import Any
from urllib.parse import urlsplit

import httpx
from strands import tool

logger = logging.getLogger(__name__)

# The gateway tool with the download link, for the runtime only
FILE_INFO_TOOL = "microsoft365files___getFileInfo"
DOWNLOAD_URL = "@microsoft.graph.downloadUrl"
# Where Microsoft 365 serves the files of an organization
DOWNLOAD_HOST = ".sharepoint.com"
MAX_FILE_BYTES = 20 * 1024 * 1024
# Office files are zip archives: a small one can unpack to a huge one
MAX_UNPACKED_BYTES = 200 * 1024 * 1024
# Characters given to the model at a time
MAX_TEXT = 20_000
DOWNLOAD_TIMEOUT_SECONDS = 60
TEXT_TYPES = {"txt", "md", "csv", "tsv", "json", "xml", "html", "htm", "log", "yaml", "yml"}


class FileNotReadable(Exception):
    """The file cannot be read; the message is for the model."""


def _check_archive(data: bytes) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if sum(info.file_size for info in archive.infolist()) > MAX_UNPACKED_BYTES:
            raise FileNotReadable("The file is too large to read.")


def _table_lines(table: Any) -> list[str]:
    return [" | ".join(cell.text.strip().replace("\n", " ") for cell in row.cells) for row in table.rows]


def _docx(data: bytes) -> str:
    from docx import Document
    from docx.table import Table

    lines: list[str] = []
    for block in Document(io.BytesIO(data)).iter_inner_content():
        lines.extend(_table_lines(block) if isinstance(block, Table) else [block.text])
    return "\n".join(lines)


def _shape_lines(shape: Any) -> list[str]:
    if hasattr(shape, "shapes"):
        return [line for inner in shape.shapes for line in _shape_lines(inner)]
    if getattr(shape, "has_table", False):
        return _table_lines(shape.table)
    return [shape.text_frame.text] if shape.has_text_frame else []


def _pptx(data: bytes) -> str:
    from pptx import Presentation

    lines: list[str] = []
    for number, slide in enumerate(Presentation(io.BytesIO(data)).slides, start=1):
        lines.append(f"## Slide {number}")
        for shape in slide.shapes:
            lines.extend(_shape_lines(shape))
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                lines.append(f"Notes: {notes}")
    return "\n".join(lines)


def _xlsx(data: bytes) -> str:
    from openpyxl import load_workbook

    lines: list[str] = []
    workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    try:
        for sheet in workbook.worksheets:
            lines.append(f"## Sheet {sheet.title}")
            for row in sheet.iter_rows(values_only=True):
                cells = ["" if value is None else str(value) for value in row]
                if any(cells):
                    lines.append(" | ".join(cells).rstrip(" |"))
    finally:
        workbook.close()
    return "\n".join(lines)


def _pdf(data: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted and not reader.decrypt(""):
        raise FileNotReadable("The file is protected with a password.")
    return "\n".join(f"## Page {number}\n{page.extract_text()}" for number, page in enumerate(reader.pages, start=1))


READERS = {"docx": _docx, "pptx": _pptx, "xlsx": _xlsx, "pdf": _pdf}


def extract_text(name: str, data: bytes) -> str:
    """The text of the file, by the extension of its name."""
    extension = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if extension in TEXT_TYPES:
        for encoding in ("utf-8-sig", "cp932"):
            try:
                return data.decode(encoding)
            except UnicodeDecodeError:
                continue
        return data.decode("utf-8", errors="replace")
    reader = READERS.get(extension)
    if reader is None:
        raise FileNotReadable(f"Files of this type ({extension or 'no extension'}) cannot be read. Word (docx), PowerPoint (pptx), Excel (xlsx), PDF and text files can.")
    try:
        if extension != "pdf":
            _check_archive(data)
        return reader(data)
    except FileNotReadable:
        raise
    except Exception as e:
        # Also what an encrypted Office file, which is not a zip archive, ends in
        logger.warning(f"Could not read a {extension} file: {type(e).__name__}")
        raise FileNotReadable("The file could not be read. It may be damaged, or protected with a password or a sensitivity label.") from e


def download(url: str) -> bytes:
    """The file behind a download link that Microsoft Graph gave."""
    parts = urlsplit(url)
    if parts.scheme != "https" or not (parts.hostname or "").endswith(DOWNLOAD_HOST):
        raise FileNotReadable("The file is not on SharePoint or OneDrive.")
    data = bytearray()
    try:
        with httpx.stream("GET", url, timeout=DOWNLOAD_TIMEOUT_SECONDS, follow_redirects=False) as response:
            if response.status_code != 200:
                raise FileNotReadable(f"The file could not be downloaded (status {response.status_code}).")
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > MAX_FILE_BYTES:
                    raise FileNotReadable("The file is too large to read (over 20 MB).")
    except httpx.HTTPError as e:
        # The error can hold the link, which works for anyone: keep it out
        raise FileNotReadable("The file could not be downloaded.") from e
    return bytes(data)


def read_file(gateway_client: Any, drive_id: str, item_id: str, start: int = 0) -> str:
    result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=FILE_INFO_TOOL, arguments={"driveId": drive_id, "itemId": item_id})
    text = "\n".join(c.get("text") or "" for c in result.get("content", []) if isinstance(c, dict))
    if result.get("status") == "error":
        # Such as the request to connect Microsoft 365
        return f"Error: {text[:2000]}"
    try:
        info = json.loads(text)
        name, size, url = info["name"], info.get("size") or 0, info.get(DOWNLOAD_URL)
    except (ValueError, KeyError, TypeError, AttributeError):
        return "Error: The file was not found."
    try:
        if not url:
            raise FileNotReadable("This is a folder or a page, not a file that can be read.")
        if size > MAX_FILE_BYTES:
            raise FileNotReadable("The file is too large to read (over 20 MB).")
        content = extract_text(name, download(url)).strip()
    except FileNotReadable as e:
        return f"Error: {name}: {e}"
    if not content:
        return f"{name} has no text that can be read. It may be made of images only."
    start = max(start, 0)
    end = min(start + MAX_TEXT, len(content))
    if start >= len(content):
        return f"{name} has only {len(content)} characters."
    more = f" To read on, call this again with start={end}." if end < len(content) else " This is the end of the file."
    return f"{name}, characters {start} to {end} of {len(content)}.{more}\n---\n{content[start:end]}"


def read_file_tool(gateway_client: Any) -> Any:
    @tool(name="microsoft365_read_file")
    def microsoft365_read_file(drive_id: str, item_id: str, start: int = 0) -> str:
        """Read the text of a SharePoint or OneDrive file that the user can open: Word, PowerPoint, Excel, PDF or a text file.

        Long files come in parts of 20,000 characters.

        Args:
            drive_id: parentReference.driveId of the file, from searchFiles
            item_id: The id of the file, from searchFiles
            start: The character to start from; 0, or what the previous part says
        """
        return read_file(gateway_client, drive_id, item_id, start)

    return microsoft365_read_file


def with_file_reader(gateway_client: Any, tools: list[Any]) -> list[Any]:
    """The gateway's tools with the file reader in place of the tool that has the download link."""
    others = [t for t in tools if str(getattr(t, "tool_name", t)) != FILE_INFO_TOOL]
    return others if len(others) == len(tools) else [*others, read_file_tool(gateway_client)]
