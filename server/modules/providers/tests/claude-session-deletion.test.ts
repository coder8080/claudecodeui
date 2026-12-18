import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { removeClaudeSessionCompanions, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const NEIGHBOUR_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const EARLIER_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const UNRELATED_ID = 'dddddddd-eeee-4fff-8000-111111111111';

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claude-session-files-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withIsolatedDatabase(run: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-session-files-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    await run();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
}

/** Lays out one Claude session the way Claude Code stores it under `configRoot`. */
async function writeClaudeSessionFiles(configRoot: string, sessionId: string): Promise<{
  transcript: string;
  companions: string[];
}> {
  const projectDirectory = path.join(configRoot, 'projects', '-tmp-workspace');
  const sessionDirectory = path.join(projectDirectory, sessionId);
  await mkdir(path.join(sessionDirectory, 'subagents'), { recursive: true });
  await mkdir(path.join(sessionDirectory, 'tool-results'), { recursive: true });
  await writeFile(path.join(sessionDirectory, 'subagents', 'agent-a.jsonl'), '{}\n');
  await writeFile(path.join(sessionDirectory, 'tool-results', 'shot.png'), 'png');

  const transcript = path.join(projectDirectory, `${sessionId}.jsonl`);
  await writeFile(transcript, '{}\n');

  const companions = [sessionDirectory];
  for (const folder of ['file-history', 'session-env', 'tasks']) {
    const target = path.join(configRoot, folder, sessionId);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'entry'), 'x');
    companions.push(target);
  }
  return { transcript, companions };
}

test('removeClaudeSessionCompanions removes every per-session folder and leaves other sessions alone', async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    const neighbour = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);

    assert.equal(await removeClaudeSessionCompanions(session.transcript), true);

    for (const companion of session.companions) {
      assert.equal(existsSync(companion), false, `${companion} should be removed`);
    }
    for (const kept of [neighbour.transcript, ...neighbour.companions]) {
      assert.equal(existsSync(kept), true, `${kept} should be kept`);
    }
    // The helper handles only companions; the transcript is the caller's.
    assert.equal(existsSync(session.transcript), true);
  });
});

test('removeClaudeSessionCompanions does nothing for a name that is not a session id', async () => {
  await withTempRoot(async (root) => {
    const projectDirectory = path.join(root, 'projects', '-tmp-workspace');
    await mkdir(path.join(projectDirectory, 'notes'), { recursive: true });
    await mkdir(path.join(root, 'file-history', 'notes'), { recursive: true });

    assert.equal(await removeClaudeSessionCompanions(path.join(projectDirectory, 'notes.jsonl')), false);
    assert.equal(await removeClaudeSessionCompanions(path.join(projectDirectory, `${SESSION_ID}.txt`)), false);
    assert.equal(existsSync(path.join(projectDirectory, 'notes')), true);
    assert.equal(existsSync(path.join(root, 'file-history', 'notes')), true);
  });
});

test('removeClaudeSessionCompanions leaves config-root folders alone outside the projects layout', async () => {
  await withTempRoot(async (root) => {
    // `<root>/elsewhere/<dir>/<id>.jsonl`: the folder beside the transcript is
    // still the session's, but `<root>` is not a Claude config root.
    const transcriptDirectory = path.join(root, 'elsewhere', 'dir');
    await mkdir(path.join(transcriptDirectory, SESSION_ID), { recursive: true });
    await mkdir(path.join(root, 'file-history', SESSION_ID), { recursive: true });

    assert.equal(await removeClaudeSessionCompanions(path.join(transcriptDirectory, `${SESSION_ID}.jsonl`)), true);
    assert.equal(existsSync(path.join(transcriptDirectory, SESSION_ID)), false);
    assert.equal(existsSync(path.join(root, 'file-history', SESSION_ID)), true);
  });
});

test('removeClaudeSessionCompanions unlinks a symlinked folder without touching its target', async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'precious'), 'keep');
    const linkedHistory = path.join(root, 'file-history', SESSION_ID);
    await rm(linkedHistory, { recursive: true, force: true });
    await symlink(outside, linkedHistory, 'dir');

    await removeClaudeSessionCompanions(session.transcript);

    assert.equal(existsSync(linkedHistory), false);
    assert.equal(existsSync(path.join(outside, 'precious')), true);
  });
});

