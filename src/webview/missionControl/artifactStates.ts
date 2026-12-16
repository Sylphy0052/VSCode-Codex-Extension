import type { ArtifactUpdate } from './artifactProtocol';

/**
 * 成果物の更新状態をeditorRefごとに持つ。会話の操作中はDocumentPanelごと
 * アンマウントされるため、画面の外に置いて、戻ったときに更新ありを見失わない。
 */
export class ArtifactStates {
  private readonly states = new Map<string, ArtifactUpdate>();
  private readonly listeners = new Set<() => void>();

  set(update: ArtifactUpdate): void {
    this.states.set(update.editorRef, update);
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
