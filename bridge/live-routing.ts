// Wire format shared by the bridge, browser and native Sources. A model ID
// includes the provider and exact login. No paths, credentials or CLI options.
export interface RunRouting {
  primary?: string;
  effort?: string;
  mechanical?: string;
  fallbacks?: string[];
  separateReview?: boolean;
}

export interface RecoveryControls {
  routing?: RunRouting | null;
  retryToken?: string;
  retryFailed?: boolean;
}

export interface RecoveryStatus {
  primary: string;
  mechanical: string[];
  fallbacks: string[];
  separateReview: boolean;
  selected?: string;
  reason?: string;
  limit?: "model call" | "token";
  until?: number;
  task?: string;
  applied?: RunRouting | null;
  retryToken?: string;
  failedCount?: number;
  failures?: { id: string; name: string; error: string }[];
  reading?: boolean;
}
