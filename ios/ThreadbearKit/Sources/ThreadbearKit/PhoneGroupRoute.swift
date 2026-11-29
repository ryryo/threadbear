import Foundation

public struct PhoneGroupLocator: Hashable, Sendable {
    public let runnerId: String
    public let workspaceId: String
    public let epoch: Int
    public let groupId: String

    public init?(runnerId: String, workspaceId: String, epoch: Int, groupId: String) {
        guard !runnerId.isEmpty, !workspaceId.isEmpty, !groupId.isEmpty, (1...9_007_199_254_740_991).contains(epoch) else { return nil }
        self.runnerId = runnerId
        self.workspaceId = workspaceId
        self.epoch = epoch
        self.groupId = groupId
    }
}

public struct PhoneGroupDetail: Decodable, Sendable {
    public struct Preview: Decodable, Sendable {
        public let id: String
        public let title: String
        public let status: Status
        public let queued: Int
        public let events: [Event]
    }

    public enum Status: String, Decodable, Sendable { case idle, running, finalizing, done, stopped }

    public struct Event: Decodable, Sendable, Identifiable {
        public let id: String
        public let text: String
    }

    private let status: String
    public let requestId: UUID
    private let runnerId: String?
    private let workspaceId: String?
    private let epoch: Int?
    private let groupId: String?
    private let checkedAt: Double?
    private let expiresAt: Double?
    private let group: Preview?
    private let memory: PhoneBotWorkspace.NoteScope?

    private enum CodingKeys: String, CodingKey {
        case status, requestId, runnerId, workspaceId, epoch, groupId, checkedAt, expiresAt, group, memory
    }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        status = try fields.decode(String.self, forKey: .status)
        requestId = try fields.decode(UUID.self, forKey: .requestId)
        runnerId = try fields.decodeIfPresent(String.self, forKey: .runnerId)
        workspaceId = try fields.decodeIfPresent(String.self, forKey: .workspaceId)
        epoch = try fields.decodeIfPresent(Int.self, forKey: .epoch)
        groupId = try fields.decodeIfPresent(String.self, forKey: .groupId)
        checkedAt = try fields.decodeIfPresent(Double.self, forKey: .checkedAt)
        expiresAt = try fields.decodeIfPresent(Double.self, forKey: .expiresAt)
        group = try fields.decodeIfPresent(Preview.self, forKey: .group)
        memory = try? fields.decode(PhoneBotWorkspace.NoteScope.self, forKey: .memory)
    }

    public var expiry: Date? {
        guard let expiresAt, expiresAt.isFinite, expiresAt > 0 else { return nil }
        return Date(timeIntervalSince1970: expiresAt / 1_000)
    }

    public func preview(for locator: PhoneGroupLocator, requestId: UUID, now: Date) -> Preview? {
        guard status == "ready", self.requestId == requestId,
              runnerId == locator.runnerId, workspaceId == locator.workspaceId, epoch == locator.epoch, groupId == locator.groupId,
              let checkedAt, checkedAt.isFinite, checkedAt > 0, let expiresAt, checkedAt < expiresAt, let expiry, expiry > now,
              let group, group.id == locator.groupId, (0...9_007_199_254_740_991).contains(group.queued), group.events.count <= 20,
              group.events.allSatisfy({ !$0.id.isEmpty }), Set(group.events.map(\.id)).count == group.events.count else { return nil }
        return group
    }

    /// The existing note controls take a workspace and scope. Supply only
    /// the exact binding and memory from this reply, never the inventory.
    public func notesWorkspace(for locator: PhoneGroupLocator, requestId: UUID, now: Date) -> PhoneBotWorkspace? {
        guard preview(for: locator, requestId: requestId, now: now) != nil,
              let memory, memory.scope == "group", memory.scopeId == locator.groupId,
              memory.rows.allSatisfy({ !$0.id.isEmpty && $0.pinned != nil }),
              Set(memory.rows.map(\.id)).count == memory.rows.count else { return nil }
        return PhoneBotWorkspace(ownerRunnerId: locator.runnerId, workspaceId: locator.workspaceId, epoch: locator.epoch,
                                 profiles: [], notes: [memory], tasks: [], requests: [], groups: [])
    }
}

/// The subscription can recover after an unavailable value. Each recovery
/// gives new action closures a different identity, even on the same request.
public struct PhoneGroupRead: Sendable {
    public let locator: PhoneGroupLocator
    public let requestId: UUID
    public private(set) var reply: PhoneGroupDetail?
    public private(set) var accessId: UUID?
    public private(set) var unavailable = false

    public init(locator: PhoneGroupLocator, requestId: UUID) {
        self.locator = locator
        self.requestId = requestId
    }

    public func preview(now: Date) -> PhoneGroupDetail.Preview? {
        reply?.preview(for: locator, requestId: requestId, now: now)
    }

    public mutating func receive(_ reply: PhoneGroupDetail, now: Date) {
        guard reply.requestId == requestId else { return }
        guard reply.preview(for: locator, requestId: requestId, now: now) != nil else { hide(); return }
        if preview(now: now) == nil { accessId = UUID() }
        self.reply = reply
        unavailable = false
    }

    public mutating func hide() {
        reply = nil
        accessId = nil
        unavailable = true
    }
}

