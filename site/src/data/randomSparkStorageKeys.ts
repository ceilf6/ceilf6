/**
 * 零外部依赖的「随机灵感」会话存储键与显式登出清理模块。
 * 供全站顶栏 `AccountPanel` 直接引用，避免将 `CreationRandom` / `randomInspiration` 打入首屏主包。
 */

export const GUEST_UNCLAIMED_STORAGE_KEY =
  "wangjinghong:creation-random-guest-unclaimed:v1";
const CLAIMED_BATCHES_STORAGE_PREFIX =
  "wangjinghong:creation-random-claimed-batches:v1:";
const USER_UNSYNCED_STORAGE_PREFIX =
  "wangjinghong:creation-random-user-unsynced:v1:";

export const EXPLICIT_LOGOUT_EVENT = "wangjinghong:explicit-logout";

export function claimedBatchesStorageKey(userId: number): string {
  return `${CLAIMED_BATCHES_STORAGE_PREFIX}${userId}`;
}

export function userUnsyncedStorageKey(userId: number): string {
  return `${USER_UNSYNCED_STORAGE_PREFIX}${userId}`;
}

function removeSessionKey(key: string): void {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors in restricted environments
  }
}

export function purgeUserRandomSparkSessionStorage(userId: number): void {
  removeSessionKey(claimedBatchesStorageKey(userId));
  removeSessionKey(userUnsyncedStorageKey(userId));
}

export function notifyExplicitLogoutAndPurgeStorage(userId: number): void {
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function"
    ) {
      window.dispatchEvent(
        new CustomEvent(EXPLICIT_LOGOUT_EVENT, { detail: { userId } }),
      );
    }
  } catch {
    // ignore event dispatch errors
  }
  purgeUserRandomSparkSessionStorage(userId);
}
