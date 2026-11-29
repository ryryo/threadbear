export const SERVER_NAME = 'threadbear';
export const GROUP_TASK_TOOL_NAME = `mcp__${SERVER_NAME}__task_start`;
export const GROUP_TASK_TITLE = 'Start a Group Task';
export const GROUP_TASK_FAILED = 'The Group Task did not start.';

export function isGroupTaskTool(fullName: string, groupTaskTool?: string): boolean {
  return fullName === GROUP_TASK_TOOL_NAME && fullName === groupTaskTool;
}
