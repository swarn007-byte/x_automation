export function createPublisher(api, onPublished, openInbox) {
  const get = id => document.getElementById(id);
  const open = get('create-post');
  const dialog = get('post-dialog');
  const form = get('post-form');
  const text = get('post-text');
  const hashtags = get('post-hashtags');
  const files = get('post-images');
  const attachments = get('post-attachments');
  const feedback = get('post-feedback');
  const publish = get('post-publish');
  const close = get('post-cancel');
  let account;
  let provider;
  let images = [];
  let busy = false;
  let published = false;

  function tags() {
    return hashtags.value.trim().split(/[\s,]+/u).filter(Boolean).map(tag => '#' + tag.replace(/^#/, ''));
  }

  function updateText() {
    const extra = tags();
    get('post-count').textContent = Array.from(text.value).length + ' text characters';
    get('post-tags').replaceChildren(...extra.slice(0, 20).map(tag => {
      const chip = document.createElement('span');
      chip.textContent = tag;
      return chip;
    }));
  }

  function renderImages() {
    attachments.replaceChildren(...images.map((entry, index) => {
      const item = document.createElement('li');
      const image = document.createElement('img');
      image.src = entry.url;
      image.alt = entry.file.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove ' + entry.file.name);
      remove.addEventListener('click', () => {
        URL.revokeObjectURL(entry.url);
        images.splice(index, 1);
        renderImages();
        files.focus();
      });
      item.append(image, remove);
      return item;
    }));
  }

  function setBusy(value) {
    busy = value;
    close.disabled = value;
    for (const input of [text, hashtags, files, ...attachments.querySelectorAll('button')]) {
      input.disabled = value || published;
    }
    publish.disabled = value;
    publish.textContent = value ? 'Publishing…' : published ? 'Done' : 'Publish post';
  }

  function reset() {
    for (const image of images) URL.revokeObjectURL(image.url);
    images = [];
    form.reset();
    published = false;
    feedback.textContent = '';
    renderImages();
    updateText();
    setBusy(false);
  }

  open.addEventListener('click', () => {
    if (!account) return;
    reset();
    get('post-identity').textContent = (provider === 'twitterapi' ? 'Configured posting account @' : 'Posting as @') + account.username;
    dialog.showModal();
    text.focus();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', reset);
  text.addEventListener('input', updateText);
  hashtags.addEventListener('input', updateText);

  files.addEventListener('change', () => {
    const selected = [...files.files];
    files.value = '';
    if (images.length + selected.length > 4) {
      feedback.textContent = 'Select up to four images.';
      return;
    }
    if (selected.some(file => !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ||
      !file.size || file.size > 5_000_000)) {
      feedback.textContent = 'Each image must be JPEG, PNG or WebP and no larger than 5 MB.';
      return;
    }
    feedback.textContent = '';
    images.push(...selected.map(file => ({ file, url: URL.createObjectURL(file) })));
    renderImages();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !account) return;
    if (published) return dialog.close();
    if (!text.value.trim() && !hashtags.value.trim() && !images.length) {
      feedback.textContent = 'Add text, a hashtag or an image to publish.';
      text.focus();
      return;
    }
    const body = new FormData();
    body.set('text', text.value);
    body.set('hashtags', hashtags.value);
    for (const image of images) body.append('images', image.file);
    setBusy(true);
    feedback.textContent = images.length ? 'Uploading images and publishing on X…' : 'Publishing on X…';
    try {
      const post = await api('/api/publish', body);
      const link = document.createElement('a');
      link.href = post.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View post on X';
      const inboxButton = document.createElement('button');
      inboxButton.type = 'button';
      inboxButton.textContent = 'Open Inbox';
      inboxButton.addEventListener('click', () => {
        dialog.close();
        openInbox();
      });
      feedback.replaceChildren(document.createTextNode('Published. '), link, ' ', inboxButton);
      published = true;
      onPublished();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      setBusy(false);
    }
  });

  return {
    setAccount(next, nextProvider) {
      account = next;
      provider = nextProvider;
      open.hidden = !account;
      if (!account && dialog.open) dialog.close();
    }
  };
}
