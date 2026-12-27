import { externalPreviewOutputMode, type ExternalPreviewAdapter } from "../shared/external-preview-adapter-model";

export interface ExternalPreviewSettingsUpdate {
  readonly adapters: ExternalPreviewAdapter[];
  readonly selections?: Record<string, string>;
  readonly trustedIds?: string[];
}

/** 外部プレビューアダプタ編集時に更新すべき設定差分（拡張子選択の掃除・信頼済みID失効）を計算する。 */
export function computeExternalPreviewSettingsUpdate(
  current: ExternalPreviewAdapter | undefined,
  next: ExternalPreviewAdapter,
  existing: {
    readonly adapters: readonly ExternalPreviewAdapter[];
    readonly selections: Readonly<Record<string, string>>;
    readonly trustedIds: readonly string[];
  },
): ExternalPreviewSettingsUpdate {
  let selections: Record<string, string> | undefined;
  if (current) {
    selections = { ...existing.selections };
    for (const [extension, id] of Object.entries(selections)) {
      if (id === current.id && !next.extensions.includes(extension)) {
        delete selections[extension];
      }
    }
  }

  let trustedIds: string[] | undefined;
  if (
    current
    && (
      current.command !== next.command
      || current.args !== next.args
      || externalPreviewOutputMode(current) !== externalPreviewOutputMode(next)
    )
  ) {
    trustedIds = existing.trustedIds.filter((id) => id !== current.id);
  }

  const adapters = current
    ? existing.adapters.map((adapter) => (adapter === current ? next : adapter))
    : [...existing.adapters, next];

  return { adapters, selections, trustedIds };
}
