import type { ArtifactUpdate } from './artifactProtocol';

/**
 * 成果物の更新状態をeditorRefごとに持つ。会話の操作中はDocumentPanelごと
 * アンマウントされるため、画面の外に置いて、戻ったときに更新ありを見失わない。
 */
export class ArtifactStates {
  private readonly states = new Map<string, ArtifactUpdate>();
  readonly opened = new OpenedArtifacts();
  /** 理由付きで閉じられたときの説明。次の操作まで画面に残す。 */
  notice = '';
  private readonly listeners = new Set<() => void>();

  set(update: ArtifactUpdate): void {
    if (update.state === 'closed') {
      // タブやパネルが閉じられた。更新の対象ではなくなるので一覧から外す。
      this.states.delete(update.editorRef);
      this.opened.remove(update.editorRef);
      if (update.reason) this.notice = update.reason;
    } else if (update.state === 'ok') {
      // 元の版に戻った。バナーを消す。
      this.states.delete(update.editorRef);
    } else this.states.set(update.editorRef, update);
    for (const listener of [...this.listeners]) listener();
  }

  clear(editorRef: string): void {
    if (this.states.delete(editorRef)) for (const listener of [...this.listeners]) listener();
  }

  get(editorRef: string): ArtifactUpdate | undefined {
    return this.states.get(editorRef);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface OpenedArtifact {
  editorRef: string;
  conversationKey: string;
  path: string;
  mode: 'standard' | 'sandbox';
}

/** 隣で開いた成果物の控え。会話画面の再描画やbusyによるアンマウントをまたいで残す。 */
export class OpenedArtifacts {
  private readonly items = new Map<string, OpenedArtifact>();

  add(item: OpenedArtifact): void {
    this.items.set(item.editorRef, item);
  }

  remove(editorRef: string): void {
    this.items.delete(editorRef);
  }

  forConversation(conversationKey: string): OpenedArtifact[] {
    return [...this.items.values()].filter((i) => i.conversationKey === conversationKey);
  }
}
