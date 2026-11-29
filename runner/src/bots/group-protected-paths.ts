import { lstatSync } from 'node:fs';
import path from 'node:path';
import { numberedAccountCandidates } from '../accounts.ts';
import { ACP_AGENTS, ACP_PROVIDERS } from '../adapters/acp/agents.ts';
import type { Config } from '../config.ts';
import { TOKEN_FILE } from '../year-token.ts';

type PathConfig = Pick<Config, 'home' | 'userHome' | 'accountsDir' | 'tokenStatsAccountsDir' |
  'tokenStatsLimitsFile' | 'claudeMainDir' | 'claudeMainJson' | 'codexMainDir'>;

const claudeFiles = ['.claude.json', 'settings.json', 'settings.local.json', '.credentials.json', TOKEN_FILE];
const codexFiles = ['config.toml', 'auth.json', 'hooks.json', 'AGENTS.md'];
const acpFiles = {
  opencode: ['opencode.json', 'opencode.jsonc'],
  cursor: ['cli-config.json', 'mcp.json'],
  grok: ['config.toml', 'auth.json', 'trusted_folders.toml'],
  antigravity: ['settings.json', 'acp_token.json'],
} satisfies Record<(typeof ACP_PROVIDERS)[number], readonly string[]>;

// Spellings for checkGroupFolderRoots, which checks both these paths and their
// real destinations. Only enumerate names and metadata. In particular don't
// discover logins, run CLI probes, or recurse through arbitrary directories.
export function groupProtectedConfigPaths(cfg: PathConfig): string[] {
  const paths = new Set<string>();
  const add = (value: string | undefined) => { if (value) paths.add(value); };
  const addFiles = (dir: string, names: readonly string[]) => {
    if (!dir) return;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        // Missing leaves are already covered by their root. Keep existing
        // links even if they dangle: the overlap guard fails closed on those.
        if (lstatSync(file, { throwIfNoEntry: false })) add(file);
      } catch (error) {
        // A numbered entry might be a regular file, not a login directory.
        if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
      }
    }
  };

  for (const value of [cfg.home, cfg.claudeMainJson, cfg.codexMainDir, cfg.tokenStatsLimitsFile]) add(value);
  // The main Claude CLI does not set CLAUDE_CONFIG_DIR, even if Runner's
  // profile discovery was pointed at a different location.
  add(path.join(cfg.userHome, '.claude.json'));
  for (const dir of new Set([cfg.claudeMainDir, path.join(cfg.userHome, '.claude')])) {
    add(dir);
    addFiles(dir, claudeFiles);
  }
  addFiles(cfg.codexMainDir, codexFiles);

  for (const root of new Set([cfg.tokenStatsAccountsDir, cfg.accountsDir])) {
    if (!root) continue;
    add(root);
    try {
      for (const candidate of numberedAccountCandidates(root)) {
        add(candidate.dir);
        addFiles(candidate.dir, candidate.provider === 'claude' ? claudeFiles : codexFiles);
      }
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }

  for (const provider of ACP_PROVIDERS) {
    const dir = ACP_AGENTS[provider].configDir(cfg.userHome);
    add(dir);
    addFiles(dir, acpFiles[provider]);
  }
  // Grok's trust check can use a different root from account discovery.
  if (process.env.GROK_HOME) {
    const grok = path.resolve(process.env.GROK_HOME);
    add(grok);
    addFiles(grok, acpFiles.grok);
  }
  const antigravity = ACP_AGENTS.antigravity.configDir(cfg.userHome);
  const gemini = path.dirname(antigravity); // Matches the adapter's GEMINI_HOME handling.
  add(gemini);
  addFiles(gemini, ['settings.json', 'oauth_creds.json', 'google_accounts.json', path.join('antigravity', 'mcp_config.json')]);
  return [...paths];
}
