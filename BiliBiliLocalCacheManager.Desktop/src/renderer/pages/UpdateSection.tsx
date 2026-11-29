import { useEffect, useState } from 'react';
import type { UpdateAction, UpdateState } from '../../shared/update';
import { cacheManager } from '../cache-manager';

export function UpdateSection({ installHint = '' }: { installHint?: string }) {
  const [state, setState] = useState<UpdateState>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let received = false;
    const unsubscribe = cacheManager.onUpdateChanged(next => { received = true; setState(next); });
    void cacheManager.update('state').then(next => { if (active && !received) setState(next); })
      .catch(() => { if (active) setError('无法读取更新状态。'); });
    return () => { active = false; unsubscribe(); };
  }, []);
  async function act(action: UpdateAction) {
    setError('');
    try { await cacheManager.update(action); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '更新操作失败。'); }
  }
  return <section className="card settings-section"><div className="section-title"><h2>应用更新</h2>
    {state && <p>当前版本 {state.currentVersion}。{state.mode === 'manual' ? (state.manualReason ?? '此版本需从发布页手动更新。') : '下载和重启安装均需确认。'}</p>}</div>
    <div className="settings-fields"><div aria-live="polite">
      {state?.availableVersion && <p>新版本 {state.availableVersion}</p>}
      {state?.notes && <p>{state.notes}</p>}
      {state?.status === 'checking' && '正在检查更新…'}
      {state?.status === 'current' && '已是最新版本。'}
      {state?.status === 'downloading' && '正在下载 ' + (state.progress ?? 0) + '%'}
      {state?.status === 'downloaded' && '更新已下载，可以重启并安装。'}
      {state?.status === 'installing' && '正在验证安装程序签名并准备重启…'}
      {state?.status === 'downloaded' && installHint && <p>{installHint}</p>}
      {error || state?.error}
    </div>
    <div className="settings-actions">
      <button className="button" disabled={!state || !['idle','available','current','error'].includes(state.status)} onClick={() => void act('check')}>检查更新</button>
      {state?.mode === 'auto' && state.status === 'available' && <button className="button" onClick={() => void act('download')}>下载更新</button>}
      {state?.mode === 'auto' && state.status === 'downloaded' && <button className="button" disabled={Boolean(installHint)} onClick={() => void act('install')}>重启并安装</button>}
      {state?.releaseUrl && <button className="button" onClick={() => void act('open')}>打开官方发布页</button>}
    </div></div></section>;
}
