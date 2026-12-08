'use client';

import { useRef } from 'react';

/**
 * One key per thing the user is trying to do.
 *
 * The server answers a repeated key with what the first request did, so a
 * retry after a lost response (or a second tap) is the same booking, not
 * another one. The key stays the same for as long as `signature` — what is
 * being asked for — does, and is replaced when that changes.
 */
export function useAttemptKey(): (signature: string) => string | undefined {
  const held = useRef<{ signature: string; key: string } | null>(null);

  return (signature) => {
    if (held.current?.signature === signature) return held.current.key;
    // Absent only outside a secure context; the request then goes without.
    const key = globalThis.crypto?.randomUUID?.();
    if (!key) return undefined;
    held.current = { signature, key };
    return key;
  };
}