extension PhoneGroupCapability {
    /// The inventory route uses fresh negotiation for every socket up, even
    /// when the down event was coalesced. Never publish a superseded `me`.
    @MainActor public static func follow(backend: any Backend, isCurrent: @escaping @MainActor () -> Bool,
                                         update: @escaping @MainActor (PhoneGroupCapability?) -> Void,
                                         report: @escaping @MainActor (Error) -> Void) async {
        var check: Task<Void, Never>?
        defer { check?.cancel() }
        for await up in backend.connectionStates() {
            guard !Task.isCancelled, isCurrent() else { return }
            check?.cancel()
            update(nil)
            guard up else { continue }
            check = Task { @MainActor in
                do {
                    let identity = try await backend.me()
                    guard !Task.isCancelled, isCurrent() else { return }
                    update(identity.groupDetail)
                } catch {
                    guard !Task.isCancelled, isCurrent() else { return }
                    update(.unavailable)
                    report(error)
                }
            }
        }
    }
}

/// A pending Group post belongs to one exact locator and one immutable payload.
/// Keep it until the mailbox confirms that operation, not until the mutation queues it.
public struct PhoneGroupPostDraft: Equatable, Sendable {
    public struct Submission: Equatable, Sendable {
        public let locator: PhoneGroupLocator
        public let text: String
        public let operationId: UUID
    }

    public private(set) var text = ""
    public private(set) var submission: Submission?
    public private(set) var commandId: String?
    public private(set) var awaitingEventIds: Set<String> = []
    private var refused = false
    private var priorMayHaveSaved = false
    private var awaitingEnqueueReply = false

    public init() {}

    public var canEdit: Bool { submission == nil || refused }
    public var wasRefused: Bool { refused }

    public enum Report: Equatable, Sendable { case saved, notDelivered, unconfirmed }

    public mutating func edit(_ value: String) {
        guard canEdit, value != text else { return }
        text = value
        resetSubmission()
    }

    public mutating func begin(for locator: PhoneGroupLocator) -> Submission? {
        if let submission { return submission.locator == locator ? submission : nil }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 30_000 else { return nil }
        let next = Submission(locator: locator, text: text, operationId: UUID())
        submission = next
        return next
    }

    private mutating func resetSubmission() {
        submission = nil
        commandId = nil
        refused = false
        priorMayHaveSaved = false
        awaitingEnqueueReply = false
    }

    mutating func queued(_ commandId: String, for submission: Submission) {
        guard self.submission == submission, self.commandId == nil else { return }
        self.commandId = commandId
        awaitingEnqueueReply = false
    }

    mutating func retryMailbox(_ commandId: String, for submission: Submission, notDelivered: Bool = false) {
        guard self.submission == submission, self.commandId == commandId else { return }
        self.commandId = nil
        if !notDelivered { priorMayHaveSaved = true }
        refused = notDelivered && !priorMayHaveSaved
    }

    @discardableResult
    public mutating func confirm(_ status: PhoneBotEditStatus, commandId: String, for submission: Submission) -> Bool {
        guard self.submission == submission, self.commandId == commandId, status.state == .done,
              let result = status.result, result.outcome == "saved", let eventId = result.eventId,
              !eventId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        text = ""
        resetSubmission()
        awaitingEventIds.insert(eventId)
        return true
    }

    /// Drive a single attempt against the mailbox. The caller's current
    /// draft becomes nil as soon as its authorized surface or attempt changes.
    @MainActor public static func follow(_ submission: Submission, backend: any Backend,
                                         current: () -> Self?, update: (Self) -> Void) async throws -> Report? {
        func active() -> Self? {
            guard !Task.isCancelled, let draft = current(), draft.submission == submission else { return nil }
            return draft
        }
        guard var draft = active() else { return nil }
        let commandId: String
        if let existing = draft.commandId { commandId = existing }
        else {
            // A dropped enqueue answer may already be a delivery. A later
            // definitive refusal of a different command cannot rule it out.
            draft.refused = false
            draft.priorMayHaveSaved = draft.priorMayHaveSaved || draft.awaitingEnqueueReply
            draft.awaitingEnqueueReply = true
            update(draft)
            commandId = try await backend.postToGroup(submission)
            guard var latest = active(), latest.commandId == nil else { return nil }
            guard !commandId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .unconfirmed }
            latest.queued(commandId, for: submission)
            update(latest)
        }
        for try await status in backend.groupPostStatus(commandId) {
            guard var latest = active(), latest.commandId == commandId else { return nil }
            if let status {
                if status.state == .pending || status.state == .taken { continue }
                if latest.confirm(status, commandId: commandId, for: submission) {
                    update(latest)
                    return .saved
                }
            }
            latest.retryMailbox(commandId, for: submission, notDelivered: status?.state == .failed && status?.delivery == .notDelivered)
            update(latest)
            return latest.refused ? .notDelivered : .unconfirmed
        }
        // No terminal report: keep watching this ID on Retry instead of
        // creating a new command while the old one may still be live.
        return active() == nil ? nil : .unconfirmed
    }

    public mutating func observe(_ preview: PhoneGroupDetail.Preview) {
        awaitingEventIds.subtract(preview.events.map(\.id))
    }
}
