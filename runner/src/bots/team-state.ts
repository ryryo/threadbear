import { z } from 'zod';

const id = z.uuid();
const revision = z.int().positive();
const originalProfileFields = z.enum(['name', 'role', 'instructions']);
const fields = z.enum([...originalProfileFields.options, 'model', 'effort', 'workFolder', 'color', 'avatar']);
export type ManagedProfileField = z.infer<typeof fields>;
export const usesExtendedProfileFields = (grant: TeamGrant) =>
  grant.updateOtherBot?.fields.some(field => !originalProfileFields.safeParse(field).success) === true;
const template = z.object({
  id: z.string().trim().min(1),
  role: z.string(),
  instructions: z.string(),
  accountId: z.string().min(1),
  model: z.string().min(1),
  folder: z.string().min(1),
  permissionCeiling: z.enum(['plan', 'ask', 'auto', 'full']),
});
export const teamGrant = z.object({
  createBot: z.object({ maxCreated: z.int().positive(), templates: z.array(template).min(1) }).optional(),
  updateOtherBot: z.object({ botIds: z.array(id), fields: z.array(fields) }).optional(),
  stopOtherBot: z.object({ botIds: z.array(id) }).optional(),
  createGroup: z.object({ memberBotIds: z.array(id), maxCreated: z.int().positive(),
    sameRequestTemplateIds: z.array(z.string().min(1)).optional(),
  }).optional(),
  updateGroup: z.object({ groupIds: z.array(id) }).optional(),
}).refine(grant => {
  const selected = grant.createGroup?.sameRequestTemplateIds ?? [];
  const templates = new Set(grant.createBot?.templates.map(entry => entry.id));
  return new Set(selected).size === selected.length && selected.every(templateId => templates.has(templateId));
}, 'Choose distinct Group member templates from this Chief’s Bot creation grant.');

export const chiefCreationOrigin = z.strictObject({
  workspaceId: id, ownerRunnerId: z.string().min(1), epoch: revision,
  teamId: id, chiefId: id, conversationId: id, threadId: id, turnId: id,
  inputSeq: revision, policyOrdinal: z.int().nonnegative(),
});
export type ChiefCreationOrigin = z.infer<typeof chiefCreationOrigin>;
const chiefBotCreation = z.strictObject({
  origin: chiefCreationOrigin, receiptId: id, fingerprint: z.hash('sha256'),
  templateId: z.string().min(1), botRevision: revision, teamRevision: revision,
});
export type ChiefBotCreation = z.infer<typeof chiefBotCreation>;
export const teamRecord = z.object({
  id,
  title: z.string().min(1),
  memberIds: z.array(id),
  chiefIds: z.array(id),
  chiefEnabled: z.boolean(),
  revision,
  grantByChief: z.record(id, teamGrant),
  audit: z.array(z.object({
    at: z.iso.datetime(),
    kind: z.enum(['created', 'membership', 'chief', 'grants', 'bot-created', 'bot-updated', 'bot-stopped']),
    botId: id.optional(),
    actorId: id.optional(),
    reason: z.string().optional(),
    chiefCreation: chiefBotCreation.optional(),
  })),
});
export type Team = z.infer<typeof teamRecord>;
export type TeamGrant = z.infer<typeof teamGrant>;
export type TeamAudit = Team['audit'][number];

export function validateTeam(team: Team, botIds: ReadonlySet<string>): void {
  const members = new Set(team.memberIds);
  if (members.size !== team.memberIds.length || team.memberIds.some(id => !botIds.has(id)) ||
      new Set(team.chiefIds).size !== team.chiefIds.length || team.chiefIds.some(id => !members.has(id)) ||
      (team.chiefEnabled && !team.chiefIds.length) ||
      Object.keys(team.grantByChief).some(id => !team.chiefIds.includes(id))) {
    throw new Error('Bot team has inconsistent member, Chief or grant identities');
  }
  const receipts = new Set<string>();
  for (const event of team.audit) {
    const proof = event.chiefCreation;
    if (!proof) continue;
    if (event.kind !== 'bot-created' || !event.botId || !botIds.has(event.botId) || event.actorId !== proof.origin.chiefId ||
        proof.origin.teamId !== team.id || proof.teamRevision > team.revision || receipts.has(proof.receiptId)) {
      throw new Error('Bot team has inconsistent Chief creation receipts');
    }
    receipts.add(proof.receiptId);
  }
}
