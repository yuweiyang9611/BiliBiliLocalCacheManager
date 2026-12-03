// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CachePage, SearchRequest } from '../../shared/contracts';
import { useLibrarySearch, type LibrarySearchApi, type UseLibrarySearchOptions } from './useLibrarySearch';

function makeRequest(overrides: Partial<SearchRequest> = {}): SearchRequest {
  return {
    indexToken: 'index-1',
    offset: 0,
    pageSize: 100,
    keyword: '',
    matchMode: 'contains',
    splitKeywords: false,
    anyKeywords: false,
    includePartName: true,
    includeOwnerName: true,
    includeBvid: true,
    includeAvid: true,
    caseSensitive: false,
    ...overrides,
  };
}

function makePage(offset = 0, totalItems = 1): CachePage {
  return {
    indexToken: 'index-1',
    offset,
    pageSize: 100,
    totalItems,
    hasMore: false,
    items: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('useLibrarySearch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('queues a search while blocked and drains it when resumed', async () => {
    let blocked = true;
    const searchMock = vi.fn<LibrarySearchApi['search']>().mockResolvedValue(makePage(0, 3));
    const onResults = vi.fn();
    const onStaleIndex = vi.fn();
    const onNotify = vi.fn();

    const { result } = renderHook((props: UseLibrarySearchOptions) => useLibrarySearch(props), {
      initialProps: {
        enabled: true,
        hasActiveIndex: true,
        request: makeRequest({ keyword: 'music' }),
        isBlocked: () => blocked,
        isOperationInFlight: () => blocked,
        onResults,
        onStaleIndex,
        onNotify,
        api: { search: searchMock, cancelSearch: vi.fn().mockResolvedValue(undefined) },
      },
    });

    await act(async () => { await result.current.search(20); });
    expect(searchMock).not.toHaveBeenCalled();
    expect(result.current.libraryQueryState).toBe('pending');

    blocked = false;
    await act(async () => {
      result.current.resumePendingSearch();
      await Promise.resolve();
    });

    expect(searchMock).toHaveBeenCalledTimes(1);
    expect(searchMock).toHaveBeenCalledWith(makeRequest({ keyword: 'music', offset: 20 }));
    expect(onResults).toHaveBeenCalledWith(makePage(0, 3), false);
    expect(result.current.searching).toBe(false);
  });

  it('ignores stale search results when a newer request supersedes them', async () => {
    const first = deferred<CachePage>();
    const second = deferred<CachePage>();
    const searchMock = vi.fn<LibrarySearchApi['search']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onResults = vi.fn();

    const makeProps = (keyword: string): UseLibrarySearchOptions => ({
      enabled: false,
      hasActiveIndex: true,
      request: makeRequest({ keyword }),
      isBlocked: () => false,
      isOperationInFlight: () => false,
      onResults,
      onStaleIndex: vi.fn(),
      onNotify: vi.fn(),
      api: { search: searchMock, cancelSearch: vi.fn().mockResolvedValue(undefined) },
    });

    const { result, rerender } = renderHook(
      (props: UseLibrarySearchOptions) => useLibrarySearch(props),
      { initialProps: makeProps('old') },
    );

    act(() => { void result.current.search(); });
    rerender(makeProps('new'));
    act(() => { void result.current.search(); });

    await act(async () => {
      first.resolve(makePage(0, 1));
      await Promise.resolve();
    });
    expect(onResults).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve(makePage(0, 2));
      await Promise.resolve();
    });
    expect(onResults).toHaveBeenCalledTimes(1);
    expect(onResults).toHaveBeenCalledWith(makePage(0, 2), false);
  });

  it('debounces filter changes and notifies stale index errors', async () => {
    vi.useFakeTimers();
    const staleError = Object.assign(new Error('stale'), { code: 'stale_index' });
    const searchMock = vi.fn<LibrarySearchApi['search']>().mockRejectedValue(staleError);
    const onStaleIndex = vi.fn();
    const onNotify = vi.fn();

    renderHook((props: UseLibrarySearchOptions) => useLibrarySearch(props), {
      initialProps: {
        enabled: true,
        hasActiveIndex: true,
        request: makeRequest({ keyword: 'test' }),
        isBlocked: () => false,
        isOperationInFlight: () => false,
        onResults: vi.fn(),
        onStaleIndex,
        onNotify,
        api: { search: searchMock, cancelSearch: vi.fn().mockResolvedValue(undefined) },
        debounceMs: 200,
      },
    });

    await act(async () => {
      vi.advanceTimersByTime(199);
      await Promise.resolve();
    });
    expect(searchMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(1);
    expect(onStaleIndex).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith('info', '缓存索引已失效，请重新扫描。');
  });

  it('cancels an active search and preserves the interrupted offset', async () => {
    const pending = deferred<CachePage>();
    const cancelSearch = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook((props: UseLibrarySearchOptions) => useLibrarySearch(props), {
      initialProps: {
        enabled: false,
        hasActiveIndex: true,
        request: makeRequest({ keyword: 'alpha' }),
        isBlocked: () => false,
        isOperationInFlight: () => false,
        onResults: vi.fn(),
        onStaleIndex: vi.fn(),
        onNotify: vi.fn(),
        api: { search: vi.fn().mockReturnValue(pending.promise), cancelSearch },
      },
    });

    act(() => { void result.current.search(40); });
    expect(result.current.searching).toBe(true);

    let handled = false;
    await act(async () => { handled = await result.current.cancelActiveSearch(); });
    expect(handled).toBe(true);
    expect(cancelSearch).toHaveBeenCalledTimes(1);
    expect(result.current.searching).toBe(false);
    expect(result.current.libraryQueryState).toEqual({
      status: 'cancelled',
      displayedKeyword: '',
      offset: 40,
    });
  });
});
