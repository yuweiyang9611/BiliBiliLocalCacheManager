import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppSettings, CachePage, SearchRequest } from '../../shared/contracts';
import { errorCode } from '../../shared/ipc-result';
import { isCancellationCode } from '../../shared/cancellation';
import { cacheManager } from '../cache-manager';
import type { InterruptedSearch } from '../pages/LibraryPage';
import type { Notice } from '../ui-types';

type QueuedSearch = { revision: number; request: SearchRequest };

export type LibraryQueryState = 'idle' | 'pending' | InterruptedSearch;

export interface LibrarySearchApi {
  search(request: SearchRequest): Promise<CachePage>;
  cancelSearch(): Promise<unknown>;
}

export interface UseLibrarySearchOptions {
  enabled: boolean;
  hasActiveIndex: boolean;
  request: SearchRequest;
  isBlocked: () => boolean;
  isOperationInFlight: () => boolean;
  onResults: (result: CachePage, preserveSelection: boolean) => void;
  onStaleIndex: () => void;
  onNotify: (kind: Notice['kind'], message: string) => void;
  api?: LibrarySearchApi;
  debounceMs?: number;
}

export interface LibrarySearchController {
  searching: boolean;
  libraryQueryState: LibraryQueryState;
  search: (offset?: number) => Promise<void>;
  discardSearch: () => void;
  invalidateSearch: () => void;
  clearSearch: () => void;
  resetPendingSearch: () => void;
  resetQueryState: (clearDisplayed: boolean) => void;
  noteSettingChanged: <K extends keyof AppSettings>(key: K, value: AppSettings[K], currentKeyword: string) => void;
  cancelActiveSearch: () => Promise<boolean>;
  resumePendingSearch: () => void;
}

const defaultApi: LibrarySearchApi = {
  search: request => cacheManager.search(request),
  cancelSearch: () => cacheManager.cancelSearch(),
};

export function sameSearchRequest(left: SearchRequest, right: SearchRequest): boolean {
  return left.indexToken === right.indexToken &&
    left.pageSize === right.pageSize &&
    left.keyword === right.keyword &&
    left.matchMode === right.matchMode &&
    left.splitKeywords === right.splitKeywords &&
    left.anyKeywords === right.anyKeywords &&
    left.includePartName === right.includePartName &&
    left.includeOwnerName === right.includeOwnerName &&
    left.includeBvid === right.includeBvid &&
    left.includeAvid === right.includeAvid &&
    left.caseSensitive === right.caseSensitive;
}

function describeSearchError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return '操作失败，请导出诊断报告查看详情。';
}

