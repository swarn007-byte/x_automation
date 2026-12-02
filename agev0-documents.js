import { extname } from 'node:path';
import { unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';

export const maxDocumentBytes = 5 * 1024 * 1024;
const maxText = 90_000;
const maxChunk = 1250;
const overlap = 140;

function documentError(message) {
  return Object.assign(Error(message), { status: 422 });
}

function textSections(text) {
  const sections = [{ text: '', location: 'Document text' }];
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,6}\s+\S/.test(line)) {
      const heading = line.replace(/^#+\s+/, '').slice(0, 100);
      sections.push({ text: heading + '\n', location: heading });
    } else {
      sections.at(-1).text += line + '\n';
    }
  }
  return sections;
}

async function pdfSections(buffer) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: true });
  try {
    const doc = await task.promise;
    if (doc.numPages > 60) throw documentError('Use a PDF of up to 60 pages.');
    const sections = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      sections.push({
        text: content.items.map(item => item.str ? item.str + (item.hasEOL ? '\n' : ' ') : '').join(''),
        location: 'Page ' + n
      });
    }
    return sections;
  } finally {
    await task.destroy();
  }
}

function docxSections(buffer) {
  const contents = unzipSync(new Uint8Array(buffer), {
    filter: file => file.name === 'word/document.xml' && file.originalSize <= 2 * 1024 * 1024
  });
  const xml = contents['word/document.xml'] && new TextDecoder().decode(contents['word/document.xml']);
  if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw documentError('The DOCX file could not be read.');
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false });
  const sections = [{ text: '', location: 'Document text' }];
  function getText(nodes) {
    return nodes.map(node => node['#text'] ?? (node['w:tab'] ? ' ' : Object.values(node)
      .filter(Array.isArray).map(getText).join(''))).join('');
  }
  function visit(nodes) {
    for (const node of nodes) {
      if (node['w:p']) {
        const paragraph = node['w:p'];
        const text = getText(paragraph).trim();
        if (!text) continue;
        const style = paragraph.find(child => child['w:pPr'])?.['w:pPr']
          .find(child => child['w:pStyle'])?.[':@']?.['@_w:val'];
        if (/^Heading\d/i.test(style || '')) sections.push({ text: text + '\n', location: text.slice(0, 100) });
        else sections.at(-1).text += text + '\n';
      } else {
        for (const children of Object.values(node).filter(Array.isArray)) visit(children);
      }
    }
  }
  visit(parser.parse(xml));
  return sections;
}

function chunkSections(sections) {
  const chunks = [];
  for (const { text, location } of sections) {
    const content = text.replace(/\0/g, '').trim();
    let start = 0;
    while (start < content.length) {
      let end = Math.min(start + maxChunk, content.length);
      if (end < content.length) {
        const paragraph = content.lastIndexOf('\n', end);
        const space = content.lastIndexOf(' ', end);
        const split = paragraph > start + 550 ? paragraph : space;
        if (split > start + 550) end = split;
      }
      const excerpt = content.slice(start, end).trim();
      if (excerpt) chunks.push({ excerpt, location });
      if (end === content.length) break;
      const nextWord = content.indexOf(' ', end - overlap);
      start = nextWord >= start + 300 && nextWord < end ? nextWord + 1 : end - overlap;
    }
  }
  return chunks;
}

export async function readDocument(file) {
  const label = file.originalname.trim().slice(0, 140);
  let sections;
  try {
    switch (extname(label).toLowerCase()) {
      case '.txt':
        sections = textSections(new TextDecoder('utf-8', { fatal: true }).decode(file.buffer));
        break;
      case '.pdf':
        if (!file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw Error('Expected PDF');
        sections = await pdfSections(file.buffer);
        break;
      case '.docx':
        sections = docxSections(file.buffer);
        break;
      default:
        throw documentError('Choose a PDF, DOCX or UTF-8 TXT file.');
    }
  } catch (error) {
    if (error.status) throw error;
    throw documentError('Could not read this file. Try a text-based PDF, DOCX or UTF-8 TXT.');
  }
  if (sections.reduce((total, section) => total + section.text.length, 0) > maxText) {
    throw documentError('Use a document with up to 90,000 characters of text.');
  }
  const chunks = chunkSections(sections);
  if (!chunks.length || !chunks.some(chunk => /[\p{L}\p{N}]/u.test(chunk.excerpt))) {
    throw documentError('This file has no extractable text. Use a text-based PDF or export it as TXT.');
  }
  return { label, chunks };
}
