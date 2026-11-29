export type UpdateAction = 'state' | 'check' | 'download' | 'install' | 'open';
export interface UpdateState {
  mode: 'manual' | 'auto';
  currentVersion: string;
  status: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  availableVersion?: string;
  releaseUrl?: string;
  notes?: string;
  manualReason?: string;
  progress?: number;
  error?: string;
}