export function useLibrarySearch({
  enabled,
  hasActiveIndex,
  request,
  isBlocked,
  isOperationInFlight,
  onResults,
  onStaleIndex,
  onNotify,
  api = defaultApi,
  debounceMs = 350,
}: UseLibrarySearchOptions): LibrarySearchController {
  const [searching, setSearching] = useState(false);
  const [libraryQueryState, setLibraryQueryState] = useState<LibraryQueryState>('idle');

  const searchWasActive = useRef(false);
  const searchTimer = useRef<number | undefined>(undefined);
  const pendingSearch = useRef<QueuedSearch | null>(null);
  const latestSearchRevision = useRef(0);
  const displayedSearch = useRef<SearchRequest | null>(null);
  const activeSearch = useRef<SearchRequest | null>(null);
  const resumeRef = useRef<() => void>(() => undefined);
  const contextRef = useRef({ hasActiveIndex, request });
  const callbacksRef = useRef({ isBlocked, isOperationInFlight, onResults, onStaleIndex, onNotify, api });

  useLayoutEffect(() => {
    contextRef.current = { hasActiveIndex, request };
    callbacksRef.current = { isBlocked, isOperationInFlight, onResults, onStaleIndex, onNotify, api };
  });

  const resetQueryState = useCallback((clearDisplayed: boolean) => {
    setLibraryQueryState('idle');
    if (clearDisplayed) displayedSearch.current = null;
  }, []);

  const discardSearch = useCallback(() => {
    window.clearTimeout(searchTimer.current);
    void callbacksRef.current.api.cancelSearch().catch(() => undefined);
    activeSearch.current = null;
    setSearching(false);
    setLibraryQueryState('idle');
    latestSearchRevision.current += 1;
    pendingSearch.current = null;
  }, []);

  const invalidateSearch = useCallback(() => {
    discardSearch();
    searchWasActive.current = false;
  }, [discardSearch]);

  const clearSearch = useCallback(() => {
    discardSearch();
    searchWasActive.current = Boolean(contextRef.current.request.keyword);
  }, [discardSearch]);

  const resetPendingSearch = useCallback(() => {
    latestSearchRevision.current += 1;
    pendingSearch.current = null;
    searchWasActive.current = false;
  }, []);

  const drainSearchQueue = useCallback(async () => {
    if (callbacksRef.current.isBlocked() || !pendingSearch.current) return;
    const queued = pendingSearch.current;
    pendingSearch.current = null;
    activeSearch.current = queued.request;
    setSearching(true);
    try {
      const result = await callbacksRef.current.api.search(queued.request);
      const context = contextRef.current;
      if (queued.revision === latestSearchRevision.current && context.hasActiveIndex &&
          sameSearchRequest(context.request, queued.request)) {
        const sameDisplayedQuery = displayedSearch.current
          ? sameSearchRequest(displayedSearch.current, queued.request) : queued.request.keyword === '';
        callbacksRef.current.onResults(result, sameDisplayedQuery);
        displayedSearch.current = queued.request;
      }
    } catch (error) {
      if (queued.revision !== latestSearchRevision.current || !contextRef.current.hasActiveIndex ||
          !sameSearchRequest(contextRef.current.request, queued.request)) return;
      if (errorCode(error) === 'stale_index') {
        callbacksRef.current.onStaleIndex();
        callbacksRef.current.onNotify('info', '缓存索引已失效，请重新扫描。');
      } else {
        const cancelled = isCancellationCode(errorCode(error));
        setLibraryQueryState({
          status: cancelled ? 'cancelled' : 'failed',
          displayedKeyword: displayedSearch.current?.keyword ?? '',
          offset: queued.request.offset,
        });
        if (!cancelled) callbacksRef.current.onNotify('error', describeSearchError(error));
      }
    } finally {
      if (queued.revision === latestSearchRevision.current) {
        activeSearch.current = null;
        setSearching(false);
      }
    }
  }, []);

  useLayoutEffect(() => {
    resumeRef.current = () => { void drainSearchQueue(); };
  }, [drainSearchQueue]);

  const resumePendingSearch = useCallback(() => {
    resumeRef.current();
  }, []);

  const search = useCallback(async (offset = 0) => {
    if (!contextRef.current.hasActiveIndex) {
      callbacksRef.current.onNotify('info', '请先扫描当前缓存目录，再进行搜索。');
      return;
    }
    const nextRequest = { ...contextRef.current.request, offset };
    window.clearTimeout(searchTimer.current);
    searchWasActive.current = Boolean(nextRequest.keyword);
    const revision = ++latestSearchRevision.current;
    pendingSearch.current = { revision, request: nextRequest };
    setLibraryQueryState('pending');
    resumeRef.current();
  }, []);

  useEffect(() => {
    if (!enabled || !hasActiveIndex) return;
    const hasKeyword = Boolean(request.keyword);
    if (!hasKeyword && !searchWasActive.current) return;
    const timer = window.setTimeout(() => { void search(); }, debounceMs);
    searchTimer.current = timer;
    return () => window.clearTimeout(timer);
  }, [
    debounceMs,
    enabled,
    hasActiveIndex,
    request.anyKeywords,
    request.caseSensitive,
    request.includeAvid,
    request.includeBvid,
    request.includeOwnerName,
    request.includePartName,
    request.indexToken,
    request.keyword,
    request.matchMode,
    request.splitKeywords,
    search,
  ]);

  const cancelActiveSearch = useCallback(async () => {
    if (!activeSearch.current || callbacksRef.current.isOperationInFlight()) return false;
    const offset = sameSearchRequest(activeSearch.current, contextRef.current.request) ? activeSearch.current.offset : 0;
    window.clearTimeout(searchTimer.current);
    latestSearchRevision.current += 1;
    pendingSearch.current = null;
    activeSearch.current = null;
    setSearching(false);
    setLibraryQueryState({ status: 'cancelled', displayedKeyword: displayedSearch.current?.keyword ?? '', offset });
    await callbacksRef.current.api.cancelSearch().catch(error => callbacksRef.current.onNotify('error', describeSearchError(error)));
    return true;
  }, []);

  const noteSettingChanged = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K], currentKeyword: string) => {
    if (contextRef.current.hasActiveIndex && key !== 'includeIncomplete' &&
        (key === 'keyword' ? String(value).trim() || searchWasActive.current : currentKeyword.trim())) {
      setLibraryQueryState('pending');
    } else if (key === 'keyword' && !String(value).trim()) {
      setLibraryQueryState('idle');
    }
  }, []);

  return {
    searching,
    libraryQueryState,
    search,
    discardSearch,
    invalidateSearch,
    clearSearch,
    resetPendingSearch,
    resetQueryState,
    noteSettingChanged,
    cancelActiveSearch,
    resumePendingSearch,
  };
}
