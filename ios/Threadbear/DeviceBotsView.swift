import SwiftUI
import ThreadbearKit

struct DeviceBotsView: View {
    @Environment(AppModel.self) private var model
    @State private var workspaces: [PhoneBotWorkspace] = []
    @State private var loaded = false
    @State private var problem: String?
    @State private var inventoryConnection: DeviceBotsConnection?
    @State private var groupCapability: PhoneGroupCapability?
    @State private var groupCapabilityPending = true
    @State private var groupDrafts: [DeviceGroupTarget: PhoneGroupPostDraft] = [:]
    @State private var groupNoteDrafts = PhoneGroupNoteDrafts()
    @State private var selectedGroup: DeviceGroupTarget?
    @State private var groupVisit = UUID()

    private var connection: DeviceBotsConnection? {
        guard model.isPaired else { return nil }
        return DeviceBotsConnection(pairing: model.pairing, generation: model.connection)
    }

    private var inventory: some View {
        List {
            if let problem { Text(problem).foregroundStyle(.secondary) }
            if !loaded && problem == nil { ProgressView() }
            if loaded && workspaces.isEmpty { Text("No Bot workspace is available.") }
            ForEach(connection != nil && connection == inventoryConnection ? workspaces : []) { workspace in
                ForEach(workspace.profiles) { bot in
                    NavigationLink {
                        DeviceBotProfileView(workspace: workspace, profile: bot)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(bot.name)
                            if !bot.role.isEmpty { Text(bot.role).foregroundStyle(.secondary) }
                        }
                    }
                }
                ForEach(workspace.groups) { group in
                    Section(group.title) {
                        groupLink(workspace, group)
                        Text(group.status.capitalized).foregroundStyle(.secondary)
                    }
                }
                if !workspace.tasks.isEmpty || !workspace.requests.isEmpty {
                    Section("Work") {
                        ForEach(workspace.tasks + workspace.requests) { row in
                            VStack(alignment: .leading) {
                                Text(row.title ?? "Bot request")
                                Text(row.status).foregroundStyle(.secondary)
                                if let revision = row.revision, ["reserved", "queued", "running", "waiting_work"].contains(row.status) {
                                    DeviceBotStopTask(workspace: workspace, row: row, revision: revision)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    var body: some View {
        inventory
        .navigationTitle("Bots")
        .navigationDestination(item: $selectedGroup) { target in
            let locator = target.locator
            let pairing = target.pairing
            let visit = groupVisit
            let isSelected: @MainActor @Sendable () -> Bool = {
                groupVisit == visit && selectedGroup == target && model.isPaired && model.pairing == pairing
            }
            DevicePairedGroupView(locator: locator, pairing: pairing, draft: Binding(
                get: { isSelected() ? groupDrafts[target] ?? PhoneGroupPostDraft() : PhoneGroupPostDraft() },
                set: { draft in
                    guard isSelected() else { return }
                    groupDrafts[target] = draft == PhoneGroupPostDraft() ? nil : draft
                }
            ), notes: groupNoteDrafts, isSelected: isSelected)
            .id(visit)
        }
        .background {
            if let key = connection {
                if (model.apiVersion ?? 0) >= botNoteErasureAPIVersion {
                    StoredBotNoteSweep(isCurrent: { key == connection }, eraseInMemory: groupNoteDrafts.erase)
                        .id(key)
                }
                if (model.apiVersion ?? 0) >= botDraftErasureAPIVersion {
                    Color.clear.task(id: key) { await confirmManagedNoteDrafts(key) }
                }
            }
        }
        .onChange(of: connection?.pairing, initial: true) { previous, pairing in
            groupNoteDrafts.use(pairing)
            if previous != pairing {
                groupDrafts = [:]
                selectedGroup = nil
            }
        }
        .task(id: connection) { await followInventory(connection) }
    }

    private var canUseGroupInventory: Bool {
        model.connected && !groupCapabilityPending && inventoryConnection == connection
    }

    @ViewBuilder private func groupLink(_ workspace: PhoneBotWorkspace, _ group: PhoneBotWorkspace.Group) -> some View {
        switch groupCapability {
        case .paired:
            if let pairing = model.pairing,
               let locator = PhoneGroupLocator(runnerId: workspace.ownerRunnerId, workspaceId: workspace.workspaceId,
                                               epoch: workspace.epoch, groupId: group.id) {
                Button {
                    guard canUseGroupInventory, groupCapability == .paired, model.pairing == pairing else { return }
                    groupVisit = UUID()
                    selectedGroup = DeviceGroupTarget(locator: locator, pairing: pairing)
                } label: {
                    HStack {
                        Text(group.title)
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canUseGroupInventory)
                .accessibilityHint("Open the Group conversation")
            } else { Text("Group unavailable").foregroundStyle(.secondary) }
        case .legacy:
            // Keep the open legacy route mounted during a brief reconnect,
            // without displaying or enabling it before negotiation completes.
            NavigationLink(group.title) {
                let allowed = canUseGroupInventory && groupCapability == .legacy
                DeviceBotGroupView(workspace: workspace, group: group)
                    .opacity(allowed ? 1 : 0)
                    .disabled(!allowed)
                    .accessibilityHidden(!allowed)
                    .overlay {
                        if !allowed { ProgressView("Checking Group access…") }
                    }
            }
            .disabled(!canUseGroupInventory)
        case .unavailable:
            Text("Group unavailable").foregroundStyle(.secondary)
        case nil:
            ProgressView("Checking Group access…")
        }
    }

    private func followInventory(_ key: DeviceBotsConnection?) async {
        guard !Task.isCancelled, key == connection else { return }
        if inventoryConnection != key {
            inventoryConnection = key
            groupCapabilityPending = true
            groupCapability = nil
            workspaces = []
            loaded = false
            problem = nil
        }
        guard let key, let backend = model.backend else { return }
        async let capability: Void = readGroupCapability(key, backend: backend)
        do {
            for try await snapshot in backend.botWorkspaces() {
                guard !Task.isCancelled, key == connection else { return }
                workspaces = snapshot
                loaded = true
            }
        } catch {
            guard !Task.isCancelled, key == connection else { return }
            workspaces = []
            problem = error.localizedDescription
            if case TransportError.unauthorized = error { model.report(error) }
        }
        await capability
    }

    private func readGroupCapability(_ key: DeviceBotsConnection, backend: any Backend) async {
        await PhoneGroupCapability.follow(backend: backend, isCurrent: { key == connection }, update: { capability in
            groupCapabilityPending = capability == nil
            if let capability { groupCapability = capability }
        }, report: { error in
            if case TransportError.unauthorized = error { model.report(error) }
        })
    }

    private func confirmManagedNoteDrafts(_ key: DeviceBotsConnection?) async {
        guard let key, key == connection, let backend = model.backend else { return }
        let storeID = PhoneBotNoteDraft.storeID()
        while !Task.isCancelled {
            do {
                var visited = Set<String>()
                var cursor: String?
                repeat {
                    var received: PhoneBotDraftErasures?
                    for try await page in backend.botNoteDraftErasures(storeID: storeID, cursor: cursor) {
                        received = page
                        break
                    }
                    try Task.checkCancellation()
                    guard key == connection else { return }
                    guard let page = received else { break }
                    groupNoteDrafts.erase(page.targets)
                    let cleared = PhoneBotNoteDraft.confirmLocalRemoval(page.targets)
                    if !cleared.isEmpty { try await backend.confirmBotNoteDraftErasures(storeID: storeID, targets: cleared) }
                    cursor = page.cursor
                    if let cursor, !visited.insert(cursor).inserted { break }
                } while cursor != nil && !Task.isCancelled
            } catch is CancellationError {
                return
            } catch {
                // A failed reply leaves the managed copy unconfirmed.
            }
            do { try await Task.sleep(for: .seconds(10)) }
            catch { return }
        }
    }
}

private struct DeviceBotsConnection: Hashable {
    let pairing: Pairing?
    let generation: Int
}

private struct DeviceGroupTarget: Hashable {
    let locator: PhoneGroupLocator
    let pairing: Pairing

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.pairing == rhs.pairing && lhs.locator.epoch == rhs.locator.epoch &&
            lhs.locator.runnerId.utf8.elementsEqual(rhs.locator.runnerId.utf8) &&
            lhs.locator.workspaceId.utf8.elementsEqual(rhs.locator.workspaceId.utf8) &&
            lhs.locator.groupId.utf8.elementsEqual(rhs.locator.groupId.utf8)
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(pairing)
        hasher.combine(locator.epoch)
        hasher.combine(Data(locator.runnerId.utf8))
        hasher.combine(Data(locator.workspaceId.utf8))
        hasher.combine(Data(locator.groupId.utf8))
    }
}

private struct DeviceBotDraft: Codable, Equatable {
    var base: PhoneBotProfile
    var edits: [String: String] = [:]
    var operationId: String = UUID().uuidString
    var commandId: String?
}

private struct DeviceBotProfileView: View {
    @Environment(AppModel.self) private var model
    let workspace: PhoneBotWorkspace
    let profile: PhoneBotProfile
    @State private var draft: DeviceBotDraft
    @State private var waiting = false
    @State private var note: String?
    @State private var conflict: PhoneBotProfile?
    private let draftKey: String

    init(workspace: PhoneBotWorkspace, profile: PhoneBotProfile) {
        self.workspace = workspace
        self.profile = profile
        let key = "bot-draft:\(workspace.ownerRunnerId):\(workspace.id):\(workspace.epoch):\(profile.id)"
        draftKey = key
        let saved = UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(DeviceBotDraft.self, from: $0) }
        _draft = State(initialValue: saved ?? DeviceBotDraft(base: profile))
    }

    private func value(_ key: String, _ original: KeyPath<PhoneBotProfile, String>) -> Binding<String> {
        Binding {
            draft.edits[key] ?? draft.base[keyPath: original]
        } set: { newValue in
            draft.edits[key] = newValue == draft.base[keyPath: original] ? nil : newValue
            draft.operationId = UUID().uuidString
            draft.commandId = nil
        }
    }

    var body: some View {
        Form {
            Section("Settings") {
                TextField("Bot name", text: value("name", \.name))
                TextField("Role", text: value("role", \.role))
                TextField("Instructions", text: value("instructions", \.instructions), axis: .vertical)
                Button("Save settings") { Task { await save() } }
                    .disabled(waiting || draft.edits.isEmpty || conflict != nil)
            }
            .disabled(waiting)
            if waiting { ProgressView("Waiting for Runner") }
            if let note { Text(note).foregroundStyle(.secondary) }
            if let conflict {
                Section("Settings changed on the Runner") {
                    if let edited = draft.edits["name"] { Text("Saved: \(conflict.name)"); Text("Draft: \(edited)") }
                    if let edited = draft.edits["role"] { Text("Saved: \(conflict.role)"); Text("Draft: \(edited)") }
                    if let edited = draft.edits["instructions"] { Text("Saved: \(conflict.instructions)"); Text("Draft: \(edited)") }
                    Button("Use saved settings") { draft = DeviceBotDraft(base: conflict); self.conflict = nil }
                    Button("Continue editing my draft") {
                        draft = DeviceBotDraft(base: conflict, edits: draft.edits)
                        self.conflict = nil
                    }
                }
            }
            if let scope = workspace.notes.first(where: { $0.scope == "bot" && $0.scopeId == profile.id }) {
                DeviceBotNotes(workspace: workspace, scope: scope)
            }
        }
        .navigationTitle(draft.base.name)
        .onChange(of: draft) { _, next in
            if next.edits.isEmpty && next.commandId == nil { UserDefaults.standard.removeObject(forKey: draftKey) }
            else { UserDefaults.standard.set(try? JSONEncoder().encode(next), forKey: draftKey) }
        }
        .task(id: draft.commandId) {
            guard let id = draft.commandId, let backend = model.backend else { return }
            waiting = true
            defer { waiting = false }
            do {
                for try await status in backend.botEditStatus(id) {
                    guard let status else { note = "The Runner could not confirm this edit."; break }
                    if status.state == .failed { note = status.note ?? "The Runner could not confirm this edit."; break }
                    guard status.state == .done else { continue }
                    if let current = status.result?.current {
                        conflict = current
                    } else if let saved = status.result?.bot {
                        draft = DeviceBotDraft(base: saved)
                        note = "Settings saved."
                    } else {
                        note = "The Runner did not return the saved Bot."
                    }
                    break
                }
            } catch {
                note = error.localizedDescription
            }
        }
    }

    private func save() async {
        guard let backend = model.backend, !waiting else { return }
        waiting = true
        note = nil
        defer { waiting = false }
        do {
            draft.commandId = try await backend.editBotProfile(workspace: workspace, profile: draft.base, settings: draft.edits, operationId: draft.operationId)
        } catch {
            note = error.localizedDescription
        }
    }
}

private struct DeviceBotCommand {
    let operationId: String
    let action: PhoneBotAction

    func submit(workspace: PhoneBotWorkspace, backend: any Backend, accepted: (String) -> Void) async throws -> PhoneBotEditStatus.Result {
        let id = try await backend.actOnBotWorkspace(workspace: workspace, action: action, operationId: operationId)
        accepted(id)
        return try await Self.result(id, backend: backend)
    }

    static func result(_ id: String, backend: any Backend) async throws -> PhoneBotEditStatus.Result {
        for try await status in backend.botEditStatus(id) {
            guard let status else { break }
            if status.state == .failed { throw TransportError.server(status.note ?? "The Runner refused the action.") }
            if status.state == .done, let result = status.result { return result }
        }
        try Task.checkCancellation()
        throw TransportError.server("The Runner could not confirm this action.")
    }
}

private struct StoredBotNoteSweep: View {
    @Environment(AppModel.self) private var model
    @State private var drafts = PhoneBotNoteDraft.saved()
    let isCurrent: () -> Bool
    let eraseInMemory: ([PhoneBotNoteTarget]) -> Void

    var body: some View {
        ForEach(Array(stride(from: 0, to: drafts.count, by: 32)), id: \.self) { start in
            let batch = Array(drafts[start..<min(start + 32, drafts.count)])
            Color.clear.task(id: batch) {
                guard !Task.isCancelled, isCurrent(), let backend = model.backend else { return }
                if (model.apiVersion ?? 0) >= botDraftErasureAPIVersion {
                    let storeID = PhoneBotNoteDraft.storeID()
                    for target in Set(batch.map(\.target)) {
                        let registered = try? await backend.registerBotNoteDraft(storeID: storeID, target: target)
                        guard !Task.isCancelled, isCurrent() else { return }
                        if registered == false {
                            eraseInMemory([target])
                            _ = PhoneBotNoteDraft.confirmLocalRemoval([target])
                        }
                    }
                }
                do {
                    for try await erased in backend.botNoteErasures(batch.map(\.target)) {
                        guard !Task.isCancelled, isCurrent() else { return }
                        if erased.count == batch.count {
                            eraseInMemory(zip(batch, erased).compactMap { $0.1 ? $0.0.target : nil })
                        }
                        PhoneBotNoteDraft.clearErased(batch, confirmed: erased)
                    }
                } catch {
                    // An unavailable backend does not confirm an erasure.
                }
            }
        }
    }
}

private struct DeviceBotNotes: View {
    @Environment(AppModel.self) private var model
    let workspace: PhoneBotWorkspace
    let scope: PhoneBotWorkspace.NoteScope
    @State private var conflictRows: [PhoneBotWorkspace.Note]?
    @State private var draft: PhoneBotNoteDraft
    @State private var conflictRevision: String?
    @State private var waiting = false
    @State private var problem: String?
    let draftKey: String
    private let fromPairedGroup: Bool
    private let paired: DevicePairedGroupNotes?

    init(workspace: PhoneBotWorkspace, scope: PhoneBotWorkspace.NoteScope, fromPairedGroup: Bool = false, paired: DevicePairedGroupNotes? = nil) {
        self.workspace = workspace
        self.scope = scope
        self.fromPairedGroup = fromPairedGroup
        self.paired = paired
        let key = "bot-note-draft:\(workspace.ownerRunnerId):\(workspace.id):\(workspace.epoch):\(scope.scope):\(scope.scopeId)"
        draftKey = key
        let saved = fromPairedGroup ? nil : UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(PhoneBotNoteDraft.self, from: $0) }
        _draft = State(initialValue: saved ?? PhoneBotNoteDraft(revision: scope.revision))
    }

    private var erasureTarget: PhoneBotNoteTarget? {
        guard (model.apiVersion ?? 0) >= botNoteErasureAPIVersion else { return nil }
        return draft.target(workspaceId: workspace.id, kind: scope.scope, scopeId: scope.scopeId)
    }

    private var conflictTargets: [PhoneBotNoteTarget] {
        guard (model.apiVersion ?? 0) >= botNoteErasureAPIVersion else { return [] }
        return (conflictRows ?? []).compactMap {
            PhoneBotNoteTarget(workspaceId: workspace.id, kind: scope.scope, scopeId: scope.scopeId, entryId: $0.id)
        }
    }

    var body: some View {
        if fromPairedGroup {
            if let paired { paired }
        } else { legacyNotes }
    }

    @ViewBuilder private var legacyNotes: some View {
        Section("Notes") {
            ForEach(conflictRows ?? scope.rows) { row in
                VStack(alignment: .leading) {
                    Text(row.text)
                    if row.pinned != true {
                        HStack {
                            Button("Edit") { draft = PhoneBotNoteDraft(text: row.text, entryId: row.id, revision: draft.revision) }
                            Button("Remove", role: .destructive) {
                                if draft.removingEntryId != row.id {
                                    draft = PhoneBotNoteDraft(removingEntryId: row.id, revision: scope.revision)
                                }
                                Task { await submit(.removeNote(scope: scope.scope, scopeId: scope.scopeId, revision: draft.revision, entryId: row.id)) }
                            }
                            .disabled(!draft.text.isEmpty)
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
            if let id = draft.removingEntryId, !scope.rows.contains(where: { $0.id == id }) {
                Button("Retry removal") {
                    Task { await submit(.removeNote(scope: scope.scope, scopeId: scope.scopeId, revision: draft.revision, entryId: id)) }
                }
            }
            TextField(draft.entryId == nil ? "Add note" : "Edit note", text: Binding(
                get: { draft.text },
                set: { value in
                    if draft.removingEntryId != nil { discardDraft() }
                    draft.text = String(value.prefix(300))
                    draft.operationId = UUID().uuidString
                    draft.commandId = nil
                }
            ), axis: .vertical)
            Button("Save note") {
                let action: PhoneBotAction
                if let id = draft.entryId {
                    action = .editNote(scope: scope.scope, scopeId: scope.scopeId, revision: draft.revision, entryId: id, text: draft.text)
                } else {
                    action = .addNote(scope: scope.scope, scopeId: scope.scopeId, revision: draft.revision, text: draft.text)
                }
                Task { await submit(action) }
            }
            .disabled(draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            if !draft.text.isEmpty || draft.entryId != nil || draft.removingEntryId != nil {
                Button("Discard draft") { discardDraft() }
            }
        }
        .disabled(waiting || conflictRevision != nil)
        if waiting { ProgressView("Waiting for Runner") }
        if let problem { Text(problem).foregroundStyle(.secondary) }
        if let revision = conflictRevision {
            Section("Notes changed on the Runner") {
                Button("Use saved notes") {
                    draft = PhoneBotNoteDraft(revision: revision)
                    conflictRevision = nil
                    conflictRows = nil
                }
                if !draft.text.isEmpty {
                    Button("Continue editing my draft") {
                        draft.revision = revision
                        draft.operationId = UUID().uuidString
                        conflictRevision = nil
                    conflictRows = nil
                    }
                }
            }
        }
        Color.clear.frame(height: 0)
            .background {
                let targets = conflictTargets
                ForEach(Array(stride(from: 0, to: targets.count, by: 32)), id: \.self) { start in
                    let batch = Array(targets[start..<min(start + 32, targets.count)])
                    Color.clear.task(id: batch) {
                        guard let backend = model.backend else { return }
                        do {
                            for try await erased in backend.botNoteErasures(batch) {
                                guard erased.count == batch.count, !Task.isCancelled else { continue }
                                let ids = Set(zip(batch, erased).compactMap { $0.1 ? $0.0.entryId : nil })
                                if !ids.isEmpty { conflictRows?.removeAll { ids.contains($0.id) } }
                            }
                        } catch {
                            // Unconfirmed rows stay until the next authoritative result.
                        }
                    }
                }
            }
            .onChange(of: draft) { _, next in
                if next.text.isEmpty && next.commandId == nil && next.removingEntryId == nil { UserDefaults.standard.removeObject(forKey: draftKey) }
                else if let target = next.target(workspaceId: workspace.id, kind: scope.scope, scopeId: scope.scopeId) {
                    Task { await storeDraft(next, target: target) }
                } else { _ = PhoneBotNoteDraft.persist(next, key: draftKey) }
            }
            .onChange(of: scope.revision) { _, revision in
                guard !waiting && conflictRevision == nil else { return }
                if draft.text.isEmpty && draft.removingEntryId == nil { draft.revision = revision }
            }
            .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
                if let target = erasureTarget, PhoneBotNoteDraft.wasErased(target) { dismissErasedDraft(target) }
            }
            .task(id: erasureTarget) {
                guard let target = erasureTarget, let backend = model.backend else { return }
                do {
                    for try await erased in backend.botNoteErasures([target]) {
                        guard erased == [true], erasureTarget == target else { continue }
                        clearLocalDraft(target)
                        return
                    }
                } catch {
                    // Keep drafts if the backend cannot check them.
                }
            }
            .task {
                guard let id = draft.commandId, let backend = model.backend else { return }
                let operationId = draft.operationId
                waiting = true
                defer { waiting = false }
                do {
                    let result = try await DeviceBotCommand.result(id, backend: backend)
                    if operationId == draft.operationId { show(result) }
                } catch is CancellationError {
                } catch {
                    if operationId == draft.operationId { problem = error.localizedDescription }
                }
            }
    }

    private func storeDraft(_ next: PhoneBotNoteDraft, target: PhoneBotNoteTarget) async {
        guard let version = model.apiVersion else { return }
        if version >= botDraftErasureAPIVersion {
            guard let backend = model.backend,
                  let registered = try? await backend.registerBotNoteDraft(storeID: PhoneBotNoteDraft.storeID(), target: target),
                  !Task.isCancelled, draft == next else { return }
            if !registered { clearLocalDraft(target); return }
        }
        if draft == next { _ = PhoneBotNoteDraft.persist(next, key: draftKey) }
    }

    private func clearLocalDraft(_ target: PhoneBotNoteTarget) {
        _ = PhoneBotNoteDraft.confirmLocalRemoval([target])
        dismissErasedDraft(target)
    }

    private func dismissErasedDraft(_ target: PhoneBotNoteTarget) {
        if erasureTarget == target {
            discardDraft()
            conflictRows = nil
            conflictRevision = nil
        }
    }

    private func discardDraft() {
        draft = PhoneBotNoteDraft(revision: scope.revision)
        problem = nil
    }

    private func submit(_ action: PhoneBotAction) async {
        guard let backend = model.backend, !waiting else { return }
        waiting = true
        problem = nil
        defer { waiting = false }
        let operationId = draft.operationId
        let command = DeviceBotCommand(operationId: operationId, action: action)
        do {
            let result = try await command.submit(workspace: workspace, backend: backend) { id in
                if operationId == draft.operationId { draft.commandId = id }
            }
            if operationId == draft.operationId { show(result) }
        } catch is CancellationError {
        } catch {
            if operationId == draft.operationId { problem = error.localizedDescription }
        }
    }

    private func show(_ result: PhoneBotEditStatus.Result) {
        if result.outcome == "conflict", let revision = result.revision {
            conflictRows = result.rows
            conflictRevision = revision
            draft.commandId = nil
        } else if result.outcome == "saved" {
            draft = PhoneBotNoteDraft(revision: result.revision ?? scope.revision)
            problem = "Note saved."
        }
    }
}

private struct DeviceBotGroupView: View {
    @Environment(AppModel.self) private var model
    let workspace: PhoneBotWorkspace
    let group: PhoneBotWorkspace.Group
    @State private var draft: PhoneBotNoteDraft
    @State private var waiting = false
    @State private var message: String?
    let draftKey: String

    init(workspace: PhoneBotWorkspace, group: PhoneBotWorkspace.Group) {
        self.workspace = workspace
        self.group = group
        let key = "bot-group-draft:\(workspace.ownerRunnerId):\(workspace.id):\(workspace.epoch):\(group.id)"
        draftKey = key
        let saved = UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(PhoneBotNoteDraft.self, from: $0) }
        _draft = State(initialValue: saved ?? PhoneBotNoteDraft(revision: ""))
    }

    var body: some View {
        Form {
            Section("Conversation") {
                ForEach(group.events) { row in Text(row.text) }
                TextField("Message the Group", text: Binding(
                    get: { draft.text },
                    set: { value in
                        draft.text = String(value.prefix(30_000))
                        draft.operationId = UUID().uuidString
                        draft.commandId = nil
                    }
                ), axis: .vertical)
                Button("Post to Group") { Task { await post() } }
                    .disabled(draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .disabled(waiting)
            if waiting { ProgressView("Waiting for Runner") }
            if let message { Text(message).foregroundStyle(.secondary) }
            if let scope = workspace.notes.first(where: { $0.scope == "group" && $0.scopeId == group.id }) {
                DeviceBotNotes(workspace: workspace, scope: scope)
            }
        }
        .navigationTitle(group.title)
        .onChange(of: draft) { _, next in
            if next.text.isEmpty && next.commandId == nil { UserDefaults.standard.removeObject(forKey: draftKey) }
            else { UserDefaults.standard.set(try? JSONEncoder().encode(next), forKey: draftKey) }
        }
        .task {
            guard let id = draft.commandId, let backend = model.backend else { return }
            waiting = true
            defer { waiting = false }
            do { show(try await DeviceBotCommand.result(id, backend: backend)) }
            catch is CancellationError {}
            catch { message = error.localizedDescription }
        }
    }

    private func post() async {
        guard let backend = model.backend, !waiting else { return }
        waiting = true
        message = nil
        defer { waiting = false }
        let command = DeviceBotCommand(operationId: draft.operationId, action: .postToGroup(groupId: group.id, text: draft.text))
        do {
            let result = try await command.submit(workspace: workspace, backend: backend) { draft.commandId = $0 }
            show(result)
        } catch is CancellationError {
        } catch {
            message = error.localizedDescription
        }
    }

    private func show(_ result: PhoneBotEditStatus.Result) {
        if result.outcome == "saved" {
            draft = PhoneBotNoteDraft(revision: "")
            message = "Message posted."
        }
    }
}

private struct DevicePairedGroupView: View {
    @Environment(AppModel.self) private var model
    let locator: PhoneGroupLocator
    let pairing: Pairing
    @Binding var draft: PhoneGroupPostDraft
    let notes: PhoneGroupNoteDrafts
    let isSelected: @MainActor () -> Bool
    @State private var history = PhoneGroupHistoryVisit()
    @State private var conversationVisible = false
    @State private var showDetails = false
    @State private var scrollID: String?
    @State private var lastScrollID: String?
    @State private var attempt: Attempt?
    @State private var problem: String?

    private struct Attempt: Equatable {
        let accessId: UUID
        let id = UUID()
    }

    var body: some View {
        DeviceGroupGate(locator: locator, pairing: pairing, isSelected: isSelected, history: history) { access in
            let preview = access?.preview
            VStack(spacing: 0) {
                switch history.presentation(scope: access?.id, now: .now) {
                case .checking:
                    ProgressView("Checking history…").frame(maxWidth: .infinity, maxHeight: .infinity)
                case .closed:
                    if access != nil, !showDetails {
                        Text("History unavailable").foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                case .compact:
                    if !showDetails {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 12) {
                                ForEach(preview?.events ?? []) { event in
                                    Text(event.text)
                                        .textSelection(.enabled)
                                        .padding(12)
                                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                                        .id(event.id)
                                }
                                if preview?.events.isEmpty == true {
                                    Text("No messages yet").foregroundStyle(.secondary)
                                        .frame(maxWidth: .infinity)
                                }
                            }
                            .scrollTargetLayout()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding()
                        }
                        .scrollPosition(id: $scrollID, anchor: .bottom)
                        .defaultScrollAnchor(.bottom, for: .initialOffset)
                        .scrollDismissesKeyboard(.interactively)
                    }
                case let .rich(snapshot):
                    if let access, !showDetails {
                        DeviceRichGroupTimeline(snapshot: snapshot, action: history.action(scope: access.id),
                                                latestAction: history.latestAction(scope: access.id), earlier: {
                            guard access.current() != nil else { return }
                            history.earlier(scope: access.id)
                        }, latest: {
                            guard access.current() != nil else { return }
                            history.latest(scope: access.id)
                        })
                        .id(history.timelineId(scope: access.id))
                    }
                }
                if let access { composer(access) }
            }
            .toolbar {
                if let access {
                    ToolbarItem(placement: .principal) {
                        Button {
                            if access.current() != nil {
                                history.suspend()
                                showDetails = true
                            }
                        } label: {
                            Label(access.preview.title, systemImage: "person.2")
                                .font(.headline)
                                .lineLimit(1)
                        }
                        .buttonStyle(.bordered)
                        .clipShape(Capsule())
                        .accessibilityHint("Open Group details")
                    }
                }
            }
            .navigationTitle(preview == nil ? "Group" : "")
            .navigationBarTitleDisplayMode(.inline)
            .onChange(of: scrollID) { _, id in
                if let id, access?.current() != nil { lastScrollID = id }
            }
            .onChange(of: access?.id) { _, id in
                guard id != nil, let lastScrollID, preview?.events.contains(where: { $0.id == lastScrollID }) == true else { return }
                scrollID = lastScrollID
            }
            .onChange(of: preview?.events.map(\.id), initial: true) { _, _ in
                if let access, let current = access.current() {
                    draft.observe(current)
                    history.refresh(scope: access.id, eventIds: current.events.map(\.id))
                }
            }
            .task(id: conversationVisible && !showDetails ? access?.id : nil) {
                guard let access, conversationVisible, !showDetails, let backend = model.backend else { return }
                await history.follow(scope: access.id, supportsHistory: access.supportsGroupHistory, locator: locator, backend: backend,
                                     eventIds: access.preview.events.map(\.id),
                                     isCurrent: { conversationVisible && !showDetails && access.current() != nil },
                                     unauthorized: { model.report($0) })
            }
            .task(id: access?.id) {
                guard let access, let submission = draft.submission, draft.commandId != nil else { return }
                await post(access, submission: submission)
            }
        }
        .onAppear { conversationVisible = true }
        .onDisappear {
            conversationVisible = false
            history.suspend()
        }
        // A native push, not another selection or a replacement of the chat.
        .navigationDestination(isPresented: $showDetails) {
            DevicePairedGroupDetails(locator: locator, pairing: pairing, notes: notes, isSelected: isSelected)
        }
    }

    private func composer(_ access: DeviceGroupAccess) -> some View {
        let busy = attempt?.accessId == access.id
        let awaitingPreview = !draft.awaitingEventIds.isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            if busy { ProgressView("Waiting for Runner") }
            else if let problem { Text(problem).font(.footnote).foregroundStyle(.secondary) }
            else if draft.wasRefused { Text("The Runner did not receive this message.").font(.footnote).foregroundStyle(.secondary) }
            if awaitingPreview { Text("Message saved. Waiting for the preview to update.").font(.footnote).foregroundStyle(.secondary) }
            HStack(alignment: .bottom) {
                TextField("Message the Group", text: Binding(get: { draft.text }, set: { value in
                    guard access.current() != nil else { return }
                    draft.edit(value)
                    problem = nil
                }), axis: .vertical)
                .lineLimit(1...5)
                .disabled(busy || !draft.canEdit)
                Button(draft.submission == nil ? "Post" : "Retry") { Task { await post(access) } }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy || draft.text.utf16.count > 30_000 || draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityHint("Send this message to the Group")
            }
            if draft.text.utf16.count > 30_000 { Text("This message is too long.").font(.footnote) }
        }
        .padding()
        .background(.bar)
    }

    private func post(_ access: DeviceGroupAccess, submission resume: PhoneGroupPostDraft.Submission? = nil) async {
        guard !Task.isCancelled, access.current() != nil, let backend = model.backend,
              attempt?.accessId != access.id else { return }
        if let resume, draft.submission != resume || draft.commandId == nil { return }
        guard let submission = draft.begin(for: locator) else { return }
        let running = Attempt(accessId: access.id)
        attempt = running
        problem = nil
        defer { if attempt == running { attempt = nil } }

        func isCurrent() -> Bool {
            !Task.isCancelled && attempt == running && access.current() != nil
        }

        do {
            let report = try await PhoneGroupPostDraft.follow(submission, backend: backend, current: {
                isCurrent() ? draft : nil
            }, update: { draft = $0 })
            guard isCurrent() else { return }
            switch report {
            case .saved:
                if let current = access.current() { draft.observe(current) }
            case .unconfirmed:
                problem = "Could not confirm this message. Retry to check again."
            case .notDelivered, nil:
                break
            }
        } catch {
            guard isCurrent() else { return }
            if case TransportError.unauthorized = error { model.report(error) }
            else if case TransportError.notFound = error { access.invalidate() }
            else { problem = "Could not confirm this message. Retry to check again." }
        }
    }
}

/// Rich rows only. The regular composer is a sibling and never takes paging focus.
private struct DeviceRichGroupTimeline: View {
    let snapshot: PhoneGroupHistoryVisit.Pager.Snapshot?
    let action: PhoneGroupHistoryVisit.Action?
    let latestAction: PhoneGroupHistoryVisit.LatestAction?
    let earlier: () -> Void
    let latest: () -> Void

    private enum Focus: Hashable { case earlier, event(String) }
    private struct Metrics: Equatable {
        let offset: CGFloat
        let nearLatest: Bool
    }
    private struct Boundary: Equatable {
        let id: String
        let request: UUID?
        let y: CGFloat
    }

    @State private var contentSpace = UUID()
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var metrics = Metrics(offset: 0, nearLatest: true)
    @State private var oldest: Boundary?
    @State private var prependedOldest: Boundary?
    @State private var restored: UUID?
    @State private var earlierHadFocus = false
    @State private var earlierHadAccessibilityFocus = false
    @FocusState private var focus: Focus?
    @AccessibilityFocusState private var accessibilityFocus: Focus?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let action {
                    Button {
                        if action != .loading { earlier() }
                    } label: {
                        switch action {
                        case .earlier: Text("Load earlier")
                        case .loading: ProgressView(snapshot == nil ? "Loading history…" : "Loading messages…")
                        case .retry: Text("Couldn’t load history. Retry")
                        case .reload: Text("Reload history")
                        }
                    }
                    .buttonStyle(.bordered)
                    .focused($focus, equals: .earlier)
                    .accessibilityFocused($accessibilityFocus, equals: .earlier)
                    .accessibilityHint("Load messages from this Group")
                }
                ForEach(snapshot?.events ?? []) { event in row(event) }
                if snapshot?.events.isEmpty == true {
                    Text("No messages yet").foregroundStyle(.secondary).frame(maxWidth: .infinity)
                }
            }
            .coordinateSpace(name: contentSpace)
            .scrollTargetLayout()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: Metrics.self) { geometry in
            Metrics(offset: max(0, geometry.contentOffset.y + geometry.contentInsets.top),
                    nearLatest: geometry.contentSize.height - geometry.visibleRect.maxY <= 60)
        } action: { _, new in
            // A simultaneous layout update can clamp the native offset. Use the
            // last pre-prepend metrics until the exact boundary is measured.
            if snapshot?.olderAnchor?.requestId == nil || snapshot?.olderAnchor?.requestId == restored { metrics = new }
        }
        .onChange(of: snapshot?.latestThrough) { before, after in
            guard let after, before == nil || (after > (before ?? after) && metrics.nearLatest) else { return }
            position.scrollTo(edge: .bottom)
        }
        .onChange(of: focus) { _, next in
            if action != nil { earlierHadFocus = next == .earlier }
        }
        .onChange(of: accessibilityFocus) { _, next in
            if action != nil { earlierHadAccessibilityFocus = next == .earlier }
        }
        .onChange(of: action) { oldAction, newAction in
            // Older results hand focus off at the exact anchor, after layout.
            guard oldAction != nil, newAction == nil, snapshot?.olderAnchor == nil,
                  let id = snapshot?.events.first?.id else { return }
            returnPagingFocus(to: id)
        }
        .overlay(alignment: .bottomTrailing) {
            if latestAction != nil || !metrics.nearLatest {
                Button {
                    if latestAction != nil { latest() }
                    else { position.scrollTo(edge: .bottom) }
                } label: {
                    if latestAction == .loading {
                        ProgressView().accessibilityLabel("Loading messages")
                    } else if latestAction == .retry {
                        Label("Couldn’t load the latest messages. Retry", systemImage: "arrow.down")
                    } else {
                        Label("Latest", systemImage: "arrow.down")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(latestAction == .busy || latestAction == .loading)
                .accessibilityHint(latestAction != nil ? "Load the newest Group messages" : "Scroll to the newest Group message")
                .padding()
            }
        }
    }

    private func row(_ event: PhoneGroupHistoryEvent) -> some View {
        let space = contentSpace
        let anchor = snapshot?.olderAnchor
        let first = snapshot?.events.first?.id == event.id
        return VStack(alignment: .leading, spacing: 4) {
            if !event.author.isEmpty { Text(event.author).font(.caption).foregroundStyle(.secondary) }
            Text(event.text).textSelection(.enabled)
        }
        .padding(12)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
        .id(event.id)
        .accessibilityElement(children: .combine)
        .accessibilityFocused($accessibilityFocus, equals: .event(event.id))
        .focusable()
        .focused($focus, equals: .event(event.id))
        .onGeometryChange(for: Boundary?.self) { geometry in
            first || anchor?.eventId == event.id
                ? Boundary(id: event.id, request: anchor?.requestId, y: geometry.frame(in: .named(space)).minY) : nil
        } action: { sample in
            guard let sample else { return }
            if let anchor, restored != anchor.requestId {
                if first { prependedOldest = sample }
                guard sample.id == anchor.eventId, sample.request == anchor.requestId else { return }
                restored = anchor.requestId
                withTransaction(Transaction(animation: nil)) {
                    // Shift by the exact row's displacement, preserving the viewport
                    // even if the reader scrolled elsewhere with a request pending.
                    if let oldest, oldest.id == sample.id { position.scrollTo(y: max(0, metrics.offset + sample.y - oldest.y)) }
                    else { position.scrollTo(id: sample.id, anchor: .top) }
                }
                oldest = prependedOldest
                prependedOldest = nil
                if action == nil { returnPagingFocus(to: sample.id) }
            } else if first {
                oldest = sample
            }
        }
    }

    private func returnPagingFocus(to id: String) {
        if earlierHadFocus { focus = .event(id) }
        if earlierHadAccessibilityFocus { accessibilityFocus = .event(id) }
        earlierHadFocus = false
        earlierHadAccessibilityFocus = false
    }
}

private struct DeviceGroupAccess {
    let id: UUID
    let requestId: UUID
    let supportsGroupHistory: Bool
    let preview: PhoneGroupDetail.Preview
    let memory: () -> PhoneBotWorkspace?
    let current: () -> PhoneGroupDetail.Preview?
    let invalidate: () -> Void
}

/// One independent authenticated read per visible surface. Pushing details
/// does not give them a copy of the conversation's authorization.
private struct DeviceGroupGate<Content: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let locator: PhoneGroupLocator
    let pairing: Pairing
    let isSelected: @MainActor () -> Bool
    var history: PhoneGroupHistoryVisit? = nil
    @ViewBuilder let content: (DeviceGroupAccess?) -> Content
    @State private var refresh = UUID()
    @State private var read: Read?
    @State private var watching: UUID?

    private struct Key: Equatable {
        let connection: Int
        let refresh: UUID
    }

    private struct Read {
        let key: Key
        var state: PhoneGroupRead
        var socket: PhoneGroupHistorySocket = .untracked
        var supportsGroupHistory = false
        var blocked = false
    }

    private struct Expiry: Equatable {
        let requestId: UUID
        let date: Date
    }

    private var key: Key? {
        guard isSelected(), scenePhase == .active, model.isPaired, model.pairing == pairing else { return nil }
        return Key(connection: model.connection, refresh: refresh)
    }

    private func current(_ accessId: UUID) -> PhoneGroupDetail.Preview? {
        guard let key, model.connected, let read, read.key == key, read.state.accessId == accessId else { return nil }
        if history != nil, read.socket != model.backend?.groupHistorySocket { return nil }
        return read.state.preview(now: .now)
    }

    private var access: DeviceGroupAccess? {
        guard let read, let accessId = read.state.accessId, let preview = current(accessId) else { return nil }
        let requestId = read.state.requestId
        return DeviceGroupAccess(id: accessId, requestId: requestId, supportsGroupHistory: read.supportsGroupHistory,
                                 preview: preview, memory: {
            guard current(accessId) != nil else { return nil }
            return self.read?.state.reply?.notesWorkspace(for: locator, requestId: requestId, now: .now)
        }, current: { current(accessId) }, invalidate: {
            guard current(accessId) != nil else { return }
            self.read?.blocked = true
            self.read?.state.hide()
            history?.suspend()
        })
    }

    var body: some View {
        let key = key
        let access = access
        let expiry: Expiry? = if let access, let date = read?.state.reply?.expiry { Expiry(requestId: access.requestId, date: date) } else { nil }
        content(access)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay {
                if access == nil {
                    if !isSelected() || !model.isPaired || model.pairing != pairing || (read?.key == key && read?.state.unavailable == true) {
                        VStack(spacing: 12) {
                            ContentUnavailableView("Group unavailable", systemImage: "person.2",
                                                   description: Text("Go back to Bots and select the Group again if it moved."))
                            if key != nil { Button("Retry") { refresh = UUID() }.accessibilityHint("Check Group access again") }
                        }
                        .background(.background)
                    } else {
                        ProgressView(model.connected ? "Checking Group access…" : "Reconnecting…")
                    }
                }
            }
            .onChange(of: scenePhase) { _, _ in
                history?.suspend()
                refresh = UUID()
            }
            .task(id: key) { await watchSocket(key) }
            .task(id: expiry) { await hideAtExpiry(expiry) }
    }

    private func watchSocket(_ key: Key?) async {
        guard !Task.isCancelled, key == self.key else { return }
        history?.suspend()
        read = nil
        guard let key, let backend = model.backend else { return }
        let watchId = UUID()
        watching = watchId
        var readTask: Task<Void, Never>?
        defer {
            readTask?.cancel()
            if watching == watchId, Task.isCancelled { read = nil }
        }
        for await up in backend.connectionStates() {
            guard !Task.isCancelled, key == self.key else { return }
            // The stream can coalesce a short down/up into a second up.
            readTask?.cancel()
            history?.suspend()
            read = nil
            guard up else { continue }
            let socket = backend.groupHistorySocket
            guard history == nil || socket != .disconnected else { continue }
            let requestId = UUID()
            read = Read(key: key, state: PhoneGroupRead(locator: locator, requestId: requestId), socket: socket)
            readTask = Task { await follow(key, requestId: requestId, backend: backend) }
        }
        if !Task.isCancelled, key == self.key {
            history?.suspend()
            read = Read(key: key, state: PhoneGroupRead(locator: locator, requestId: UUID()))
            read?.state.hide()
        }
    }

    private func follow(_ key: Key, requestId: UUID, backend: any Backend) async {
        func matches() -> Bool {
            !Task.isCancelled && key == self.key && read?.state.requestId == requestId && read?.blocked == false &&
                (history == nil || read?.socket == backend.groupHistorySocket)
        }
        do {
            // History opt-in belongs to this read/socket, not AppModel's identity/version cache.
            let identity = try await backend.me()
            guard matches() else { return }
            if identity.groupDetail == .paired {
                read?.supportsGroupHistory = identity.supportsGroupHistory
                for try await reply in backend.groupDetail(locator: locator, requestId: requestId) {
                    guard matches() else { return }
                    read?.state.receive(reply, now: .now)
                    if read?.state.accessId == nil { history?.suspend() }
                }
            }
        } catch {
            guard matches() else { return }
            if case TransportError.unauthorized = error { model.report(error) }
        }
        if matches() {
            read?.state.hide()
            history?.suspend()
        }
    }

    private func hideAtExpiry(_ expiry: Expiry?) async {
        guard let expiry else { return }
        while !Task.isCancelled, read?.state.requestId == expiry.requestId, read?.state.reply?.expiry == expiry.date {
            let remaining = expiry.date.timeIntervalSinceNow
            if remaining <= 0 {
                read?.state.hide()
                history?.suspend()
                return
            }
            do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
        }
    }
}

private struct DevicePairedGroupDetails: View {
    let locator: PhoneGroupLocator
    let pairing: Pairing
    let notes: PhoneGroupNoteDrafts
    let isSelected: @MainActor () -> Bool

    var body: some View {
        DeviceGroupGate(locator: locator, pairing: pairing, isSelected: isSelected) { access in
            if let access {
                Form {
                    Section {
                        Label(access.preview.title, systemImage: "person.2").font(.headline)
                        LabeledContent("Status", value: access.preview.status.rawValue.capitalized)
                        LabeledContent("Queued", value: String(access.preview.queued))
                    }
                    if let workspace = access.memory(), let scope = workspace.notes.first {
                        DeviceBotNotes(workspace: workspace, scope: scope, fromPairedGroup: true,
                                       paired: DevicePairedGroupNotes(group: locator, pairing: pairing, notes: notes,
                                                                      currentMemory: access.memory))
                            .id(access.requestId)
                    } else {
                        Section("Notes") {
                            Text("This Runner did not provide Group notes.").foregroundStyle(.secondary)
                        }
                    }
                    Section("Capabilities") {
                        Text("Manage Group settings and capabilities on the Runner.").foregroundStyle(.secondary)
                    }
                }
            }
        }
        .navigationTitle("Group details")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct DevicePairedGroupNotes: View {
    @Environment(AppModel.self) private var model
    let group: PhoneGroupLocator
    let pairing: Pairing
    let notes: PhoneGroupNoteDrafts
    let currentMemory: () -> PhoneBotWorkspace?
    @State private var visible = false
    @State private var cleared: PhoneBotNoteTarget?
    @State private var checkingFailed = false
    @State private var erasureRetry = UUID()
    @State private var requested: String?
    @State private var receiptRetry = UUID()
    @State private var waiting = false
    @State private var problem: String?

    private var current: PhoneGroupNoteDrafts.Access {
        PhoneGroupNoteDrafts.Access(group: group, pairing: pairing) {
            guard visible, model.isPaired, model.pairing == pairing else { return nil }
            return currentMemory()
        }
    }

    private struct Check: Equatable { let target: PhoneBotNoteTarget; let retry: UUID }
    private struct Receipt: Equatable { let operationId: String; let retry: UUID }

    var body: some View {
        let state = notes.state(current, cleared: cleared)
        let scope = current.workspace?.notes.first
        let check: Check? = switch state {
        case .checking(let target): Check(target: target, retry: erasureRetry)
        case .ready(let draft): draft?.note.target(workspaceId: group.workspaceId, kind: "group", scopeId: group.groupId)
            .map { Check(target: $0, retry: erasureRetry) }
        default: nil
        }
        let receipt: Receipt? = if case .ready(let draft?) = state, draft.conflictRevision == nil,
                                  draft.note.commandId != nil || requested == draft.note.operationId {
            Receipt(operationId: draft.note.operationId, retry: receiptRetry)
        } else { nil }
        Section("Notes") {
            if let scope {
                ForEach(scope.rows.filter { row in
                    guard let target = PhoneBotNoteTarget(workspaceId: group.workspaceId, kind: "group", scopeId: group.groupId,
                                                          entryId: row.id) else { return false }
                    return !PhoneBotNoteDraft.wasErased(target)
                }) { row in
                    VStack(alignment: .leading) {
                        Text(row.text)
                        if row.pinned != true, case .ready(nil) = state, !waiting {
                            HStack {
                                Button("Edit") { start(row, scope: scope, remove: false) }
                                Button("Remove", role: .destructive) { start(row, scope: scope, remove: true) }
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
                switch state {
                case .checking:
                    if checkingFailed {
                        Button("Retry note check") { erasureRetry = UUID(); checkingFailed = false }
                    } else { ProgressView("Checking note access…") }
                case .ready(let draft): editor(draft, revision: scope.revision)
                default: EmptyView()
                }
                if waiting { ProgressView("Waiting for Runner") }
                if let problem { Text(problem).foregroundStyle(.secondary) }
            }
        }
        .onAppear { visible = true }
        .onDisappear {
            visible = false
            cleared = nil
            requested = nil
            waiting = false
            erasureRetry = UUID()
            receiptRetry = UUID()
        }
        .task(id: state == .withdrawn) { if !Task.isCancelled { notes.discardWithdrawn(current) } }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
            if current.workspace != nil, let target = check?.target, PhoneBotNoteDraft.wasErased(target) {
                notes.erase([target])
            }
        }
        .task(id: check) { if let check { await checkErasure(check) } }
        .task(id: receipt) { if let receipt { await submit(receipt) } }
    }

    @ViewBuilder private func editor(_ draft: PhoneGroupNoteDrafts.Draft?, revision: String) -> some View {
        if let draft, draft.submitted, !draft.note.text.isEmpty {
            Text(draft.note.text).textSelection(.enabled)
        }
        if let draft, let revision = draft.conflictRevision {
            Text("Notes changed on the Runner.").foregroundStyle(.secondary)
            Button("Continue with my draft") {
                var next = draft
                next.note.revision = revision
                next.note.operationId = UUID().uuidString
                next.conflictRevision = nil
                next.submitted = false
                _ = notes.replace(draft, with: next, cleared: cleared, current: current)
            }
        } else if !waiting {
            if draft?.note.removingEntryId == nil, draft?.submitted != true {
                TextField(draft?.note.entryId == nil ? "Add note" : "Edit note", text: Binding(
                    get: {
                        guard case .ready(let currentDraft) = notes.state(current, cleared: cleared) else { return "" }
                        return currentDraft?.note.text ?? ""
                    }, set: { value in
                        guard case .ready(let prior) = notes.state(current, cleared: cleared), prior?.submitted != true,
                              prior?.note.removingEntryId == nil, prior?.conflictRevision == nil else { return }
                        var next = prior ?? .init(PhoneBotNoteDraft(revision: revision))
                        next.note.text = String(value.prefix(300))
                        next.note.operationId = UUID().uuidString
                        let empty = next.note.text.isEmpty && next.note.entryId == nil
                        if notes.replace(prior, with: empty ? nil : next, cleared: cleared, current: current) { problem = nil }
                    }), axis: .vertical)
            }
            if let draft, draft.action(for: group) != nil {
                let removing = draft.note.removingEntryId != nil
                Button(draft.submitted ? (removing ? "Retry removal" : "Retry note") : (removing ? "Remove note" : "Save note")) {
                    guard notes.state(current, cleared: cleared) == .ready(draft) else { return }
                    waiting = true
                    requested = draft.note.operationId
                    receiptRetry = UUID()
                }
            }
        }
        if let draft, !waiting {
            Button("Discard draft") {
                if notes.replace(draft, with: nil, cleared: cleared, current: current) { problem = nil }
            }
        }
    }

    private func start(_ row: PhoneBotWorkspace.Note, scope: PhoneBotWorkspace.NoteScope, remove: Bool) {
        guard current.workspace?.notes.first?.revision == scope.revision else { return }
        let note = remove ? PhoneBotNoteDraft(removingEntryId: row.id, revision: scope.revision)
            : PhoneBotNoteDraft(text: row.text, entryId: row.id, revision: scope.revision)
        if notes.replace(nil, with: .init(note), cleared: cleared, current: current) {
            problem = nil
            // A removal click stages the operation immediately; the erasure check gates sending it.
            if remove { requested = note.operationId }
        }
    }

    private func checkErasure(_ check: Check) async {
        guard let backend = model.backend else { return }
        let target = check.target
        func isCurrent() -> Bool {
            guard !Task.isCancelled, check.retry == erasureRetry, current.workspace != nil else { return false }
            return notes.state(current, cleared: nil) == .checking(target)
        }
        guard isCurrent() else { return }
        do {
            for try await erased in backend.botNoteErasures([target]) {
                guard isCurrent() else { return }
                if erased == [true] {
                    notes.erase([target])
                    _ = PhoneBotNoteDraft.confirmLocalRemoval([target])
                    return
                }
                guard erased == [false] else { break }
                cleared = target
                checkingFailed = false
            }
        } catch {
            guard isCurrent() else { return }
            if case TransportError.unauthorized = error { model.report(error) }
        }
        if isCurrent() { cleared = nil; checkingFailed = true }
    }

    private func submit(_ receipt: Receipt) async {
        guard !Task.isCancelled, receipt.retry == receiptRetry,
              case .ready(var draft?) = notes.state(current, cleared: cleared),
              draft.note.operationId == receipt.operationId, let action = draft.action(for: group),
              let workspace = current.workspace, let backend = model.backend else {
            if !Task.isCancelled, receipt.retry == receiptRetry { waiting = false }
            return
        }
        func isCurrent() -> Bool {
            !Task.isCancelled && receipt.retry == receiptRetry && notes.state(current, cleared: cleared) == .ready(draft)
        }
        waiting = true
        problem = nil
        defer { if receipt.retry == receiptRetry { waiting = false } }
        do {
            let commandId: String
            if let id = draft.note.commandId { commandId = id }
            else {
                // Freeze the payload before crossing the network. If the ID is lost on
                // disconnect, Retry uses this same operation rather than making a new one.
                var pending = draft
                pending.submitted = true
                guard notes.replace(draft, with: pending, cleared: cleared, current: current) else { return }
                draft = pending
                commandId = try await backend.actOnBotWorkspace(workspace: workspace, action: action, operationId: receipt.operationId)
                guard isCurrent() else { return }
                guard !commandId.isEmpty else { throw TransportError.server("No command ID was returned.") }
                pending.note.commandId = commandId
                guard notes.replace(draft, with: pending, cleared: cleared, current: current) else { return }
                draft = pending
            }
            let result = try await DeviceBotCommand.result(commandId, backend: backend)
            guard isCurrent() else { return }
            if notes.settle(result, replacing: draft, cleared: cleared, current: current) {
                if result.outcome == "saved" { problem = "Note saved." }
            } else { problem = "The Runner did not confirm that the note was saved." }
        } catch {
            guard isCurrent() else { return }
            if case TransportError.unauthorized = error { model.report(error) }
            else { problem = "Could not confirm this note. Retry to check again." }
        }
    }
}

private struct DeviceBotStopTask: View {
    @Environment(AppModel.self) private var model
    let workspace: PhoneBotWorkspace
    let row: PhoneBotWorkspace.Work
    let revision: Int
    @State private var operationId = UUID().uuidString
    @State private var waiting = false
    @State private var stopped = false
    @State private var problem: String?

    var body: some View {
        Button(waiting ? "Stopping task…" : "Stop task", role: .destructive) { Task { await stop() } }
            .buttonStyle(.borderless)
            .disabled(waiting || stopped)
        if let problem { Text(problem).foregroundStyle(.secondary) }
    }

    private func stop() async {
        guard let backend = model.backend, !waiting else { return }
        waiting = true
        problem = nil
        defer { waiting = false }
        do {
            let command = DeviceBotCommand(operationId: operationId, action: .stopTask(taskId: row.id, revision: revision))
            stopped = try await command.submit(workspace: workspace, backend: backend) { _ in }.outcome == "saved"
        } catch is CancellationError {
        } catch {
            problem = error.localizedDescription
        }
    }
}
