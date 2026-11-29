import Foundation
import Testing
@testable import ThreadbearKit

@MainActor @Suite struct PhoneGroupNoteDraftsTests {
    private let pairing = Pairing(deploymentURL: URL(string: "https://fixture.example")!, token: "synthetic-pairing")
    private let group = PhoneGroupLocator(runnerId: "runner", workspaceId: "workspace", epoch: 3, groupId: "group")!

    private func memory(_ group: PhoneGroupLocator, revision: String = "old", present: Bool = true) -> PhoneBotWorkspace {
        PhoneBotWorkspace(ownerRunnerId: group.runnerId, workspaceId: group.workspaceId, epoch: group.epoch, profiles: [],
                          notes: [.init(scope: "group", scopeId: group.groupId, revision: revision,
                                        rows: present ? [.init(id: "entry", text: "saved", pinned: false)] : [])],
                          tasks: [], requests: [], groups: [])
    }

    private func reply(_ outcome: String) throws -> PhoneBotEditStatus.Result {
        try JSONDecoder().decode(PhoneBotEditStatus.Result.self, from: Data("""
            {"outcome":"\(outcome)","revision":"new","rows":[{"id":"never-inspected","text":"not the authorized view"}]}
            """.utf8))
    }

    private func freshStore() throws -> (PhoneGroupNoteDrafts, UserDefaults, String) {
        let suite = "r17-paired-note-test-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        let notes = PhoneGroupNoteDrafts(defaults: defaults)
        notes.use(pairing)
        return (notes, defaults, suite)
    }

    @Test(arguments: ["add", "edit", "remove"])
    func sameOperationSurvivesAnotherAuthorizedRead(_ kind: String) throws {
        let (notes, defaults, suite) = try freshStore()
        defer { defaults.removePersistentDomain(forName: suite) }
        var workspace: PhoneBotWorkspace? = memory(group)
        let before = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { workspace })
        let note = PhoneBotNoteDraft(text: kind == "remove" ? "" : "unsent change",
                                     entryId: kind == "edit" ? "entry" : nil,
                                     removingEntryId: kind == "remove" ? "entry" : nil, revision: "old")
        let unsent = PhoneGroupNoteDrafts.Draft(note)
        let target = note.target(workspaceId: group.workspaceId, kind: "group", scopeId: group.groupId)
        #expect(notes.replace(nil, with: unsent, cleared: nil, current: before))
        workspace = nil
        #expect(notes.state(before, cleared: target) == .unavailable)
        #expect(!notes.settle(try reply("saved"), replacing: unsent, cleared: target, current: before))

