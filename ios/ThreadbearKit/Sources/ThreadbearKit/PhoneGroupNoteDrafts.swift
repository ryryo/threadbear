import Foundation
import Observation

/// In-process drafts owned by the Bots navigation stack, not by any one authorized read.
/// This never stores a notes reply or reads/writes the registered on-disk draft store.
@MainActor @Observable
public final class PhoneGroupNoteDrafts {
    public struct Access {
        public let group: PhoneGroupLocator
        fileprivate let pairing: Pairing
        private let currentMemory: () -> PhoneBotWorkspace?

        public init(group: PhoneGroupLocator, pairing: Pairing, currentMemory: @escaping () -> PhoneBotWorkspace?) {
            self.group = group
            self.pairing = pairing
            self.currentMemory = currentMemory
        }

        public var workspace: PhoneBotWorkspace? {
            guard let workspace = currentMemory(), workspace.ownerRunnerId == group.runnerId,
                  workspace.id == group.workspaceId, workspace.epoch == group.epoch,
                  workspace.notes.count == 1, let scope = workspace.notes.first,
                  scope.scope == "group", scope.scopeId == group.groupId else { return nil }
            return workspace
        }
    }

    public struct Draft: Equatable {
        public var note: PhoneBotNoteDraft
        public var submitted = false
        public var conflictRevision: String?

        public init(_ note: PhoneBotNoteDraft) { self.note = note }

        public func action(for group: PhoneGroupLocator) -> PhoneBotAction? {
            guard conflictRevision == nil else { return nil }
            if let id = note.removingEntryId {
                return .removeNote(scope: "group", scopeId: group.groupId, revision: note.revision, entryId: id)
            }
            guard !note.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            if let id = note.entryId {
                return .editNote(scope: "group", scopeId: group.groupId, revision: note.revision, entryId: id, text: note.text)
            }
            return .addNote(scope: "group", scopeId: group.groupId, revision: note.revision, text: note.text)
        }
    }

    public enum State: Equatable {
        case unavailable, withdrawn
        case checking(PhoneBotNoteTarget)
        case ready(Draft?)
    }

    private var pairing: Pairing?
    private var drafts: [PhoneGroupLocator: Draft] = [:]
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public func use(_ pairing: Pairing?) {
        guard self.pairing != pairing else { return }
        drafts.removeAll()
        self.pairing = pairing
    }

    private func target(_ draft: Draft, in group: PhoneGroupLocator) -> PhoneBotNoteTarget? {
        draft.note.target(workspaceId: group.workspaceId, kind: "group", scopeId: group.groupId)
    }

    private func canKeep(_ draft: Draft, group: PhoneGroupLocator, scope: PhoneBotWorkspace.NoteScope) -> Bool {
        if draft.note.entryId == nil && draft.note.removingEntryId == nil { return true }
        guard let target = target(draft, in: group), !PhoneBotNoteDraft.wasErased(target, in: defaults) else { return false }
        return scope.rows.contains { $0.id == target.entryId && $0.pinned != true }
    }

    public func state(_ current: Access, cleared: PhoneBotNoteTarget?) -> State {
        guard current.pairing == pairing, let scope = current.workspace?.notes.first else { return .unavailable }
        guard let draft = drafts[current.group] else { return .ready(nil) }
        guard canKeep(draft, group: current.group, scope: scope) else { return .withdrawn }
        if let target = target(draft, in: current.group), cleared != target { return .checking(target) }
        return .ready(draft)
    }

    /// Do not write from a departed read, or let an old receipt replace a later edit.
    @discardableResult
    public func replace(_ previous: Draft?, with next: Draft?, cleared: PhoneBotNoteTarget?, current: Access) -> Bool {
        guard state(current, cleared: cleared) == .ready(previous), let scope = current.workspace?.notes.first else { return false }
        if let next, !canKeep(next, group: current.group, scope: scope) { return false }
        drafts[current.group] = next
        return true
    }

    @discardableResult
    public func settle(_ result: PhoneBotEditStatus.Result, replacing previous: Draft,
                       cleared: PhoneBotNoteTarget?, current: Access) -> Bool {
        if result.outcome == "saved" {
            return replace(previous, with: nil, cleared: cleared, current: current)
        }
        if result.outcome == "conflict", let revision = result.revision {
            var next = previous
            next.conflictRevision = revision
            next.note.commandId = nil
            return replace(previous, with: next, cleared: cleared, current: current)
        }
        return false
    }

    public func discardWithdrawn(_ current: Access) {
        guard state(current, cleared: nil) == .withdrawn else { return }
        drafts[current.group] = nil
    }

    /// The normal erasure sweep can remove a matching memory draft even while its view is gone.
    public func erase(_ targets: [PhoneBotNoteTarget]) {
        let selected = Set(targets)
        drafts = drafts.filter { group, draft in
            target(draft, in: group).map { !selected.contains($0) } ?? true
        }
    }
}
