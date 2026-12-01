import { z } from 'zod';
import { teamGrant, type Team, type TeamGrant } from './team-state.ts';

export const chiefGrantsTarget = z.strictObject({ teamId: z.uuid(), chiefId: z.uuid() });
export const chiefGrantsAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read') }),
  z.strictObject({ action: z.literal('save'), expectedRevision: z.int().positive(), grant: teamGrant }),
]);
type Action = z.infer<typeof chiefGrantsAction>;
type NamedBot = { id: string; name: string };
type NamedGroup = { id: string; title: string };
export type ChiefGrantsSnapshot = {
  team: Pick<Team, 'id' | 'title' | 'revision' | 'memberIds' | 'chiefIds' | 'grantByChief'>;
  chiefId: string;
  chiefName: string;
  bots: NamedBot[];
  groups: NamedGroup[];
};
export type ChiefGrantsPorts = {
  subject: () => ChiefGrantsSnapshot | undefined;
  save: (revision: number, grant: TeamGrant) => void;
};

export function chiefGrantsPanel({ subject, save }: ChiefGrantsPorts) {
  return {
    subject,
    run(input: Action): Promise<{ snapshot: ChiefGrantsSnapshot }> {
      if (input.action === 'save') save(input.expectedRevision, input.grant);
      const snapshot = subject();
      if (!snapshot) throw new Error('Reopen Chief grants in Threadbear.');
      return Promise.resolve({ snapshot });
    },
  };
}
