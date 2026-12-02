import { hostText } from './avatar-i18n.mjs';

let code;
if (typeof window !== 'undefined') {
  const { hash, pathname, search } = window.location;
  code = hash.slice(1);
  window.history.replaceState(null, '', pathname + search);
}

async function request(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    headers: { 'X-Threadbear-Profile': code, ...(data !== undefined && { 'Content-Type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

export const readCatalog = () => request('/api/creation/catalog');
export const submitDraft = draft => request('/api/creation/submit', 'POST', draft);
export const resumeCreation = operationId => request('/api/creation/resume', 'POST', { operationId });
export const cancelCreation = () => request('/api/creation/cancel', 'POST');
export const photos = {
  avatarLibrary: ({ offset, limit }) => request('/api/avatar-library?' + new URLSearchParams({ offset, limit })),
  importAvatars: items => request('/api/avatar-library', 'POST', { items }),
  deleteAvatar: id => request('/api/avatar-library', 'DELETE', { id }),
};

// The original local-agent picker calls these two DSH endpoints. Both now
// read the catalog the local Threadbear owner already approved.
export async function call(endpoint) {
  if (endpoint !== 'local-agents' && endpoint !== 'local-agent-refresh') {
    throw new Error(hostText('This operation is unavailable from the Bot creation form.'));
  }
  return { detected: (await readCatalog()).agents, custom: [] };
}
