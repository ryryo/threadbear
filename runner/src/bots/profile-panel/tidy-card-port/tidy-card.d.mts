export type TidyScope = 'own' | 'team' | 'group';
export type TidyItem = Readonly<
  | { op: 'merged' | 'retired'; text: string }
  | { op: 'moved'; text: string; topic: string }
>;
export type Tidy = Readonly<{
  scope: TidyScope;
  batch: string;
  at?: string;
  merged: number;
  moved: number;
  retired: number;
  items: readonly TidyItem[];
}>;
export type EntriesTidyProps<View extends { tidy: Tidy | null }> = {
  ownerId: string;
  view: View | null;
  actions: { memoryTidyUndo(ownerId: string, scope: TidyScope, batch: string): Promise<View | undefined> };
  /** Optional when the host already applied the refreshed view through its ordered loader. */
  show?(view: View): void;
  language?: 'en' | 'ja';
  hostText?(message: string): string;
  /** False as soon as the panel closes, even if it is still animating out. Defaults to true. */
  active?: boolean;
};
export function EntriesTidyNote<View extends { tidy: Tidy | null }>(props: EntriesTidyProps<View>): import('react').ReactNode;
