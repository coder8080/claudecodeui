import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { removeClaudeSessionCompanions, sessionsService } from '@/modules/providers/index.js';
import { AppError } from '@/shared/utils.js';

type ProjectTranscript = {
  jsonl_path: string | null;
  provider: string;
};

function uniqueTranscripts(
  transcripts: ProjectTranscript[],
): Array<{ filePath: string; provider: string }> {
  const seen = new Set<string>();
  const result: Array<{ filePath: string; provider: string }> = [];

  for (const transcript of transcripts) {
    const raw = transcript.jsonl_path?.trim();
    if (!raw) {
      continue;
    }
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
    if (seen.has(absolute)) {
      continue;
    }
    seen.add(absolute);
    result.push({ filePath: absolute, provider: transcript.provider });
  }

  return result;
}

/** Returns whether the transcript is gone: removed now, or already missing. */
async function unlinkJsonlIfExists(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return true;
    }
    console.warn(`[project-delete] Failed to remove ${filePath}:`, (error as Error).message);
    return false;
  }
}

/**
 * Loads all session rows for the project path and removes each distinct `jsonl_path` file on disk,
 * together with the files Claude Code keeps beside a Claude transcript.
 */
export async function deleteSessionJsonlFilesForProjectPath(projectPath: string): Promise<void> {
  const sessions = sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath);
  // Including the transcripts a session has left behind: editing a message on
  // a provider that rewinds by branching moves the session onto a copy, and
  // the row stops pointing at the file the replaced turns are still in.
  const transcripts = uniqueTranscripts([
    ...sessions,
    ...sessions.flatMap((session) => sessionsDb
      .getSupersededTranscriptPaths(session.session_id)
      .map((jsonl_path) => ({ jsonl_path, provider: session.provider }))),
  ]);

  for (const { filePath, provider } of transcripts) {
    const transcriptGone = await unlinkJsonlIfExists(filePath);
    // A transcript that could not be removed keeps the files it points at.
    if (transcriptGone && provider === 'claude') {
      await removeClaudeSessionCompanions(filePath);
    }
  }

  for (const session of sessions) {
    sessionsDb.clearSupersededProviderSessions(session.session_id);
  }
}

/**
 * - **Soft delete** (`force` false): set `isArchived` on the `projects` row (hide from the active list; DB only).
 * - **Force** (`force` true): for each session row for that `project_path`, delete the file at `jsonl_path`
 *   (when set) and the transcripts the session left behind; for Claude sessions also the files Claude Code
 *   keeps per session (`<id>/`, `file-history`, `session-env`, `tasks`). Then remove session rows and the
 *   `projects` row. Refused with `SESSION_BUSY` (409) while any of the project's sessions is working.
 */
export async function deleteOrArchiveProject(projectId: string, force: boolean): Promise<void> {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  if (!force) {
    projectsDb.updateProjectIsArchivedById(projectId, true);
    return;
  }

  // A session still writing would recreate its files right after they go.
  await sessionsService.assertSessionsIdle(
    sessionsDb.getSessionsByProjectPathIncludingArchived(row.project_path),
  );
  await deleteSessionJsonlFilesForProjectPath(row.project_path);
  sessionsDb.deleteSessionsByProjectPath(row.project_path);
  projectsDb.deleteProjectById(projectId);
}

/**
 * Restores one archived project row back into the active project list.
 */
export function restoreArchivedProject(projectId: string): void {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  projectsDb.updateProjectIsArchivedById(projectId, false);
}