test('deleting a Claude session from disk removes its transcript and companion files', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    const neighbour = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);

    await withIsolatedDatabase(async () => {
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
      );

      const result = await sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });

      assert.equal(result.action, 'deleted');
      assert.equal(result.deletedFromDisk, true);
      for (const removed of [session.transcript, ...session.companions]) {
        assert.equal(existsSync(removed), false, `${removed} should be removed`);
      }
      for (const kept of [neighbour.transcript, ...neighbour.companions]) {
        assert.equal(existsSync(kept), true, `${kept} should be kept`);
      }
    });
  });
});

test('deleting only the row, or archiving, keeps every Claude session file', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);

    await withIsolatedDatabase(async () => {
      const archivedId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
      );
      const archived = await sessionsService.deleteOrArchiveSessionById(archivedId);
      assert.equal(archived.action, 'archived');

      const deleted = await sessionsService.deleteOrArchiveSessionById(archivedId, { force: true, deletedFromDisk: false });
      assert.equal(deleted.action, 'deleted');
      assert.equal(deleted.deletedFromDisk, false);

      for (const kept of [session.transcript, ...session.companions]) {
        assert.equal(existsSync(kept), true, `${kept} should be kept`);
      }
    });
  });
});

test('removeClaudeSessionCompanions keeps going when one folder cannot be removed', { skip: process.getuid?.() === 0 }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    const lockedParent = path.join(root, 'file-history');
    // Without write permission on its parent, `file-history/<id>` cannot be unlinked.
    await chmod(lockedParent, 0o500);
    try {
      assert.equal(await removeClaudeSessionCompanions(session.transcript), true);
      assert.equal(existsSync(path.join(root, 'file-history', SESSION_ID)), true);
      assert.equal(existsSync(path.join(root, 'tasks', SESSION_ID)), false);
      assert.equal(existsSync(path.join(root, 'session-env', SESSION_ID)), false);
    } finally {
      await chmod(lockedParent, 0o700);
    }
  });
});

test('deleting a session whose transcript is already gone still clears its companions', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    await rm(session.transcript);

    await withIsolatedDatabase(async () => {
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
      );
      const result = await sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });

      assert.equal(result.deletedFromDisk, true);
      assert.equal(sessionsDb.getSessionById(sessionId), null);
      for (const companion of session.companions) {
        assert.equal(existsSync(companion), false, `${companion} should be removed`);
      }
    });
  });
});

test('deleting a Claude session clears the companions of the transcripts it left behind', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const current = await writeClaudeSessionFiles(root, SESSION_ID);
    const earlier = await writeClaudeSessionFiles(root, EARLIER_ID);

    await withIsolatedDatabase(async () => {
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, current.transcript,
      );
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: EARLIER_ID, provider: 'claude', sessionId, jsonlPath: earlier.transcript,
      });

      await sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });

      for (const removed of [current.transcript, ...current.companions, earlier.transcript, ...earlier.companions]) {
        assert.equal(existsSync(removed), false, `${removed} should be removed`);
      }
    });
  });
});

test('deleting a fork source keeps the folders its forks still point at', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const source = await writeClaudeSessionFiles(root, SESSION_ID);
    const fork = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);

    await withIsolatedDatabase(async () => {
      const sourceId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, source.transcript,
      );
      sessionsDb.createForkedSession({
        sessionId: NEIGHBOUR_ID, provider: 'claude', projectPath: '/tmp/workspace', customName: 'fork',
        providerSessionId: NEIGHBOUR_ID, jsonlPath: fork.transcript,
        forkedFromSessionId: sourceId, model: null, effort: null,
      });

      await sessionsService.deleteOrArchiveSessionById(sourceId, { force: true, deletedFromDisk: true });

      // A fork copies the source's rows as they are, with absolute paths into
      // `<source>/tool-results`; its rewind snapshots may be read through the
      // source id. Both stay while a fork exists.
      const sessionFolder = path.join(path.dirname(source.transcript), SESSION_ID);
      assert.equal(existsSync(source.transcript), false);
      assert.equal(existsSync(sessionFolder), true);
      assert.equal(existsSync(path.join(root, 'file-history', SESSION_ID)), true);
      assert.equal(existsSync(path.join(root, 'session-env', SESSION_ID)), false);
      assert.equal(existsSync(path.join(root, 'tasks', SESSION_ID)), false);
      assert.ok(sessionsDb.getSessionById(NEIGHBOUR_ID));
    });
  });
});

