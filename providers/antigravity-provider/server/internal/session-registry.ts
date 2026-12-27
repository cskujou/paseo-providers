export type SessionRegistryEntry = { cwd: string; providerId: string } & (
  | { observable?: true; nativeSessionId: string; appDataDir: string }
  | { observable: false; nativeSessionId?: string }
);

export class SessionRegistry {
  private readonly entries = new Map<string, SessionRegistryEntry>();
  private readonly defaultAppDataDirs = new Map<string, string>();

  // Remember exceptions after close, when Paseo may only supply persistence.
  private readonly nonDefault = new Set<string>();
  revision = 0;
  private changes = new AbortController();

  get revisionSignal(): AbortSignal {
    return this.changes.signal;
  }

  private changed(): void {
    this.revision++;
    const previous = this.changes;
    this.changes = new AbortController();
    previous.abort();
  }

  register(sessionId: string, entry: SessionRegistryEntry): void {
    this.entries.set(sessionId, { ...entry });
    if (
      entry.nativeSessionId &&
      (entry.observable === false ||
        entry.appDataDir !== this.getDefaultAppDataDir(entry.providerId))
    ) {
      this.nonDefault.add(`${entry.providerId}:${entry.nativeSessionId}`);
    }
    this.changed();
  }

  unregister(sessionId: string, providerId?: string): void {
    if (providerId && this.entries.get(sessionId)?.providerId !== providerId)
      return;
    if (this.entries.delete(sessionId)) this.changed();
  }

  get(sessionId: string): SessionRegistryEntry | undefined {
    const entry = this.entries.get(sessionId);
    return entry ? { ...entry } : undefined;
  }

  setDefaultAppDataDir(providerId: string, appDataDir: string | null): void {
    if (this.defaultAppDataDirs.get(providerId) === appDataDir) return;
    if (appDataDir) this.defaultAppDataDirs.set(providerId, appDataDir);
    else this.defaultAppDataDirs.delete(providerId);
    this.changed();
  }

  getDefaultAppDataDir(providerId: string): string | undefined {
    return this.defaultAppDataDirs.get(providerId);
  }

  persistenceDir(
    providerId: string,
    nativeSessionId: string,
  ): string | undefined {
    if (this.nonDefault.has(`${providerId}:${nativeSessionId}`))
      return undefined;
    return this.getDefaultAppDataDir(providerId);
  }

  clear(): void {
    this.nonDefault.clear();
    this.entries.clear();
    this.defaultAppDataDirs.clear();
    this.changed();
  }
}
