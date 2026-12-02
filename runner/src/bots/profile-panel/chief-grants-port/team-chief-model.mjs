import { hostText } from '../avatar-i18n.mjs';

// Chief grant controls use the existing Threadbear grant schema.
export const MANAGED_FIELDS = Object.freeze([
  'name',
  'role',
  'instructions',
  'model',
  'effort',
  'workFolder',
  'color',
  'avatar',
]);

const SEEDS = Object.freeze({
  updateOtherBot: () => ({ botIds: [], fields: [] }),
  stopOtherBot: () => ({ botIds: [] }),
  createGroup: () => ({ memberBotIds: [], maxCreated: 1 }),
  updateGroup: () => ({ groupIds: [] }),
});

export const clone = value =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

export function grantFor(team, chiefId) {
  return clone(team.grantByChief?.[chiefId] ?? {});
}

export function canEnableOperation(grant, operation) {
  if (operation === 'createBot') {
    return Array.isArray(grant?.createBot?.templates) && grant.createBot.templates.length > 0;
  }
  return operation in SEEDS;
}

export function withOperation(grant, operation, on) {
  const next = clone(grant) ?? {};
  if (!on) {
    delete next[operation];
    return pruneTemplateReferences(next);
  }
  if (next[operation] === undefined) {
    if (!canEnableOperation(next, operation)) {
      throw new Error(hostText('This operation needs a saved template before it can be enabled.'));
    }
    next[operation] = SEEDS[operation]();
  }
  return pruneTemplateReferences(next);
}

export function setGrantOperation(grant, operation, value) {
  const next = clone(grant) ?? {};
  if (value === undefined) delete next[operation];
  else next[operation] = clone(value);
  return pruneTemplateReferences(next);
}

export function updateOperation(grant, operation, patch) {
  const current = grant?.[operation];
  if (current === undefined && !SEEDS[operation]) {
    throw new Error(hostText('This operation needs a saved template before it can be edited.'));
  }
  return setGrantOperation(grant, operation, {
    ...(clone(current) ?? SEEDS[operation]?.() ?? {}),
    ...clone(patch),
  });
}

export function toggleOperationId(grant, operation, key, id) {
  const current = grant?.[operation];
  if (current === undefined) throw new Error(hostText('Enable the operation first.'));
  const list = current[key] ?? [];
  const next = list.includes(id) ? list.filter(item => item !== id) : [...list, id];
  return updateOperation(grant, operation, { [key]: next });
}

export function removeTemplate(grant, templateId) {
  const next = clone(grant) ?? {};
  if (!next.createBot) return next;
  const templates = next.createBot.templates.filter(template => template.id !== templateId);
  if (templates.length === 0) delete next.createBot;
  else next.createBot = { ...next.createBot, templates };
  return pruneTemplateReferences(next);
}

export function pruneTemplateReferences(grant) {
  const next = clone(grant) ?? {};
  if (!next.createGroup?.sameRequestTemplateIds) return next;
  const templateIds = new Set((next.createBot?.templates ?? []).map(template => template.id));
  const selected = [...new Set(next.createGroup.sameRequestTemplateIds)]
    .filter(id => templateIds.has(id));
  if (selected.length === 0) delete next.createGroup.sameRequestTemplateIds;
  else next.createGroup.sameRequestTemplateIds = selected;
  return next;
}
