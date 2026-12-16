import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SqliteLocalBackgroundTaskStore } from '../../src/background-task/store.js';
import { closeLocalRuntimeDb } from '../../src/persistence/db.js';
import { taskRecord } from './background-task-test-helpers.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function openStore(): Promise<SqliteLocalBackgroundTaskStore> {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-task-store-list-'));
  // The store keeps its connection cached per data directory; close it before the directory can go.
  cleanup.push(async () => {
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return new SqliteLocalBackgroundTaskStore(dataDir);
}

describe('SqliteLocalBackgroundTaskStore.list', () => {
  it('pages inside SQLite in newest-first creation order', async () => {
    const store = await openStore();
    for (const index of [1, 2, 3, 4, 5]) {
      await store.create(
        taskRecord(`task-${index}`, 'session-a', {
          status: 'succeeded',
          createdAt: index * 1_000,
          updatedAt: index * 1_000,
          endedAt: index * 1_000,
        }),
      );
    }

    const first = await store.list({ ownerSessionId: 'session-a', limit: 2 });
    expect(first.items.map((task) => task.taskId)).toEqual(['task-5', 'task-4']);
    expect(first.nextCursor).toBe('2');

    const second = await store.list({
      ownerSessionId: 'session-a',
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.items.map((task) => task.taskId)).toEqual(['task-3', 'task-2']);
    expect(second.nextCursor).toBe('4');

    const third = await store.list({
      ownerSessionId: 'session-a',
      limit: 2,
      cursor: second.nextCursor,
    });
    expect(third.items.map((task) => task.taskId)).toEqual(['task-1']);
    expect(third.nextCursor).toBeUndefined();
  });

  it('filters by kind before it cuts the page', async () => {
    const store = await openStore();
    await store.create(taskRecord('bash-1', 'session-a', { kind: 'bash', createdAt: 1_000 }));
    await store.create(taskRecord('bash-2', 'session-a', { kind: 'bash', createdAt: 2_000 }));
    await store.create(taskRecord('sub-1', 'session-a', { kind: 'subagent', createdAt: 3_000 }));

    const page = await store.list({
      ownerSessionId: 'session-a',
      kinds: ['bash'],
      limit: 1,
    });
    expect(page.items.map((task) => task.taskId)).toEqual(['bash-2']);
    expect(page.nextCursor).toBe('1');
  });

  it('sorts by completion time and keeps unfinished tasks last', async () => {
    const store = await openStore();
    await store.create(
      taskRecord('created-first-ended-last', 'session-a', {
        status: 'succeeded',
        createdAt: 1_000,
        endedAt: 9_000,
      }),
    );
    await store.create(
      taskRecord('created-last-ended-first', 'session-a', {
        status: 'succeeded',
        createdAt: 2_000,
        endedAt: 3_000,
      }),
    );
    await store.create(taskRecord('still-running', 'session-a', { status: 'running', createdAt: 3_000 }));

    const page = await store.list({
      ownerSessionId: 'session-a',
      orderBy: 'completed_at',
      limit: 3,
    });
    expect(page.items.map((task) => task.taskId)).toEqual([
      'created-first-ended-last',
      'created-last-ended-first',
      'still-running',
    ]);
  });

  it('keeps the parent filter, which only record_json can answer', async () => {
    const store = await openStore();
    await store.create(taskRecord('parent', 'session-a', { createdAt: 1_000 }));
    await store.create(taskRecord('child', 'session-a', { createdAt: 2_000, parentTaskId: 'parent' }));

    const page = await store.list({ ownerSessionId: 'session-a', parentTaskId: 'parent' });
    expect(page.items.map((task) => task.taskId)).toEqual(['child']);
  });

  it('reads only finished tasks that were never delivered', async () => {
    const store = await openStore();
    await store.create(
      taskRecord('undelivered', 'session-a', { status: 'succeeded', createdAt: 1_000, endedAt: 2_000 }),
    );
    await store.create(
      taskRecord('delivered', 'session-a', {
        status: 'succeeded',
        createdAt: 2_000,
        endedAt: 2_500,
        deliveredAt: 3_000,
      }),
    );
    await store.create(taskRecord('running', 'session-a', { status: 'running', createdAt: 3_000 }));

    const page = await store.list({ ownerSessionId: 'session-a', undeliveredOnly: true });
    expect(page.items.map((task) => task.taskId)).toEqual(['undelivered']);
  });
});