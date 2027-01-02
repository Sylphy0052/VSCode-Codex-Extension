/**
 * 利用者の発言から始まった1つの作業に、使った量の知らせが届いたか。
 * 途中で止めると、CLIは量を知らせない。0と見分けるため、1度も届かずに終わった作業を1件として残す。
 */
export class WorkUsage {
  /** 量の知らせを、まだ1度も受けていないか。 */
  private isPending = false;
  private hasReplied = false;

  constructor(private readonly lose: () => void) {}

  /** 発言を渡す。途中へ伝えた物は、同じ作業に入る。 */
  begin(): void {
    [this.isPending, this.hasReplied] = [true, false];
  }
  /** AIの応答が届いた。 */
  onReply(): void {
    this.hasReplied = true;
  }
  /** 量が分かったか、CLIが発言を読まなかった。 */
  settle(): void {
    this.isPending = false;
  }
  /** 作業が終わったか、CLIを止める。isUnread: 発言が、CLIに渡っていないか。 */
  close(isUnread: boolean): void {
    if (this.isPending && !isUnread) this.lose();
    this.isPending = false;
  }
  /** 続けられる失敗。応答が何も届いていなければ、AIには頼めていない。 */
  fail(): void {
    this.close(!this.hasReplied);
  }
}
