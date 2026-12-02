import { Router } from 'express';
import multer from 'multer';
import twitterText from 'twitter-text';

const imageLimit = 5_000_000;
const maxImages = 4;
const proc = multer({
  limits: { fieldSize: 8192, fields: 2, files: maxImages, fileSize: imageLimit, parts: 8 }
}).array('images', maxImages);
const pending = new Set();

function detectImage(buffer) {
  if (buffer.length >= 4 && buffer.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

function postText(body) {
  const { text: input = '', hashtags = '' } = body;
  if (typeof input !== 'string' || typeof hashtags !== 'string') return null;
  const text = input.trim();
  const tags = hashtags.trim().split(/[\s,]+/u).filter(Boolean).map(tag => '#' + tag.replace(/^#/, ''));
  if (tags.length > 20 || tags.some(tag => !/^#[\p{L}\p{M}\p{N}_]+$/u.test(tag) || !/[\p{L}_]/u.test(tag))) return null;
  const seen = new Set(twitterText.extractHashtags(text).map(tag => '#' + tag.toLowerCase()));
  const extra = [];
  for (const tag of tags) {
    const key = tag.toLowerCase();
    if (!seen.has(key)) extra.push(tag);
    seen.add(key);
  }
  return [text, extra.join(' ')].filter(Boolean).join('\n\n');
}

export function createPublishing({ xRequest, twitter, inbox }) {
  const router = Router();
  const jsonWrite = body => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

  router.post('/', (req, res, next) => {
    proc(req, res, error => {
      if (!error) return next();
      res.status(400).json({ error: 'Attach up to four JPEG, PNG or WebP images, each no larger than 5 MB.' });
    });
  }, async (req, res) => {
    const text = postText(req.body || {});
    if (text === null) return res.status(400).json({ error: 'Use hashtags made of letters, numbers or underscores, such as #SingaporeEvents.' });
    if (text && !twitterText.parseTweet(text).valid) return res.status(400).json({ error: 'Keep the post, including hashtags, within X’s 280-character limit.' });

    const images = (req.files || []).map(file => ({ ...file, type: detectImage(file.buffer) }));
    if (images.some(image => !image.type)) return res.status(400).json({ error: 'Use JPEG, PNG or WebP images.' });
    if (!text && !images.length) return res.status(400).json({ error: 'Add text, a hashtag or an image before publishing.' });
    if (pending.has(req.sessionID)) return res.status(409).json({ error: 'A post is already being published. Wait for it to finish.' });

    const { provider, token, scopes } = req.session;
    if (images.length && provider === 'direct' && scopes && !scopes.includes('media.write')) {
      return res.status(403).json({
        error: 'This X connection did not grant media.write. Disconnect and use Connect with X to authorize media uploads. No post was published.'
      });
    }
    const request = (path, body) => xRequest(provider, path, token, jsonWrite(body));
    pending.add(req.sessionID);
    let publishing = false;
    try {
      const mediaIds = [];
      for (const image of images) {
        const id = provider === 'twitterapi'
          ? await twitter.uploadImage(image)
          : (await request('/media/upload', {
              media: image.buffer.toString('base64'), media_category: 'tweet_image'
            })).data?.id;
        if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) {
          return res.status(422).json({ error: 'The provider did not confirm the image upload. No post was published.' });
        }
        mediaIds.push(id);
      }

      publishing = true;
      const id = provider === 'twitterapi'
        ? await twitter.publish({ text, mediaIds })
        : (await request('/tweets', {
            ...(text && { text }), ...(mediaIds.length && { media: { media_ids: mediaIds } })
          })).data?.id;
      if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) {
        return res.status(422).json({ error: 'The provider did not confirm publication. Check your X profile before retrying.' });
      }
      const url = `https://x.com/i/status/${id}`;
      await inbox.registerPost(req, { id, text, url });
      res.status(201).json({ id, url });
    } catch (error) {
      if (publishing && (!error.status || error.status >= 500)) {
        return res.status(502).json({ error: 'Could not confirm publication. Check your X profile before trying again.' });
      }
      throw error;
    } finally {
      pending.delete(req.sessionID);
    }
  });
  return router;
}
