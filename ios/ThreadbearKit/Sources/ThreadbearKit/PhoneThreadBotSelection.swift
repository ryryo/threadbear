import Foundation

/// Stable IDs for the personal Bot conversation under the currently visible Thread.
public struct PhoneThreadBotSource: Hashable, Sendable {
    public let threadId: String
    public let runnerId: String
    public let botId: String
    public let conversationId: String

    /// Use IDs and scope markers from the same visible Thread row, not an Inbox
    /// search or a Bot list. The live detail response must confirm the link.
    public init?(thread: PhoneThread) {
        guard let link = thread.botLink, let botId = link.botId, let conversationId = link.conversationId else { return nil }
        self.init(threadId: thread.threadId, runnerId: thread.runnerId, botId: botId,
                  conversationId: conversationId, groupId: link.groupId, taskId: link.taskId)
    }

    public init?(threadId: String, runnerId: String, botId: String, conversationId: String,
                 groupId: String?, taskId: String?) {
        guard groupId == nil, taskId == nil,
              !threadId.isEmpty, !runnerId.isEmpty, !botId.isEmpty, !conversationId.isEmpty else { return nil }
        self.threadId = threadId
        self.runnerId = runnerId
        self.botId = botId
        self.conversationId = conversationId
    }
}

/// The read-only, authoritative result for one Thread, not a workspace listing.
public enum PhoneThreadBotDetail: Decodable, Sendable {
    case ready(Ready)
    case unavailable(requestId: String)
    case unknown

    public struct Ready: Decodable, Sendable, Equatable {
        public let requestId: String
        public let threadId: String
        public let runnerId: String
        public let botId: String
        public let conversationId: String
        public let workspaceId: String
        public let epoch: Int
        public let checkedAt: Int64
        public let expiresAt: Int64
        public let profile: PhoneBotProfile

        public var expiry: Date { Date(timeIntervalSince1970: Double(expiresAt) / 1000) }
    }

    private enum Keys: String, CodingKey { case status, requestId }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        switch try fields.decode(String.self, forKey: .status) {
        case "ready": self = .ready(try Ready(from: decoder))
        case "unavailable": self = .unavailable(requestId: try fields.decode(String.self, forKey: .requestId))
        default: self = .unknown
        }
    }
}

public enum PhoneThreadBotSelection: Sendable, Equatable {
    case checking
    case available(PhoneThreadBotDetail.Ready)
    case unavailable

    /// Supply the request UUID for the *current* active connection and the
    /// currently visible Thread link. A prior connection is never a fallback.
    public static func resolve(
        source: PhoneThreadBotSource, requestId: UUID, response: PhoneThreadBotDetail?, connected: Bool, now: Date,
        expectedWorkspaceId: String? = nil
    ) -> Self {
        guard connected else { return .unavailable }
        guard let response else { return .checking }
        guard case let .ready(detail) = response, detail.requestId == requestId.uuidString,
              detail.threadId == source.threadId, detail.runnerId == source.runnerId,
              detail.botId == source.botId, detail.conversationId == source.conversationId,
              detail.profile.id == source.botId, !detail.workspaceId.isEmpty,
              expectedWorkspaceId == nil || expectedWorkspaceId == detail.workspaceId,
              detail.epoch > 0, detail.checkedAt > 0, detail.expiresAt > detail.checkedAt,
              detail.expiry > now else { return .unavailable }
        return .available(detail)
    }
}
