"""Extract source excerpts while retaining the original page or section label."""
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from pypdf import PdfReader

from .http import ApiError


MAX_DOCUMENT_BYTES = 5 * 1024 * 1024


def read_document(name, data):
    label = Path(name).name[:140]
    suffix = Path(label).suffix.lower()
    sections = []
    try:
        if suffix == '.pdf':
            pages = PdfReader(BytesIO(data)).pages
            if len(pages) > 60:
                raise ApiError('Use a PDF with up to 60 pages.', 422)
            sections = [(f'Page {i}', page.extract_text() or '') for i, page in enumerate(pages, 1)]
        elif suffix in ('.txt', '.docx'):
            title, lines = 'Document text', []
            if suffix == '.docx':
                with ZipFile(BytesIO(data)) as archive:
                    if sum(item.file_size for item in archive.infolist()) > 20 * 1024 * 1024:
                        raise ApiError('This DOCX expands beyond the file limit.', 422)
                document = Document(BytesIO(data))
                paragraphs = [(p.text, bool(p.style and p.style.name.startswith('Heading'))) for p in document.paragraphs]
                paragraphs.extend((' '.join(cell.text for cell in row.cells), False) for table in document.tables for row in table.rows)
            else:
                paragraphs = [(line.lstrip('# ').strip() if line.startswith('#') else line, line.startswith('#'))
                              for line in data.decode('utf-8').splitlines()]
            for paragraph, heading in paragraphs:
                if heading and paragraph:
                    sections.append((title, '\n'.join(lines)))
                    title, lines = paragraph[:100], []
                lines.append(paragraph)
            sections.append((title, '\n'.join(lines)))
        else:
            raise ApiError('Choose a PDF, DOCX or UTF-8 TXT file.', 422)
    except ApiError:
        raise
    except Exception as error:
        raise ApiError('Could not read this file. Try a text-based PDF, DOCX or UTF-8 TXT.', 422) from error
    if sum(len(text) for _, text in sections) > 90000:
        raise ApiError('Use a document with up to 90,000 characters of text.', 422)
    chunks = []
    for location, text in sections:
        remaining = text.replace('\0', '').strip()
        while remaining:
            split = len(remaining)
            if split > 1250:
                split = max(900, remaining.rfind(' ', 900, 1251))
            excerpt = remaining[:split].strip()
            if excerpt:
                chunks.append({'excerpt': excerpt, 'location': location})
            if split == len(remaining):
                break
            remaining = remaining[split-140:].lstrip()
    if not any(any(char.isalnum() for char in chunk['excerpt']) for chunk in chunks):
        raise ApiError('This file has no extractable text.', 422)
    return label, chunks
