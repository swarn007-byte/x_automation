import { element } from './agev0-sources.js';

export function createLibrary(trigger, mode, onChange = () => {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'age-library';
  dialog.setAttribute('aria-labelledby', 'age-library-title');
  dialog.innerHTML = `
    <header class="library-header">
      <div><h2 id="age-library-title">Agev0 source library</h2><p>Add documents Agev0 can cite in reply drafts.</p></div>
      <button type="button" class="library-close" aria-label="Close source library">×</button>
    </header>
    <div class="library-body">
      <form class="library-upload" hidden>
        <label for="age-library-file">Document</label>
        <input id="age-library-file" type="file" name="document" accept=".pdf,.docx,.txt" required>
        <p>PDF, DOCX or TXT · up to 5 MB</p>
        <div class="library-scope">
          <label for="age-library-scope">Limit to an X post ID <span>(optional)</span></label>
          <input id="age-library-scope" name="postId" type="text" inputmode="numeric" pattern="[0-9]{1,20}" maxlength="20">
        </div>
        <button type="submit" class="library-primary">Upload and index</button>
      </form>
      <p class="library-status" role="status"></p>
      <ul class="library-files" aria-label="Indexed documents"></ul>
    </div>`;
  document.body.append(dialog);
  const get = selector => dialog.querySelector(selector);
  const form = get('form');
  const status = get('.library-status');
  const list = get('.library-files');
  const submit = get('form button');
  const close = get('.library-close');
  get('.library-scope').hidden = mode === 'demo';
  let busy = false;

  async function request(path = '', body) {
    const response = await fetch('/api/agev0/library/' + mode + path, !body ? undefined : {
      method: 'POST',
      headers: body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
      body: body instanceof FormData ? body : JSON.stringify(body)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(response.status >= 500 ? 'The source index is unavailable. Check the database connection.' : result.error || 'Could not update the source library.');
    return result;
  }

  function render(data, message = '') {
    form.hidden = !data.enabled;
    status.textContent = data.enabled ? message || (data.documents.length ? '' : 'No documents indexed yet.')
      : 'Set AGEV0_DATABASE_URL to enable document uploads.';
    list.replaceChildren(...data.documents.map(file => {
      const item = element('li');
      const info = element('div');
      const indexed = file.chunks + (file.chunks === 1 ? ' chunk' : ' chunks');
      const method = file.vectors ? ' · ' + file.vectors + ' embedded' : ' · Keyword search';
      info.append(element('strong', file.label), element('p', 'Indexed · ' + indexed + method +
        (file.postScope ? ' · Post ' + file.postScope : '')));
      const remove = element('button', 'Remove');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + file.label);
      remove.addEventListener('click', () => update('Removing from index…', '/remove', { id: file.id }, 'Removed from index.'));
      item.append(info, remove);
      return item;
    }));
  }

  function setBusy(value) {
    busy = value;
    submit.disabled = value;
    close.disabled = value;
    for (const button of list.querySelectorAll('button')) button.disabled = value;
  }

  async function update(progress, path, body, done) {
    if (busy) return;
    setBusy(true);
    status.textContent = progress;
    try {
      render(await request(path, body), done);
      if (body instanceof FormData) form.reset();
      onChange();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      setBusy(false);
    }
  }

  trigger.addEventListener('click', async () => {
    form.hidden = true;
    list.replaceChildren();
    status.textContent = 'Loading sources…';
    dialog.showModal();
    try {
      render(await request());
    } catch (error) {
      status.textContent = error.message;
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    update('Extracting text and indexing…', '', new FormData(form), 'Document indexed.');
  });
}
