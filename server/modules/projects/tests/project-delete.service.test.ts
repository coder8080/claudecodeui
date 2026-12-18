import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { deleteOrArchiveProject, deleteSessionJsonlFilesForProjectPath } from '@/modules/projects/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const PROJECT_PATH = '/tmp/project-delete-workspace';
const CLAUDE_IDS = ['11111111-2222-4333-8444-555555555555', '66666666-7777-4888-9999-aaaaaaaaaaaa'];
const CODEX_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const EARLIER_ID = 'cccccccc-dddd-4eee-8fff-000000000000';

test('deleting a project removes the files Claude Code keeps beside each Claude transcript, including ones a session left behind', { concurrency: false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-delete-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');

  try {
    await initializeDatabase();
    const projectDirectory = path.join(root, 'projects', '-tmp-project-delete-workspace');
    const removed: string[] = [];

    for (const id of CLAUDE_IDS) {
      const transcript = path.join(projectDirectory, `${id}.jsonl`);
      await mkdir(path.join(projectDirectory, id, 'subagents'), { recursive: true });
      await mkdir(path.join(root, 'file-history', id), { recursive: true });
      await writeFile(transcript, '{}\n');
      sessionsDb.createSession(id, 'claude', PROJECT_PATH, undefined, undefined, undefined, transcript);
      removed.push(transcript, path.join(projectDirectory, id), path.join(root, 'file-history', id));
    }

    // A non-Claude transcript in the same layout: only its file goes.
    const codexTranscript = path.join(projectDirectory, `${CODEX_ID}.jsonl`);
    const codexNeighbour = path.join(projectDirectory, CODEX_ID);
    await mkdir(codexNeighbour, { recursive: true });
    await writeFile(codexTranscript, '{}\n');
    sessionsDb.createSession(CODEX_ID, 'codex', PROJECT_PATH, undefined, undefined, undefined, codexTranscript);

    // A transcript the first Claude session left behind (e.g. after an edit).
    const earlierTranscript = path.join(projectDirectory, `${EARLIER_ID}.jsonl`);
    await mkdir(path.join(projectDirectory, EARLIER_ID, 'tool-results'), { recursive: true });
    await mkdir(path.join(root, 'session-env', EARLIER_ID), { recursive: true });
    await writeFile(earlierTranscript, '{}\n');
    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: EARLIER_ID, provider: 'claude', sessionId: CLAUDE_IDS[0], jsonlPath: earlierTranscript,
    });
    removed.push(earlierTranscript, path.join(projectDirectory, EARLIER_ID), path.join(root, 'session-env', EARLIER_ID));

    await deleteSessionJsonlFilesForProjectPath(PROJECT_PATH);

    for (const target of [...removed, codexTranscript]) {
      assert.equal(existsSync(target), false, `${target} should be removed`);
    }
    assert.equal(existsSync(codexNeighbour), true);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
});

async function withIsolatedRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-delete-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    await initializeDatabase();
    await run(root);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

test('a transcript that cannot be removed keeps the files it points at', { concurrency: false }, async () => {
  await withIsolatedRoot(async (root) => {
    const projectDirectory = path.join(root, 'projects', '-tmp-project-delete-workspace');
    const [stuckId, goneId] = CLAUDE_IDS;

    // A directory in place of the transcript: unlinking it fails.
    const stuckTranscript = path.join(projectDirectory, `${stuckId}.jsonl`);
    await mkdir(stuckTranscript, { recursive: true });
    const goneTranscript = path.join(projectDirectory, `${goneId}.jsonl`);
    await writeFile(goneTranscript, '{}\n');
    for (const id of CLAUDE_IDS) {
      await mkdir(path.join(projectDirectory, id, 'tool-results'), { recursive: true });
      await mkdir(path.join(root, 'file-history', id), { recursive: true });
    }
    sessionsDb.createSession(stuckId, 'claude', PROJECT_PATH, undefined, undefined, undefined, stuckTranscript);
    sessionsDb.createSession(goneId, 'claude', PROJECT_PATH, undefined, undefined, undefined, goneTranscript);

    await deleteSessionJsonlFilesForProjectPath(PROJECT_PATH);

    assert.equal(existsSync(path.join(projectDirectory, stuckId)), true);
    assert.equal(existsSync(path.join(root, 'file-history', stuckId)), true);
    assert.equal(existsSync(goneTranscript), false);
    assert.equal(existsSync(path.join(projectDirectory, goneId)), false);
    assert.equal(existsSync(path.join(root, 'file-history', goneId)), false);
  });
});

test('a project with a session still working is not deleted', { concurrency: false }, async () => {
  await withIsolatedRoot(async (root) => {
    const projectDirectory = path.join(root, 'projects', '-tmp-project-delete-workspace');
    const [busyId] = CLAUDE_IDS;
    const transcript = path.join(projectDirectory, `${busyId}.jsonl`);
    await mkdir(path.join(projectDirectory, busyId, 'tool-results'), { recursive: true });
    await writeFile(transcript, '{}\n');
    sessionsDb.createSession(busyId, 'claude', PROJECT_PATH, undefined, undefined, undefined, transcript);
    const project = projectsDb.getProjectPath(PROJECT_PATH);
    assert.ok(project);

    chatRunRegistry.startRun({
      appSessionId: busyId, provider: 'claude', providerSessionId: busyId, connection: null, userId: null,
    });
    try {
      await assert.rejects(
        deleteOrArchiveProject(project.project_id, true),
        (error: { code?: string; statusCode?: number }) => error.code === 'SESSION_BUSY' && error.statusCode === 409,
      );
      assert.ok(projectsDb.getProjectById(project.project_id));
      assert.ok(sessionsDb.getSessionById(busyId));
      assert.equal(existsSync(transcript), true);
      assert.equal(existsSync(path.join(projectDirectory, busyId)), true);
    } finally {
      chatRunRegistry.clearAll();
    }
  });
});

test('a project is not deleted while a Claude CLI outside the app works in any of its sessions', { concurrency: false }, async () => {
  await withIsolatedRoot(async (root) => {
    const projectDirectory = path.join(root, 'projects', '-tmp-project-delete-workspace');
    const transcripts: string[] = [];
    for (const id of CLAUDE_IDS) {
      const transcript = path.join(projectDirectory, `${id}.jsonl`);
      await mkdir(path.join(projectDirectory, id, 'tool-results'), { recursive: true });
      await writeFile(transcript, '{}\n');
      sessionsDb.createSession(id, 'claude', PROJECT_PATH, undefined, undefined, undefined, transcript);
      transcripts.push(transcript);
    }
    const project = projectsDb.getProjectPath(PROJECT_PATH);
    assert.ok(project);

    // The CLI registers itself under `~/.claude/sessions/<pid>.json`; it is
    // working in the second session, not the first.
    const home = path.join(root, 'home');
    await mkdir(path.join(home, '.claude', 'sessions'), { recursive: true });
    await writeFile(
      path.join(home, '.claude', 'sessions', `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: CLAUDE_IDS[1], status: 'busy' }),
    );
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await assert.rejects(
        deleteOrArchiveProject(project.project_id, true),
        (error: { code?: string; statusCode?: number }) => error.code === 'SESSION_BUSY' && error.statusCode === 409,
      );
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }

    assert.ok(projectsDb.getProjectById(project.project_id));
    for (const [index, id] of CLAUDE_IDS.entries()) {
      assert.ok(sessionsDb.getSessionById(id));
      assert.equal(existsSync(transcripts[index]), true);
      assert.equal(existsSync(path.join(projectDirectory, id)), true);
    }
  });
});
