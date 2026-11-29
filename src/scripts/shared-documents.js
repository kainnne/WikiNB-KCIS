import {getAuthUrl, authHeaders} from './auth-client.js';
// Every library call sends the stored sign-in token as well as the cookie: Safari, iPhones and browsers that block
// third-party cookies drop the cookie, which used to make articles fail to load for some readers only.
export async function libraryFetch(path, options = {}) {
  return fetch(getAuthUrl() + '/api/library' + path, {credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(30000), ...options, headers: authHeaders(options.headers)});
}
export async function readSchoolDocuments(path = '') {
  let response;
  try { response = await libraryFetch(path); }
  catch { await new Promise(r => setTimeout(r, 800)); response = await libraryFetch(path); } // one retry on a network blip
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(data.error || 'Could not read documents'), {status: response.status});
  return data;
}
async function saveBlob(response, filename) {
  const url = URL.createObjectURL(await response.blob()), link = document.createElement('a');
  link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export async function downloadSchoolDocument(id, filename, converted = false) {
  const response = await libraryFetch('/files/' + encodeURIComponent(id) + (converted ? '/markdown' : '/download'));
  if (!response.ok) throw Error('Download failed');
  await saveBlob(response, converted ? filename.replace(/\.[^.]+$/, '.md') : filename);
}

// Images and file links inside an article point at the API. A plain <img src> cannot carry the token, so load them
// with it and show them from memory; links download the same way.
export function resolveDocumentAssets(root) {
  root.querySelectorAll('img[src^="/api/library/"]').forEach(img => {
    const path = img.getAttribute('src').slice('/api/library'.length);
    img.removeAttribute('src');
    libraryFetch(path).then(r => r.ok ? r.blob() : Promise.reject()).then(blob => { img.src = URL.createObjectURL(blob); }).catch(() => { img.src = getAuthUrl() + '/api/library' + path; });
  });
  root.querySelectorAll('a[href^="/api/library/"]').forEach(link => {
    const path = link.getAttribute('href').slice('/api/library'.length);
    link.setAttribute('href', getAuthUrl() + '/api/library' + path);
    link.addEventListener('click', async event => {
      event.preventDefault();
      try { const r = await libraryFetch(path); if (!r.ok) throw 0; await saveBlob(r, decodeURIComponent((link.textContent || 'file').trim())); }
      catch { window.open(link.href, '_blank', 'noopener'); }
    });
  });
}