        let after = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(group, revision: "new") })
        if let target { #expect(notes.state(after, cleared: nil) == .checking(target)) }
        #expect(notes.state(after, cleared: target) == .ready(unsent))
        var submitted = unsent
        submitted.submitted = true
        #expect(notes.replace(unsent, with: submitted, cleared: target, current: after))
        // Interrupted before the command ID: an explicit retry gets the original payload and operation ID.
        #expect(notes.state(after, cleared: target) == .ready(submitted))
        #expect(submitted.action(for: group)?.arguments == unsent.action(for: group)?.arguments)
        #expect(submitted.action(for: group)?.arguments["kind"] == .string("note.\(kind)"))
        #expect(submitted.action(for: group)?.arguments["expectedRevision"] == .string("old"))
        #expect(submitted.note.operationId == note.operationId)

        var accepted = submitted
        accepted.note.commandId = "exact-command"
        #expect(!notes.replace(submitted, with: accepted, cleared: target, current: before))
        #expect(notes.replace(submitted, with: accepted, cleared: target, current: after))
        let returned = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(group) })
        if let target { #expect(notes.state(returned, cleared: nil) == .checking(target)) }
        #expect(notes.state(returned, cleared: target) == .ready(accepted))
        #expect(!notes.settle(try reply("saved"), replacing: submitted, cleared: target, current: returned))
        #expect(notes.settle(try reply("saved"), replacing: accepted, cleared: target, current: returned))
        #expect(notes.state(returned, cleared: target) == .ready(nil))
        #expect(PhoneBotNoteDraft.saved(in: defaults).isEmpty)
    }

    @Test func existingEntryIsHiddenUntilCheckedAndDestroyedWhenMissingOrErased() throws {
        let (notes, defaults, suite) = try freshStore()
        defer { defaults.removePersistentDomain(forName: suite) }
        let edit = PhoneGroupNoteDrafts.Draft(.init(text: "draft text", entryId: "entry", revision: "old"))
        let target = try #require(edit.note.target(workspaceId: group.workspaceId, kind: "group", scopeId: group.groupId))
        let access = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(group) })
        let missingEntry = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(group, present: false) })
        #expect(notes.replace(nil, with: edit, cleared: nil, current: access))
        #expect(notes.state(access, cleared: nil) == .checking(target))
        #expect(!notes.settle(try reply("saved"), replacing: edit, cleared: nil, current: access))
        #expect(notes.state(missingEntry, cleared: target) == .withdrawn)
        notes.discardWithdrawn(missingEntry)
        #expect(notes.state(access, cleared: target) == .ready(nil))
        #expect(notes.replace(nil, with: edit, cleared: nil, current: access))
        // The registered-copy lifecycle keeps making tombstones. They also fence this store.
        #expect(PhoneBotNoteDraft.confirmLocalRemoval([target], in: defaults) == [target])
        #expect(notes.state(access, cleared: target) == .withdrawn)
        #expect(!notes.settle(try reply("conflict"), replacing: edit, cleared: target, current: access))
        notes.erase([target])
        #expect(notes.state(access, cleared: target) == .ready(nil))
        #expect(!notes.replace(nil, with: edit, cleared: target, current: access))
    }

    @Test func exactLocatorPairingAndColdStartDoNotRestoreAnotherDraft() throws {
        let (notes, defaults, suite) = try freshStore()
        defer { defaults.removePersistentDomain(forName: suite) }
        let access = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(group) })
        let draft = PhoneGroupNoteDrafts.Draft(.init(text: "local only", revision: "old"))
        #expect(notes.replace(nil, with: draft, cleared: nil, current: access))
        let wrong = [
            PhoneGroupLocator(runnerId: "other", workspaceId: group.workspaceId, epoch: group.epoch, groupId: group.groupId),
            PhoneGroupLocator(runnerId: group.runnerId, workspaceId: "other", epoch: group.epoch, groupId: group.groupId),
            PhoneGroupLocator(runnerId: group.runnerId, workspaceId: group.workspaceId, epoch: 4, groupId: group.groupId),
            PhoneGroupLocator(runnerId: group.runnerId, workspaceId: group.workspaceId, epoch: group.epoch, groupId: "other"),
        ]
        for candidate in wrong {
            let candidate = try #require(candidate)
            let differing = PhoneGroupNoteDrafts.Access(group: candidate, pairing: pairing, currentMemory: { memory(candidate) })
            let mismatched = PhoneGroupNoteDrafts.Access(group: group, pairing: pairing, currentMemory: { memory(candidate) })
            #expect(notes.state(differing, cleared: nil) == .ready(nil))
            #expect(notes.state(mismatched, cleared: nil) == .unavailable)
            #expect(!notes.settle(try reply("saved"), replacing: draft, cleared: nil, current: differing))
        }
        let other = Pairing(deploymentURL: pairing.deploymentURL, token: "other-synthetic-pairing")
        let newAccess = PhoneGroupNoteDrafts.Access(group: group, pairing: other, currentMemory: { memory(group) })
        #expect(notes.state(newAccess, cleared: nil) == .unavailable)
        notes.use(other)
        #expect(notes.state(newAccess, cleared: nil) == .ready(nil))
        #expect(!notes.settle(try reply("saved"), replacing: draft, cleared: nil, current: access))
        notes.use(pairing)
        #expect(notes.state(access, cleared: nil) == .ready(nil))

        #expect(notes.replace(nil, with: draft, cleared: nil, current: access))
        let registeredKey = "bot-note-draft:runner:workspace:3:group:group"
        #expect(PhoneBotNoteDraft.persist(.init(text: "old registered entry", entryId: "entry", revision: "old"), key: registeredKey, in: defaults))
        let cold = PhoneGroupNoteDrafts(defaults: defaults)
        cold.use(pairing)
        #expect(cold.state(access, cleared: nil) == .ready(nil))
        #expect(defaults.data(forKey: registeredKey) != nil)
        #expect(PhoneBotNoteDraft.saved(in: defaults).count == 1)
    }
}
