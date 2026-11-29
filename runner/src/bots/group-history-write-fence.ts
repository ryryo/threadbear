import { ErrorCode, RpcError } from '../protocol.ts';

type Grant = Readonly<{ revoke: () => Promise<boolean> }>;
class GroupHistoryRevocationRequired extends Error {}

// One visibility grant covers the workspace. Track it before issuing it, even
// if its network acknowledgement might be lost. There is no publisher yet.
export class GroupHistoryWriteFence {
  private grant?: Grant;
  private pending?: Promise<void>;
  private blocked = false;
  private writers = 0;

  track(grant: Grant): boolean {
    if (this.grant || this.writers) return false;
    this.grant = grant;
    this.blocked = false;
    return true;
  }

  mayServe(grant: Grant): boolean {
    return this.grant === grant && !this.blocked;
  }

  assertRevoked(): void {
    if (this.grant) throw new GroupHistoryRevocationRequired('Revoke paired Group history before changing its source.');
  }

  async write<T>(save: () => T): Promise<T> {
    try { return save(); }
    catch (error) {
      if (!(error instanceof GroupHistoryRevocationRequired) || !this.grant) throw error;
    }
    const grant = this.grant;
    this.writers++;
    this.blocked = true;
    try {
      // Hold the local write gate across the ACK and the synchronous write.
      // The source and CAS are checked again by save, after any wait.
      this.pending ??= Promise.resolve().then(grant.revoke).then(ok => {
        if (ok !== true) throw new Error('The current grant was not confirmed revoked.');
        this.grant = undefined;
      }).catch(() => {
        throw new RpcError(ErrorCode.busy, 'Retry the Group change once paired history is withdrawn.');
      }).finally(() => { this.pending = undefined; });
      await this.pending;
      return save();
    } finally { this.writers--; }
  }
}
