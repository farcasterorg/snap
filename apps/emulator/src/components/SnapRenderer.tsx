"use client";

import { useColorMode } from "@neynar/ui/color-mode";
import {
  SnapCard,
  type SnapPage,
  type SnapActionHandlers,
  type SnapInputSink,
} from "@farcaster/snap/react";

export type { SnapPage, SnapActionHandlers, SnapInputSink };

export function SnapRenderer({
  snap,
  handlers,
  loading,
  onInput,
}: {
  snap: SnapPage;
  handlers: SnapActionHandlers;
  loading: boolean;
  onInput?: SnapInputSink;
}) {
  const { mode } = useColorMode();
  return (
    <SnapCard
      snap={snap}
      handlers={handlers}
      loading={loading}
      appearance={mode}
      onInput={onInput}
      showOverflowWarning
    />
  );
}
