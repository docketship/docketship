import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: string, filename: string | null) => void;
const watchState = vi.hoisted(() => ({ listener: null as null | ((event: string, filename: string | null) => void), closed: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (_dir: string, listener: Listener) => {
      watchState.listener = listener;
      watchState.closed = false;
      return { on: () => undefined, close: () => { watchState.closed = true; } };
    },
  };
});

import { watchT3Db } from '../../src/t3/db-watch.js';

function write(filename = 'state.sqlite-wal'): void {
  watchState.listener?.('change', filename);
}

describe('watchT3Db', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts at most 2 derives for 50 writes inside 1 s', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    for (let i = 0; i < 50; i++) {
      write();
      vi.advanceTimersByTime(20);
    }
    vi.advanceTimersByTime(5000);
    expect(onChange.mock.calls.length).toBeLessThanOrEqual(2);
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
    stop();
  });

  it('starts the first derive within 50 ms of a lone write', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    write();
    vi.advanceTimersByTime(50);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it('runs one trailing derive for writes that land after the first derive', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    write();
    vi.advanceTimersByTime(50);
    write();
    vi.advanceTimersByTime(5000);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
  });

  it('starts a fresh derive for a write that follows a quiet second', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    write();
    vi.advanceTimersByTime(5000);
    write();
    vi.advanceTimersByTime(50);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
  });

  it('ignores files that do not start with the database name', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    write('other.log');
    vi.advanceTimersByTime(5000);
    expect(onChange).not.toHaveBeenCalled();
    stop();
  });

  it('cancels a pending derive when stopped', () => {
    const onChange = vi.fn();
    const stop = watchT3Db('/t3/state.sqlite', onChange);
    write();
    stop();
    vi.advanceTimersByTime(5000);
    expect(onChange).not.toHaveBeenCalled();
    expect(watchState.closed).toBe(true);
  });
});