test('a session that is still working is not deleted from disk', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);

    await withIsolatedDatabase(async () => {
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
      );
      chatRunRegistry.startRun({
        appSessionId: sessionId, provider: 'claude', providerSessionId: SESSION_ID, connection: null, userId: null,
      });
      try {
        await assert.rejects(
          sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true }),
          (error: { code?: string; statusCode?: number }) => error.code === 'SESSION_BUSY' && error.statusCode === 409,
        );
        assert.ok(sessionsDb.getSessionById(sessionId));
        for (const kept of [session.transcript, ...session.companions]) {
          assert.equal(existsSync(kept), true, `${kept} should be kept`);
        }
      } finally {
        chatRunRegistry.clearAll();
      }
    });
  });
});

test('a session of a provider that is no longer registered can still be deleted from disk', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const transcript = path.join(root, 'legacy', `${SESSION_ID}.jsonl`);
    await mkdir(path.dirname(transcript), { recursive: true });
    await writeFile(transcript, '{}\n');

    await withIsolatedDatabase(async () => {
      // Rows of a provider support was removed for (e.g. Gemini) stay in old databases.
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'gemini', '/tmp/workspace', undefined, undefined, undefined, transcript,
      );

      const result = await sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });

      assert.equal(result.action, 'deleted');
      assert.equal(existsSync(transcript), false);
    });
  });
});

test('deleting a fork source keeps its folders while a fork of a deleted fork remains', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const source = await writeClaudeSessionFiles(root, SESSION_ID);
    const middle = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);
    const leaf = await writeClaudeSessionFiles(root, EARLIER_ID);

    await withIsolatedDatabase(async () => {
      const sourceId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, source.transcript,
      );
      sessionsDb.createForkedSession({
        sessionId: NEIGHBOUR_ID, provider: 'claude', projectPath: '/tmp/workspace', customName: 'fork',
        providerSessionId: NEIGHBOUR_ID, jsonlPath: middle.transcript,
        forkedFromSessionId: sourceId, model: null, effort: null,
      });
      sessionsDb.createForkedSession({
        sessionId: EARLIER_ID, provider: 'claude', projectPath: '/tmp/workspace', customName: 'fork of fork',
        providerSessionId: EARLIER_ID, jsonlPath: leaf.transcript,
        forkedFromSessionId: NEIGHBOUR_ID, model: null, effort: null,
      });

      // The middle fork goes first; the leaf still carries rows copied all
      // the way from the source, with paths into `<source>/tool-results`.
      await sessionsService.deleteOrArchiveSessionById(NEIGHBOUR_ID, { force: true, deletedFromDisk: false });
      await sessionsService.deleteOrArchiveSessionById(sourceId, { force: true, deletedFromDisk: true });

      assert.equal(existsSync(source.transcript), false);
      assert.equal(existsSync(path.join(path.dirname(source.transcript), SESSION_ID)), true);
      assert.equal(existsSync(path.join(root, 'file-history', SESSION_ID)), true);
    });
  });
});

