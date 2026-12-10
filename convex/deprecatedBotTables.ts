// Tables retired with the cross-Mac Bot workspace features. Convex refuses a
// deploy that drops a table while production still has rows, so these remain
// as permissive shells even though nothing reads or writes them now.
import { defineTable } from 'convex/server';
import { v } from 'convex/values';

export const deprecatedBotTables = {
  botWorkerTargets: defineTable(v.any()),
  botWorkerJobs: defineTable(v.any()),
  botWorkspaceOwners: defineTable(v.any()),
  botWorkspaceParts: defineTable(v.any()),
  botWorkspaceMoveCancellations: defineTable(v.any()),
  botWorkspaceRetiredSources: defineTable(v.any()),
  botWorkspaceRetiredNoteReceipts: defineTable(v.any()),
  botWorkspaceErasedNotes: defineTable(v.any()),
  botNoteDraftCopies: defineTable(v.any()),
};
