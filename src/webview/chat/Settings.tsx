import {
  MODE_NAMES,
  AUTO_SCOPE,
  MODE_SCOPES,
  type Choice,
  type CliId,
  type Mode,
  type Profile,
  type Start,
} from '../../shared/model';
import type { CatalogState } from './state';

/** 深さの言い方。ここに無い物は、CLIの名前のまま出す。 */
const EFFORT_NAMES = new Map([
  ['none', 'なし'],
  ['low', '低い'],
  ['medium', 'ふつう'],
  ['high', '高い'],
  ['xhigh', 'とても高い'],
  ['max', '最大'],
]);
const effortLabel = (effort: string): string => {
  const name = EFFORT_NAMES.get(effort);
  return name === undefined ? effort : `${name}（${effort}）`;
};
const FROM_NEXT = '次に送る発言から効く';

interface SettingsProps extends Start {
  cli: CliId;
  /** まだ届いていなければundefined。 */
  catalog: CatalogState | undefined;
  /** 計画モードを使えない理由。 */
  planBlocked: string | undefined;
  trustBlocked: string | undefined;
  isAuto: boolean;
  /** 計画への返事を待っているか。その間の発言は、計画への指摘になる。 */
  isPlanWaiting: boolean;
  /** 応答の途中か。今の応答は、前の権限のまま続く。 */
  isRunning: boolean;
  /** choiceは、モデルか深さを選んだときだけ渡す。 */
  onChoose(mode: Mode, choice?: Choice): void;
  onReload(): void;
}

/** 権限・モデル・深さを選ぶ欄。今効いている値は、別にCLIが返した物を出す。 */
export function Settings(props: SettingsProps) {
  const {
    cli,
    mode,
    choice,
    catalog,
    planBlocked,
    trustBlocked,
    isAuto,
    isPlanWaiting,
    isRunning,
    onChoose,
    onReload,
  } = props;
  const { models = [], unset } = catalog?.catalog ?? {};
  const effortsOf = (id: string | undefined): string[] =>
    (id === undefined ? unset : models.find((model) => model.id === id))?.efforts ?? [];
  const efforts = effortsOf(choice.model);
  const { effort } = choice;
  const shownEfforts =
    effort === undefined || efforts.includes(effort) ? efforts : [...efforts, effort];
  const isKnown = choice.model === undefined || models.some(({ id }) => id === choice.model);
  const isLoaded = catalog?.catalog !== undefined;

  const pick = (model: string, wanted: string | undefined): void => {
    const id = model === '' ? undefined : model;
    // モデルを変えて選べなくなった深さは、CLIの設定に戻す
    const canKeep = wanted !== undefined && wanted !== '' && effortsOf(id).includes(wanted);
    const next: Choice = {
      ...(id === undefined ? {} : { model: id }),
      ...(canKeep ? { effort: wanted } : {}),
    };
    onChoose(mode, next);
  };

  return (
    <>
      <div class="row">
        <select
          aria-label="権限"
          value={mode}
          disabled={isPlanWaiting}
          onChange={(e) => onChoose(e.currentTarget.value as Mode)}
        >
          {(Object.keys(MODE_NAMES) as Mode[]).map((id) => {
            const reason = {
              plan: planBlocked,
              trust: trustBlocked,
              default: undefined,
              edit: undefined,
            }[id];
            return (
              <option key={id} value={id} disabled={reason !== undefined}>
                {MODE_NAMES[id]}
                {reason === undefined ? '' : `（使えない: ${reason}）`}
              </option>
            );
          })}
        </select>
        <select
          aria-label="モデル"
          title={models.find(({ id }) => id === choice.model)?.note ?? FROM_NEXT}
          value={choice.model ?? ''}
          disabled={!isLoaded}
          onChange={(e) => pick(e.currentTarget.value, effort)}
        >
          <option value="">
            モデル: CLIの設定のまま{unset === undefined ? '' : `（${unset.name}）`}
          </option>
          {!isKnown && (
            <option value={choice.model}>
              {choice.model}
              {isLoaded ? '（候補に無い）' : ''}
            </option>
          )}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}
            </option>
          ))}
        </select>
        <select
          aria-label="考える深さ"
          title={isLoaded && efforts.length === 0 ? 'このモデルでは選べない' : FROM_NEXT}
          value={effort ?? ''}
          disabled={!isLoaded || shownEfforts.length === 0}
          onChange={(e) => pick(choice.model ?? '', e.currentTarget.value)}
        >
          <option value="">深さ: CLIの設定のまま</option>
          {shownEfforts.map((id) => (
            <option key={id} value={id}>
              {effortLabel(id)}
            </option>
          ))}
        </select>
        {catalog === undefined && <span class="small muted">モデルの候補を読んでいる</span>}
      </div>
      {catalog?.problem !== undefined && (
        <p class="row small muted">
          <span>モデルの候補を読めない: {catalog.problem}</span>
          <button onClick={onReload}>読み直す</button>
        </p>
      )}
      <p class="small muted">
        {isRunning && `${FROM_NEXT}。`}
        {MODE_NAMES[mode]}: {mode === 'trust' && isAuto ? AUTO_SCOPE : MODE_SCOPES[cli][mode]}
      </p>
      {planBlocked !== undefined && <p class="small muted">計画モードは使えない: {planBlocked}</p>}
    </>
  );
}

/** CLIが返した設定。頼んだだけの値は出さない。 */
export function Confirmed({ profile }: { profile: Profile | undefined }) {
  const values = [
    profile?.model && `モデル ${profile.model}${profile.isModelAsked ? '（指定した値）' : ''}`,
    profile?.effort && `深さ ${profile.effort}`,
    profile?.permission && `権限 ${profile.permission}`,
  ].filter(Boolean);
  return (
    <p class="small muted">
      {values.length > 0
        ? `CLIが返した設定: ${values.join(' · ')}`
        : 'モデルと権限は、次に送ったときにCLIへ確かめて出す'}
    </p>
  );
}
