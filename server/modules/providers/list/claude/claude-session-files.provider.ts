import fsp from 'node:fs/promises';
import path from 'node:path';

// Claude Code names every per-session file and folder by the session id, a UUID.
// Insisting on that shape keeps a recursive delete away from `..`, empty names
// and anything else a malformed transcript path could resolve to.
const CLAUDE_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Folders under the Claude config root that hold one `<sessionId>` entry per
// session: rewind snapshots, the session environment and the task list.
const CLAUDE_CONFIG_SESSION_FOLDERS = ['file-history', 'session-env', 'tasks'] as const;

/**
 * Removes one path. `rm` unlinks a symlink rather than following it, so a
 * linked folder's target is kept. Returns whether anything was there.
 */
async function removePathWithoutFollowing(target: string): Promise<boolean> {
  try {
    await fsp.rm(target, { recursive: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Removes the files Claude Code keeps beside a session transcript, once the
 * transcript itself is gone.
 *
 * For `<root>/projects/<encoded-cwd>/<id>.jsonl` that is:
 * - `<root>/projects/<encoded-cwd>/<id>/` (subagent transcripts, tool results)
 * - `<root>/file-history/<id>/`, `<root>/session-env/<id>/`, `<root>/tasks/<id>/`
 *
 * The config root comes from the transcript path, so a non-default
 * `CLAUDE_CONFIG_DIR` is covered. The root folders are touched only when the
 * transcript sits in the standard `projects/<encoded-cwd>/` layout, and nothing
 * is touched when the file name is not a `<uuid>.jsonl`.
 *
 * With `keepForkedFolders`, `<id>/` and `file-history/<id>` stay: a fork copies
 * the source's transcript rows with absolute paths into `<id>/tool-results`,
 * and may read rewind snapshots through the source id.
 *
 * Failures are logged, not thrown: the transcript is already deleted, and a
 * leftover folder must not fail the request or keep the session row alive.
 *
 * Consumers: the providers module's sessions service (deleting one session)
 * and the projects module's project delete (deleting every session of a
 * project).
 *
 * @returns Whether anything was removed.
 */
export async function removeClaudeSessionCompanions(
  transcriptPath: string,
  options: { keepForkedFolders?: boolean } = {},
): Promise<boolean> {
  if (path.extname(transcriptPath) !== '.jsonl') {
    return false;
  }
  const sessionId = path.basename(transcriptPath, '.jsonl');
  if (!CLAUDE_SESSION_ID_PATTERN.test(sessionId)) {
    return false;
  }

  const projectDirectory = path.dirname(transcriptPath);
  const targets = options.keepForkedFolders ? [] : [path.join(projectDirectory, sessionId)];

  const projectsDirectory = path.dirname(projectDirectory);
  if (path.basename(projectsDirectory) === 'projects') {
    const configRoot = path.dirname(projectsDirectory);
    for (const folder of CLAUDE_CONFIG_SESSION_FOLDERS) {
      if (options.keepForkedFolders && folder === 'file-history') {
        continue;
      }
      targets.push(path.join(configRoot, folder, sessionId));
    }
  }

  return removeTargets(targets);
}

/**
 * Removes only what Claude Code keeps for a session under its config root
 * (`file-history/<id>`, `session-env/<id>`, `tasks/<id>`), for a session that
 * may never have written a transcript. `claudeProjectsRoot` must be the
 * config root's `projects` folder; anything else is left alone, as is an id
 * that is not a UUID.
 *
 * Consumer: the providers module's ephemeral sessions service, whose login
 * REPL can end before Claude creates any project folder.
 *
 * @returns Whether anything was removed.
 */
export async function removeClaudeSessionConfigFolders(
  claudeProjectsRoot: string,
  sessionId: string,
): Promise<boolean> {
  if (!CLAUDE_SESSION_ID_PATTERN.test(sessionId) || path.basename(claudeProjectsRoot) !== 'projects') {
    return false;
  }
  const configRoot = path.dirname(claudeProjectsRoot);
  return removeTargets(CLAUDE_CONFIG_SESSION_FOLDERS.map((folder) => path.join(configRoot, folder, sessionId)));
}

/** Removes each target, logging rather than throwing on a failure. */
async function removeTargets(targets: string[]): Promise<boolean> {
  let removedAny = false;
  for (const target of targets) {
    try {
      removedAny = (await removePathWithoutFollowing(target)) || removedAny;
    } catch (error) {
      console.warn(`[Sessions] Failed to remove ${target}:`, (error as Error).message);
    }
  }
  return removedAny;
}
