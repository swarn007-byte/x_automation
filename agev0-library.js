import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { maxDocumentBytes, readDocument } from './agev0-documents.js';

export function createAgev0Library(index, local) {
  const router = Router();
  const upload = multer({
    limits: { fileSize: maxDocumentBytes, files: 1, fields: 1, fieldSize: 70, parts: 3 }
  }).single('document');

  router.use('/:mode', (req, res, next) => {
    if (req.params.mode === 'live' && req.session.account?.id) {
      req.libraryAccount = 'x:' + req.session.account.id;
    } else if (req.params.mode === 'demo' && local) {
      if (index) req.libraryAccount = req.session.agev0DemoAccount ||= 'demo:' + randomUUID();
    } else {
      return res.status(401).json({ error: 'Connect X to manage this source library.' });
    }
    next();
  });

  router.get('/:mode', async (req, res) => {
    if (!index) return res.json({ enabled: false, documents: [] });
    res.json({ enabled: true, documents: await index.listDocuments(req.libraryAccount) });
  });

  router.post('/:mode', (req, res, next) => {
    if (!index) return res.status(503).json({ error: 'Configure AGEV0_DATABASE_URL to index documents.' });
    upload(req, res, error => {
      if (error) return res.status(400).json({ error: 'Upload one PDF, DOCX or TXT file of up to 5 MB.' });
      next();
    });
  }, async (req, res) => {
    if (!req.file?.size) return res.status(400).json({ error: 'Select a non-empty document.' });
    const postScope = req.body?.postId ?? '';
    if (typeof postScope !== 'string' || (postScope && !/^\d{1,20}$/.test(postScope))) {
      return res.status(400).json({ error: 'Use an X post ID consisting of digits, or leave the field blank.' });
    }
    const document = await readDocument(req.file);
    await index.indexDocument(req.libraryAccount, { ...document, buffer: req.file.buffer, postScope });
    res.status(201).json({ enabled: true, documents: await index.listDocuments(req.libraryAccount) });
  });

  router.post('/:mode/remove', async (req, res) => {
    if (!index) return res.status(503).json({ error: 'Configure AGEV0_DATABASE_URL to index documents.' });
    const id = req.body?.id;
    if (typeof id !== 'string' || !/^doc-[a-f0-9]{64}$/.test(id) ||
        !await index.removeDocument(req.libraryAccount, id)) {
      return res.status(404).json({ error: 'That document is no longer in this library.' });
    }
    res.json({ enabled: true, documents: await index.listDocuments(req.libraryAccount) });
  });

  return router;
}