test('a session a Claude CLI outside the app is still working in is not deleted from disk', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    // The CLI registers itself under `~/.claude/sessions/<pid>.json`.
    const home = path.join(root, 'home');
    await mkdir(path.join(home, '.claude', 'sessions'), { recursive: true });
    await writeFile(
      path.join(home, '.claude', 'sessions', `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: SESSION_ID, status: 'busy' }),
    );
    const previousHome = process.env.HOME;
    process.env.HOME = home;

    try {
      await withIsolatedDatabase(async () => {
        const sessionId = sessionsDb.createSession(
          SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
        );

        await assert.rejects(
          sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true }),
          (error: { code?: string; statusCode?: number }) => error.code === 'SESSION_BUSY' && error.statusCode === 409,
        );
        assert.ok(sessionsDb.getSessionById(sessionId));
        for (const kept of [session.transcript, ...session.companions]) {
          assert.equal(existsSync(kept), true, `${kept} should be kept`);
        }
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});

/** Creates `forkId` as a fork of `sourceId` in `projectPath`, the way the fork route does. */
function createFork(forkId: string, sourceId: string, transcript: string, projectPath = '/tmp/workspace'): void {
  sessionsDb.createForkedSession({
    sessionId: forkId, provider: 'claude', projectPath, customName: 'fork',
    providerSessionId: forkId, jsonlPath: transcript,
    forkedFromSessionId: sourceId, model: null, effort: null,
  });
}

function claudeFoldersOf(root: string, transcript: string, sessionId: string): string[] {
  return [path.join(path.dirname(transcript), sessionId), path.join(root, 'file-history', sessionId)];
}

test('a fork whose source was deleted does not stop other sessions of the project from being cleaned', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const source = await writeClaudeSessionFiles(root, SESSION_ID);
    const fork = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);
    const unrelated = await writeClaudeSessionFiles(root, UNRELATED_ID);

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, source.transcript);
      createFork(NEIGHBOUR_ID, SESSION_ID, fork.transcript);
      sessionsDb.createSession(UNRELATED_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, unrelated.transcript);

      await sessionsService.deleteOrArchiveSessionById(SESSION_ID, { force: true, deletedFromDisk: true });
      await sessionsService.deleteOrArchiveSessionById(UNRELATED_ID, { force: true, deletedFromDisk: true });

      for (const kept of claudeFoldersOf(root, source.transcript, SESSION_ID)) {
        assert.equal(existsSync(kept), true, `${kept} should be kept for the fork`);
      }
      for (const removed of unrelated.companions) {
        assert.equal(existsSync(removed), false, `${removed} should be removed`);
      }
    });
  });
});

test('deleting a fork whose source is already gone removes the fork\'s own folders', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const source = await writeClaudeSessionFiles(root, SESSION_ID);
    const fork = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, source.transcript);
      createFork(NEIGHBOUR_ID, SESSION_ID, fork.transcript);

      await sessionsService.deleteOrArchiveSessionById(SESSION_ID, { force: true, deletedFromDisk: true });
      await sessionsService.deleteOrArchiveSessionById(NEIGHBOUR_ID, { force: true, deletedFromDisk: true });

      for (const removed of fork.companions) {
        assert.equal(existsSync(removed), false, `${removed} should be removed`);
      }
    });
  });
});

test('a fork orphaned before its lineage was recorded still keeps the folders of its project\'s sessions', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    const fork = await writeClaudeSessionFiles(root, NEIGHBOUR_ID);

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript);
      // A fork whose source row went before deletes recorded lineage: its
      // chain cannot be followed back, so any session might be its ancestor.
      sessionsDb.createSession(EARLIER_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, '/tmp/gone.jsonl');
      createFork(NEIGHBOUR_ID, EARLIER_ID, fork.transcript);
      getConnection().prepare('DELETE FROM sessions WHERE session_id = ?').run(EARLIER_ID);

      await sessionsService.deleteOrArchiveSessionById(SESSION_ID, { force: true, deletedFromDisk: true });

      for (const kept of claudeFoldersOf(root, session.transcript, SESSION_ID)) {
        assert.equal(existsSync(kept), true, `${kept} should be kept`);
      }
    });
  });
});

test('an orphaned fork in another project does not keep a session\'s folders', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);

    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript);
      sessionsDb.createSession(EARLIER_ID, 'claude', '/tmp/other', undefined, undefined, undefined, '/tmp/gone-a.jsonl');
      createFork(NEIGHBOUR_ID, EARLIER_ID, '/tmp/gone-b.jsonl', '/tmp/other');
      getConnection().prepare('DELETE FROM sessions WHERE session_id = ?').run(EARLIER_ID);

      await sessionsService.deleteOrArchiveSessionById(SESSION_ID, { force: true, deletedFromDisk: true });

      for (const removed of session.companions) {
        assert.equal(existsSync(removed), false, `${removed} should be removed`);
      }
    });
  });
});

test('a transcript that cannot be removed keeps every folder of the session', { concurrency: false }, async () => {
  await withTempRoot(async (root) => {
    const session = await writeClaudeSessionFiles(root, SESSION_ID);
    // A directory in place of the transcript the session left behind: unlinking it fails.
    const earlier = path.join(path.dirname(session.transcript), `${EARLIER_ID}.jsonl`);
    await mkdir(earlier, { recursive: true });

    await withIsolatedDatabase(async () => {
      const sessionId = sessionsDb.createSession(
        SESSION_ID, 'claude', '/tmp/workspace', undefined, undefined, undefined, session.transcript,
      );
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: EARLIER_ID, provider: 'claude', sessionId, jsonlPath: earlier,
      });

      await assert.rejects(sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true }));

      assert.ok(sessionsDb.getSessionById(sessionId));
      for (const kept of session.companions) {
        assert.equal(existsSync(kept), true, `${kept} should be kept`);
      }
    });
  });
});
