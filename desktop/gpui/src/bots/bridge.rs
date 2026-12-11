//! Notification and event routing for the Bot-owned panels and rosters.
use super::*;

impl Threadbear {
    /// Handles a Bot notification, returning whether it was one of theirs.
    /// The caller still runs its common notification bookkeeping afterwards.
    pub(crate) fn handle_bot_notification(
        &mut self,
        method: &str,
        params: &Value,
        cx: &mut Context<Self>,
    ) -> bool {
        match method {
            "bots.profilePanel.memory" => self.manage_profile_memory(params, cx),
            "bots.profilePanel.folder" => self.pick_profile_folder(params, cx),
            "bots.profilePanel.groupNavigate" => self.navigate_group_profile(params, cx),
            "bots.profilePanel.memoryClosed" => self.conversation_memory_closed(params, cx),
            "bots.memory.updated" => self.note_conversation_memory_update(params, cx),
            "bots.groups.updated" => self.note_group_settings_updated(cx),
            "bots.profilePanel.creation" => self.finish_bot_creation(params, cx),
            _ => return false,
        }
        true
    }

    /// Handles a thread event Bot UI listens for, returning whether it was one.
    pub(crate) fn handle_bot_event(
        &mut self,
        thread: &str,
        event: &Value,
        cx: &mut Context<Self>,
    ) -> bool {
        if event["type"].as_str() != Some("bot.creation.result") {
            return false;
        }
        self.note_chief_creation(thread, cx);
        true
    }
}
